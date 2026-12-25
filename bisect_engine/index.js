/**
 * dsh 插件入口：注册四个细粒度 Jenkins 工具，模型在 agent 循环里自行编排二分定位——
 * 读失败 build 自归纳特征基准、推导候选、查 job 参数面适配、组装参数触发复现、判失败特征一致、
 * 确认到 job 最小可确认输入参数（测试包版本/commit）、汇总落盘。内核（kernel.js）只做机械 IO，不含循环与判定。
 * 另注册 /bisect_engine 命令：读 task.json 引导本会话按上述步骤操作。
 * 触发工具为长任务（单轮排队+构建），不声明 timeoutMs；超时控制在 config.probeTimeoutMs。
 * @module bisect-engine
 */

import { readFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { getJobParams, getBuild, triggerBuild, saveResult } from './kernel.js'
import { bisectTaskText } from './guidance.js'

export const name = 'bisect-engine'
export const inject = ['tools']

/** 三个 Jenkins 工具共用的可选凭据参数（优先级：字段 > 文件 > 环境变量，见 kernel.resolveAuth）。 */
const credParams = {
  jenkins_user: { type: 'string', description: 'Jenkins username; paired with jenkins_token. Highest-priority credential source' },
  jenkins_token: { type: 'string', description: 'Jenkins API token paired with jenkins_user' },
  jenkins_auth_file: { type: 'string', description: 'Path to a JSON credential file {"user","token"}; defaults to JENKINS_AUTH_FILE env' },
}

/** build 读取/触发共用的输出 schema：元数据 + 参数 + 完整控制台日志（result 构建中可为 null）。 */
const buildOutput = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', required: true },
    result: { type: 'json', description: 'Jenkins build result (SUCCESS/FAILURE/...); null while building' },
    building: { type: 'boolean', required: true },
    parameters: { type: 'object', additionalProperties: true, description: 'Build input parameters (name → value)' },
    consoleText: { type: 'string', required: true, description: 'Full console log; basis for failure-signature judgment' },
  },
}

/**
 * 插件 config（cordis.patch.yml 同条目 config，whole-replace 语义）。
 * @param {object} config - probeTimeoutMs：单轮触发超时毫秒（排队+构建共用）；resultsDir：汇总落盘目录
 */
