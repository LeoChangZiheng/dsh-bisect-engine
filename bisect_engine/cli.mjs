#!/usr/bin/env node
/**
 * CLI 启动器：node cli.mjs <task.json>，拼一条 dsh --profile headless 调用，
 * 把 task.json（剔除 config 段）经 guidance.bisectTaskText 组装为任务文本传入。
 * 插件随 headless bundle 挂载，模型照常编排二分定位；与 /bisect_engine 命令同一链路、同一引导。
 * 子进程 stdio 直通终端，退出码透传。凭据经环境变量透传，或随 task.json 字段进入任务文本。
 */

import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { bisectTaskText } from './guidance.js'

const path = process.argv[2]
if (path === undefined) {
  process.stderr.write('用法: node cli.mjs <task.json>\n')
  process.exit(1)
}
const input = JSON.parse(readFileSync(path, 'utf8'))
delete input.config // config 是插件级配置，不进模型输入

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const child = spawn('pnpm', ['dsh', '--profile', 'headless', bisectTaskText(input)], {
  cwd: repoRoot,
  stdio: 'inherit',
})
child.on('error', (err) => {
  process.stderr.write(`启动 dsh headless 失败: ${err.message}\n`)
  process.exitCode = 1
})
child.on('exit', (code) => {
  process.exitCode = code ?? 1
})