/**
 * Jenkins IO 助手（确定性、零第三方依赖）：供细粒度工具调用的机械操作——
 * 读 build 元数据与控制台日志、查 job 参数面、触发参数化构建并等待结果、结果落盘。
 * 不含二分循环与好坏判定：取中点、组装参数、失败特征一致判断、最小可确认参数确认均由模型完成。
 * HTTP 用内置 fetch，落盘用 node:fs。连接失败与非 2xx 一律映射 source_unavailable（retryable）。
 * @module bisect-engine/kernel
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const POLL_INTERVAL_MS = 5000
const RUN_KEEP = 10

/**
 * Jenkins 凭据三通道，优先级：字段 jenkins_user/jenkins_token > 指定路径文件 > 环境变量。
 * 文件路径由字段 jenkins_auth_file 或环境变量 JENKINS_AUTH_FILE 指定，内容为 JSON {"user","token"}。
 * 选中通道必须完整，不跨通道拼凑；全缺即 schema_invalid。凭据不进代码与 git。
 */
export function resolveAuth(input) {
  const bad = msg => { throw new Error(`schema_invalid: ${msg}`) }
  if (input.jenkins_user !== undefined || input.jenkins_token !== undefined) {
    if (typeof input.jenkins_user !== 'string' || input.jenkins_user === ''
      || typeof input.jenkins_token !== 'string' || input.jenkins_token === '') bad('jenkins_user/jenkins_token 字段须成对非空')
    return { user: input.jenkins_user, token: input.jenkins_token }
  }
  const file = input.jenkins_auth_file ?? process.env.JENKINS_AUTH_FILE
  if (file !== undefined) {
    let cred
    try { cred = JSON.parse(readFileSync(file, 'utf8')) } catch (err) { bad(`凭据文件读取失败 ${file}: ${err.message}`) }
    if (typeof cred !== 'object' || cred === null
      || typeof cred.user !== 'string' || cred.user === ''
      || typeof cred.token !== 'string' || cred.token === '') bad(`凭据文件 ${file} 须含非空字符串 user/token`)
    return { user: cred.user, token: cred.token }
  }
  if (process.env.JENKINS_USER === undefined || process.env.JENKINS_TOKEN === undefined) {
    bad('缺 Jenkins 凭据：jenkins_user/jenkins_token 字段、jenkins_auth_file/JENKINS_AUTH_FILE 指定文件、JENKINS_USER/JENKINS_TOKEN 环境变量三选一')
  }
  return { user: process.env.JENKINS_USER, token: process.env.JENKINS_TOKEN }
}

