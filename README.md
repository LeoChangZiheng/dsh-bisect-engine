# Agent Control Plane — Jenkins Regression Bisect

English | [中文](README.zh.md)

A task-specific customization built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh). It adds a model-orchestrated Jenkins regression-bisect plugin (`bisect_engine`) and is an attempt to raise CI triage efficiency by letting an agent drive a specific, well-bounded engineering task end to end.

This repository is a self-contained source snapshot: the upstream dsh runtime plus the `bisect_engine` customization. Clone it, install, build, and run directly.

## 1. Overview

`bisect_engine` locates the input parameter that introduced a Jenkins regression (a test-package version or a commit) by bisection. The division of labor is deliberate:

- The **model** orchestrates the loop: it reads the reference failing build, derives the failure signature around `failing_test`, derives an ordered candidate list (head `good`, tail `bad`), learns the job parameter surface, assembles reproduction parameters, triggers runs, judges failure-consistency against the signature, and confirms the minimal guilty input parameter.
- The **plugin kernel** (`bisect_engine/kernel.js`) performs mechanical Jenkins REST API (Remote Access API) IO only: read job parameters, read a build log, trigger a parameterized build and poll its result, and persist the summary. It makes no bisect decisions.

The plugin contributes four granular tools — `jenkins_job_params`, `jenkins_build`, `jenkins_trigger`, `bisect_save` — and a `/bisect_engine` command. The command and the CLI launcher share one six-step guidance text (`bisect_engine/guidance.js`), so every entry point steers the model identically.

## 2. Repository layout

| Path | Role |
| --- | --- |
| `bisect_engine/` | The customization: plugin (`index.js`, `kernel.js`), shared guidance (`guidance.js`), CLI launcher (`cli.mjs`), optional overlay (`patch.yml`), example input (`task.json`) |
| `packages/bundle/web-app/` | Web bundle; mounts `bisect-engine` by default |
| `packages/bundle/headless/` | One-shot headless bundle; mounts `bisect-engine` for the CLI launcher |
| everything else | Upstream DeepSeek Harness `0.1.6-alpha.1` source |

Commit history is split for traceability:

1. `chore: import DeepSeek Harness 0.1.6-alpha.1 upstream snapshot` — pure upstream tree at `0d1f50007f9bca3f52b06e1c3074fa14d5fb0720` (MIT, `LICENSE` retained).
2. `feat(plugin): add model-orchestrated bisect_engine plugin` — the customization only (plugin, bundle mounts, workspace registration, lockfile links).
3. `docs: add bilingual project README` — this document.

## 3. Deployment

### Prerequisites

- Node.js `^22.19 || >=24`
- pnpm (workspaces)
- git

### Steps

```sh
git clone https://github.com/LeoChangZiheng/dsh_plugin_.git agent-control-plane
cd agent-control-plane
pnpm install
pnpm run build
```

The snapshot is self-contained; no submodule or external dsh checkout is required. `pnpm install` reconciles the lockfile, and `pnpm run build` emits the runtime the profiles launch.

### Model provider

Real runs read `DEEPSEEK_API_KEY` (and optional `DEEPSEEK_BASE_URL`) from the environment or the repository-root `.env`. A local OpenAI-compatible endpoint can be used by pointing `DEEPSEEK_BASE_URL` at it. Credentials are never committed.

### Jenkins credentials

Three channels, highest priority first; the first complete source wins and channels are not mixed:

1. Input fields `jenkins_user` + `jenkins_token`.
2. A JSON credential file `{"user","token"}` whose path is given by the input field `jenkins_auth_file` or the environment variable `JENKINS_AUTH_FILE`.
3. Environment variables `JENKINS_USER` / `JENKINS_TOKEN`.

### Result directory

`bisect_save` writes `<timestamp>.json` summaries to `resultsDir`, retaining the most recent 10. The bundled rows resolve `resultsDir` from `DSH_HOME` (default `~/.dsh`) as `$DSH_HOME/bisect-results`. To override per machine, apply the optional overlay:

```sh
pnpm dsh web --patch bisect_engine/patch.yml
```

## 4. Invocation

All three surfaces run the same model-orchestrated chain with the same six-step guidance.

### 4.1 Web UI command

```sh
pnpm dsh web
```

In a session, run `/bisect_engine` and provide the path to a `task.json`. The plugin is mounted by default in the web bundle; the model orchestrates the bisect and reports the conclusion in the session.

### 4.2 CLI headless launcher

```sh
node bisect_engine/cli.mjs bisect_engine/task.json
```

`cli.mjs` reads the task file, strips the plugin-level `config` section, and spawns `pnpm dsh --profile headless` with the assembled task text. The headless bundle mounts the same plugin, so the CLI runs the identical model chain. Child stdio passes through to the terminal and the exit code is forwarded.

### 4.3 SDK (external orchestration)

The agent can also be driven as a node by an external orchestrator through the dsh SDK (`sdk` profile, JSON-RPC over stdio): an external script or graph explicitly initializes a session, sends the task, and collects the result. The `bisect-engine` row is not mounted in the SDK bundles by default; mount it through an overlay when using this surface.

### Input contract

| Field | Required | Description |
| --- | --- | --- |
| `job_url` | Yes | Jenkins build URL carrying `build_id`; points at the reference failing build |
| `failing_test` | Yes | Failing test-case identifier; the focus for failure-signature derivation |
| `jenkins_user` / `jenkins_token` | No | Highest-priority credential pair |
| `jenkins_auth_file` | No | Path to a JSON credential file `{"user","token"}`; defaults to `JENKINS_AUTH_FILE` |
| candidate hints | No | Optional hints (candidate-carrying parameter name, ordered candidate versions/commits, parameters to fix). When omitted, the model derives them from the job |
| `config` | No | Plugin-level settings (`probeTimeoutMs`, `resultsDir`); the CLI strips this section before sending input to the model |

Example (`bisect_engine/task.json`):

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

### Output

`bisect_save` persists a summary containing the guilty parameter, per-round evidence, and the failure-consistency reasoning; the model also reports the conclusion to the session or terminal.

## 5. Version and license

- Based on DeepSeek Harness `0.1.6-alpha.1`, upstream commit `0d1f50007f9bca3f52b06e1c3074fa14d5fb0720`.
- Upstream is MIT-licensed; the `LICENSE` file is retained.
- This repository is a private customization snapshot for a specific task; it carries no upstream git history.