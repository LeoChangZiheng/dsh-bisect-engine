# Agent Control Plane — Jenkins 回归二分定位

[English](README.md) | 中文

本项目是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的特定任务定制化开发，新增了一个由模型编排的 Jenkins 回归二分定位插件（`bisect_engine`）。它是一次由 agent 端到端驱动特定、边界明确的工程任务，以提升 CI 排障工作效率的尝试结果。

本仓库是一个自包含的源码快照：上游 dsh 运行时加上 `bisect_engine` 定制部分。克隆后安装、构建即可直接运行。

## 1. 项目说明

`bisect_engine` 通过二分法定位引入 Jenkins 回归的输入参数（测试包版本或 commit）。职责划分如下：

- **模型**负责编排整个循环：读取基准失败 build，围绕 `failing_test` 归纳失败特征基准，推导有序候选列表（首端 good、尾端 bad），查询 job 参数面，组装复现参数，触发构建，判定失败特征与基准的一致性，并确认到最小输入参数。
- **插件内核**（`bisect_engine/kernel.js`）仅执行机械式的 Jenkins REST API（Remote Access API）IO：读取 job 参数、读取 build 日志、触发参数化构建并轮询结果、落盘汇总。内核不做任何二分判定。

插件提供四个细粒度工具——`jenkins_job_params`、`jenkins_build`、`jenkins_trigger`、`bisect_save`——以及一个 `/bisect_engine` 命令。命令与 CLI 启动器共用同一份六步引导文案（`bisect_engine/guidance.js`），因此各入口对模型的编排引导完全一致。

## 2. 仓库结构

| 路径 | 职责 |
| --- | --- |
| `bisect_engine/` | 定制部分：插件（`index.js`、`kernel.js`）、共用引导（`guidance.js`）、CLI 启动器（`cli.mjs`）、可选 overlay（`patch.yml`）、示例输入（`task.json`） |
| `packages/bundle/web-app/` | Web bundle，默认挂载 `bisect-engine` |
| `packages/bundle/headless/` | 一次性 headless bundle，为 CLI 启动器挂载 `bisect-engine` |
| 其余全部 | 上游 DeepSeek Harness `0.1.6-alpha.1` 源码 |

提交历史按功能切分，便于追查：

1. `chore: import DeepSeek Harness 0.1.6-alpha.1 upstream snapshot` —— 纯上游树，取自 `0d1f50007f9bca3f52b06e1c3074fa14d5fb0720`（MIT，保留 `LICENSE`）。
2. `feat(plugin): add model-orchestrated bisect_engine plugin` —— 仅定制部分（插件、bundle 挂载、workspace 注册、lockfile link）。
3. `docs: add bilingual project README` —— 本文档。

## 3. 部署方式

### 前置条件

- Node.js `^22.19 || >=24`
- pnpm（workspaces）
- git

### 步骤

```sh
git clone https://github.com/LeoChangZiheng/dsh_plugin_.git agent-control-plane
cd agent-control-plane
pnpm install
pnpm run build
```

快照自包含，无需 submodule 或外部 dsh 检出。`pnpm install` 会校准 lockfile，`pnpm run build` 产出各 profile 启动所需的运行时。

### 模型提供方

真实运行从环境变量或仓库根 `.env` 读取 `DEEPSEEK_API_KEY`（及可选的 `DEEPSEEK_BASE_URL`）。将 `DEEPSEEK_BASE_URL` 指向本地 OpenAI 兼容端点即可使用本地模型服务。凭据不进代码与 git。

### Jenkins 凭据

三通道，优先级从高到低；取第一个完整来源，不跨通道混用：

1. 输入字段 `jenkins_user` + `jenkins_token`。
2. JSON 凭据文件 `{"user","token"}`，路径由输入字段 `jenkins_auth_file` 或环境变量 `JENKINS_AUTH_FILE` 指定。
3. 环境变量 `JENKINS_USER` / `JENKINS_TOKEN`。

### 结果目录

`bisect_save` 将 `<时间戳>.json` 汇总写入 `resultsDir`，滚动保留最近 10 次。bundle 行按 `DSH_HOME`（未设置时为 `~/.dsh`）解析 `resultsDir` 为 `$DSH_HOME/bisect-results`。如需按本机覆盖，应用可选 overlay：

```sh
pnpm dsh web --patch bisect_engine/patch.yml
```

## 4. 调用方式

三种入口运行同一条模型编排链路，使用同一份六步引导。

### 4.1 Web UI 命令

```sh
pnpm dsh web
```

在会话中运行 `/bisect_engine` 并提供 `task.json` 路径。插件在 web bundle 中默认挂载；由模型编排二分定位，结论回报到本会话。

### 4.2 CLI headless 启动器

```sh
node bisect_engine/cli.mjs bisect_engine/task.json
```

`cli.mjs` 读取任务文件，剔除插件级 `config` 段，拼一条 `pnpm dsh --profile headless` 调用并传入组装后的任务文本。headless bundle 挂载同一插件，因此 CLI 运行完全相同的模型链路。子进程 stdio 直通终端，退出码透传。

### 4.3 SDK（外部编排）

也可通过 dsh SDK（`sdk` profile，stdio 上的 JSON-RPC）由外部编排器把本 agent 作为一个节点显式调用：外部脚本或图显式初始化会话、发送任务、收集结果。SDK bundle 默认不挂载 `bisect-engine` 行；使用该入口时通过 overlay 挂载。

### 输入契约

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `job_url` | 是 | 携带 `build_id` 的 Jenkins build URL，指向基准失败 build |
| `failing_test` | 是 | 失败测试用例标识，失败特征归纳的聚焦对象 |
| `jenkins_user` / `jenkins_token` | 否 | 最高优先级凭据对 |
| `jenkins_auth_file` | 否 | JSON 凭据文件 `{"user","token"}` 路径，默认取 `JENKINS_AUTH_FILE` |
| 候选提示 | 否 | 可选提示（承载候选的参数名、有序候选版本/commit、需固定的参数）。未提供时由模型从 job 自行推导 |
| `config` | 否 | 插件级配置（`probeTimeoutMs`、`resultsDir`）；CLI 在送入模型前剔除该段 |

示例（`bisect_engine/task.json`）：

```json
{
  "job_url": "http://172.31.0.3:30080/job/rocr_rocdxg_docker_gfx1201_test/123/",
  "failing_test": "rocr_dxg_hip_rocrtst/case2/test_hip_api",
  "config": {
    "probeTimeoutMs": 600000,
    "resultsDir": "/home/amd/bisect-results"
  }
}
```

### 输出

`bisect_save` 落盘汇总，包含 guilty 参数、逐轮证据、失败特征一致性说明；模型同时向会话或终端回报结论。

## 5. 版本与许可

- 基于 DeepSeek Harness `0.1.6-alpha.1`，上游提交 `0d1f50007f9bca3f52b06e1c3074fa14d5fb0720`。
- 上游为 MIT 许可，保留 `LICENSE` 文件。
- 本仓库是面向特定任务的私有定制快照，不含上游 git 历史。