function authHeaders({ user, token }) {
  return { authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` }
}

/** 连接失败与非 2xx 一律映射 source_unavailable（retryable），是否重试由调用方决定。认证头由调用方并入 headers。 */
async function jenkinsFetch(url, options = {}) {
  let res
  try {
    res = await fetch(url, options)
  } catch (err) {
    throw new Error(`source_unavailable: Jenkins 连接失败 ${url}: ${err.message}`)
  }
  if (!res.ok) throw new Error(`source_unavailable: Jenkins HTTP ${res.status} ${url}`)
  return res
}

async function getJson(url, headers) {
  return await (await jenkinsFetch(url, { headers })).json()
}

/** CSRF crumb；Jenkins 未启用 crumb（404）时省略。返回认证头 + crumb，供后续所有请求复用。 */
async function crumbHeaders(url, auth) {
  const origin = new URL(url).origin
  let res
  try {
    res = await fetch(`${origin}/crumbIssuer/api/json`, { headers: auth })
  } catch (err) {
    throw new Error(`source_unavailable: Jenkins 连接失败 ${origin}: ${err.message}`)
  }
  if (res.status === 404) return auth
  if (!res.ok) throw new Error(`source_unavailable: crumbIssuer HTTP ${res.status}`)
  const issuer = await res.json()
  return { ...auth, [issuer.crumbRequestField]: issuer.crumb }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 从 build URL（.../job/<name>/<id>/）或 job URL 推出 job 基址（去掉尾段构建号）。 */
function jobBase(url) {
  return url.replace(/\/\d+\/?$/, '').replace(/\/+$/, '')
}

/** 认证 + crumb 头，供一次工具调用内复用。 */
async function headersFor(url, input) {
  return await crumbHeaders(url, authHeaders(resolveAuth(input)))
}

/** 读 build 元数据（result/building/url/参数）与完整控制台日志。 */
async function readBuild(buildUrl, headers) {
  const base = buildUrl.replace(/\/+$/, '')
  const meta = await getJson(`${base}/api/json?tree=result,building,url,actions[parameters[name,value]]`, headers)
  const consoleText = await (await jenkinsFetch(`${base}/consoleText`, { headers })).text()
  const parameters = {}
  for (const action of meta.actions ?? []) {
    for (const p of action?.parameters ?? []) parameters[p.name] = p.value
  }
  return { url: meta.url ?? base, result: meta.result, building: meta.building, parameters, consoleText }
}

/**
 * 查 job 参数面：返回 parameterDefinitions（name/type/默认值/choices），供模型适配不同 job 组装参数。
 * @param {string} url - build URL 或 job URL，自动推 job 基址
 * @param {object} input - 可选凭据字段（见 resolveAuth）
 */
export async function getJobParams(url, input) {
  const headers = await headersFor(url, input)
  const job = await getJson(`${jobBase(url)}/api/json`, headers)
  const definitions = []
  for (const prop of job.property ?? []) {
    for (const d of prop?.parameterDefinitions ?? []) {
      definitions.push({
        name: d.name,
        type: d.type,
        default: d.defaultParameterValue?.value ?? null,
        choices: d.choices ?? null,
      })
    }
  }
  return { job_url: jobBase(url), parameters: definitions }
}

/**
 * 读指定 build（job_url 携带 build_id 指向出问题那次 build）：元数据 + 参数 + 完整控制台日志。
 * 模型据此自归纳失败特征基准，并读取各轮复现 run 的日志做一致性判断。
 * @param {string} buildUrl - 具体 build URL
 * @param {object} input - 可选凭据字段
 */
export async function getBuild(buildUrl, input) {
  const headers = await headersFor(buildUrl, input)
  return await readBuild(buildUrl, headers)
}

/**
 * 触发参数化构建并等待完成：POST buildWithParameters（params 由模型组装）→ queue 取 run → 等结果 → 读日志。
 * 排队与构建共用 probeTimeoutMs。机械 IO，不做任何好坏判定。
 * @param {string} url - job URL 或 build URL，自动推 job 基址并接 buildWithParameters
 * @param {object} params - 模型组装的全部 job 参数（字符串值）
 * @param {object} input - 可选凭据字段
 * @param {number} probeTimeoutMs - 单轮超时毫秒
 */
export async function triggerBuild(url, params, input, probeTimeoutMs) {
  const headers = await headersFor(url, input)
  const body = new URLSearchParams(params)
  const res = await jenkinsFetch(`${jobBase(url)}/buildWithParameters`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: body.toString(),
  })
  const location = res.headers.get('location')
  if (location === null) throw new Error('source_unavailable: 触发响应缺 Location')
  const deadline = Date.now() + probeTimeoutMs
  const queueUrl = location.replace(/\/+$/, '')
  let runUrl
  for (;;) {
    const item = await getJson(`${queueUrl}/api/json`, headers)
    if (item.cancelled === true) throw new Error('no_evidence: 队列项被取消')
    if (item.executable?.url !== undefined) {
      runUrl = item.executable.url.replace(/\/+$/, '')
      break
    }
    if (Date.now() > deadline) throw new Error('source_unavailable: 单轮探测超时（排队）')
    await sleep(POLL_INTERVAL_MS)
  }
  for (;;) {
    const build = await getJson(`${runUrl}/api/json?tree=result,building,url`, headers)
    if (build.building === false && build.result !== null) break
    if (Date.now() > deadline) throw new Error('source_unavailable: 单轮探测超时（构建）')
    await sleep(POLL_INTERVAL_MS)
  }
  return await readBuild(runUrl, headers)
}

/** 本地时间毫秒级时间戳，区分同一秒内的多次运行。 */
function fileStamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

/**
 * 汇总落盘：模型给出的定位 summary 写本地 JSON（config.resultsDir），滚动保留最近 10 次，返回文件路径。
 * @param {object} config - resultsDir 落盘目录
 * @param {object} summary - 模型汇总的定位结论（guilty 参数、逐轮证据、特征一致性说明等）
 * @returns {string} 落盘 JSON 路径
 */
export function saveResult(config, summary) {
  mkdirSync(config.resultsDir, { recursive: true })
  const stamp = fileStamp()
  const path = `${config.resultsDir}/${stamp}.json`
  writeFileSync(path, JSON.stringify(summary, null, 2) + '\n')
  const files = readdirSync(config.resultsDir).filter(f => f.endsWith('.json')).sort()
  for (const f of files.slice(0, Math.max(0, files.length - RUN_KEEP))) rmSync(`${config.resultsDir}/${f}`)
  return path
}