export function apply(ctx, config) {
  if (!Number.isInteger(config?.probeTimeoutMs) || config.probeTimeoutMs <= 0) {
    throw new Error('bisect-engine 需要正整数 config.probeTimeoutMs（单轮探测超时毫秒）')
  }
  if (typeof config?.resultsDir !== 'string' || config.resultsDir.trim() === '') {
    throw new Error('bisect-engine 需要非空字符串 config.resultsDir（结果落盘目录）')
  }

  ctx.tools.register(defineTool({
    name: 'jenkins_job_params',
    description:
      'Inspect a Jenkins job parameter definitions (name, type, default, choices) to adapt parameter assembly to '
      + 'different jobs. Accepts a build URL (with build id) or a job URL; the job base is derived automatically. '
      + 'Use before assembling reproduction parameters to learn which parameter carries the candidate artifact '
      + '(test package version or commit) and which parameters must stay fixed (e.g. node pinning). '
      + 'Optional Jenkins credentials, priority: jenkins_user + jenkins_token fields > JSON file {"user","token"} at '
      + 'jenkins_auth_file (or JENKINS_AUTH_FILE env) > JENKINS_USER/JENKINS_TOKEN env.',
    parameters: {
      job_url: { type: 'string', required: true, description: 'Jenkins build URL (with build id) or job URL' },
      ...credParams,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          job_url: { type: 'string', required: true, description: 'Derived job base URL' },
          parameters: { type: 'array', required: true, items: { type: 'object', additionalProperties: true }, description: 'parameterDefinitions: name/type/default/choices' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `jenkins_job_params: ${value.job_url}\n${value.parameters.map(p => `  ${p.name} (${p.type})`).join('\n')}` }],
    },
    async execute(args) {
      return await getJobParams(args.job_url, args)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'jenkins_build',
    description:
      'Read a specific Jenkins build: metadata (result, building, url), its input parameters, and the full console '
      + 'log. Use to read the reference bad build (job_url carrying build_id) and self-derive the failure signature '
      + 'around failing_test, and to read each reproduction run log for failure-consistency judgment. '
      + 'Optional Jenkins credentials, priority: jenkins_user + jenkins_token fields > JSON file at jenkins_auth_file '
      + '(or JENKINS_AUTH_FILE env) > JENKINS_USER/JENKINS_TOKEN env.',
    parameters: {
      build_url: { type: 'string', required: true, description: 'Specific Jenkins build URL (with build id)' },
      ...credParams,
    },
    output: {
      schema: buildOutput,
      render: (_args, value) => [{ type: 'text', text: `jenkins_build: ${value.url} result=${value.result} building=${value.building} (${value.consoleText.length} chars console)` }],
    },
    async execute(args) {
      return await getBuild(args.build_url, args)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'jenkins_trigger',
    description:
      'Trigger a Jenkins parameterized build with the given parameters and wait for completion, returning the run '
      + 'metadata, input parameters and full console log. The model assembles params per job (candidate artifact '
      + 'parameter plus fixed parameters such as node pinning); this tool only performs the mechanical POST '
      + 'buildWithParameters, queue/run polling and log fetch — it makes no good/bad judgment. Long-running '
      + '(queue + build), no tool-level timeout; per-round timeout is config.probeTimeoutMs. '
      + 'Optional Jenkins credentials, priority: jenkins_user + jenkins_token fields > JSON file at jenkins_auth_file '
      + '(or JENKINS_AUTH_FILE env) > JENKINS_USER/JENKINS_TOKEN env.',
    parameters: {
      job_url: { type: 'string', required: true, description: 'Jenkins job URL or build URL; job base derived, buildWithParameters appended' },
      params: { type: 'object', additionalProperties: true, required: true, description: 'All job parameters assembled by the model (string values)' },
      ...credParams,
    },
    output: {
      schema: buildOutput,
      render: (_args, value) => [{ type: 'text', text: `jenkins_trigger: ${value.url} result=${value.result} (${value.consoleText.length} chars console)` }],
    },
    async execute(args) {
      return await triggerBuild(args.job_url, args.params, args, config.probeTimeoutMs)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bisect_save',
    description:
      'Persist the final localization summary locally (config.resultsDir, rolling keep latest 10) and return the '
      + 'file path. Call after the model has converged and confirmed the guilty Jenkins input parameter (test package '
      + 'version or commit). summary should carry the guilty parameter, per-round evidence and the failure-consistency '
      + 'reasoning. The model also reports the conclusion back to the session.',
    parameters: {
      summary: { type: 'object', additionalProperties: true, required: true, description: 'Model-assembled localization summary (guilty parameter, evidence, consistency notes)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { path: { type: 'string', required: true, description: 'Persisted JSON file path' } },
      },
      render: (_args, value) => [{ type: 'text', text: `bisect_save: ${value.path}` }],
    },
    async execute(args) {
      return { path: saveResult(config, args.summary) }
    },
  }))

  // 命令注册表存在时才激活（web profile 有，纯 headless 可能没有）
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: brandString('plugin/bisect-engine'),
      name: 'bisect_engine',
      description: '模型编排二分定位：读 task.json 引导本会话用细粒度 Jenkins 工具定位 guilty 参数',
      input: { hint: '<task.json路径>（job_url 携带 build_id + failing_test 必有，其余可选）', attachments: false },
      handler: ({ agent, rawInput }) => {
        const path = rawInput.trim()
        if (path === '') return { kind: 'error', text: '用法: /bisect_engine <task.json路径>' }
        let task
        try {
          task = JSON.parse(readFileSync(path, 'utf8'))
        } catch (err) {
          return { kind: 'error', text: `读取 task.json 失败: ${err.message}` }
        }
        const input = { ...task }
        delete input.config // config 是插件级配置，不进模型输入
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: bisectTaskText(input) }],
          source: { kind: 'user' },
        }))
        return { kind: 'success', text: '已开始模型编排二分定位（job_url 指向失败 build），结论将回报到本会话' }
      },
    })
  })
}