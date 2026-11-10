# 合并 2026-11-08 回移后的 Windows 复验

此页是 11-09 历史复验。11-10 GUI 已提交至 `76c897b722` 基线，本地领先 GitHub 5 个提交；源码准备、GUI 锁文件及 Windows 失败的后续分类见 [最新交付基线](gui-delivery-baseline-2026-11-10.md)。下文“未跑 prepare/未跑全量/领先 2 个提交”只描述当时状态。

日期：2026-11-09，Windows x64 / Bun 1.3.14 / OMP 18.10.3，原生沙箱依赖 `@anthropic-ai/sandbox-runtime@0.0.81`（alpha）。基线 `1e93374b83`（origin/main），其上本地提交 `0d60a5b0a6`（Windows 隔离/PowerShell 工作目录修复）、`25bc9f886e`（`/trace` 传输计时）。本轮使用 `env.local` 中用户授权的 OpenCode Go 密钥发起 2 次真实模型请求；未读取其它凭据、未提交密钥、未推送。

## 目的

2026-11-08 的七项 OMP 稳定性回移只在隔离 worktree（macOS 侧证据）验收，明确"Windows 实机不在本轮"。本次把两台机器的主线合到同一提交后，在 Windows 上补定向复验：确认合并没有破坏 Windows 隔离、Windows 进程/命令路径和 `/trace` 计时，并确认真实模型在 high/max 两档可正常请求。

## 结果

| 检查 | 结果 |
| --- | --- |
| Windows 真实隔离专项（`MY_AGENT_WINDOWS_SANDBOX_TEST=1 bun test packages/workflow-agent/test/windows-sandbox.test.ts --test-name-pattern 'real Windows isolation'`） | **1 pass / 0 fail / 30 断言**，113.92 秒 |
| Windows 进程/隔离/MCP 定向（`bun test packages/workflow-agent/test/windows-processes.test.ts packages/workflow-agent/test/windows-sandbox.test.ts`） | **7 pass / 2 skip / 0 fail**（两个 skip 为未设真实隔离环境变量与未 provisioning 分支） |
| 共享 `/trace` 生命周期与计时回归（`model-trace.test.ts` + `model-trace-timing.test.ts`） | **10 pass / 0 fail**，74 断言（Windows host 启动按已有 240 秒预算，全套 516.60 秒） |
| `packages/ai` 传输计时回归（`transport-timing.test.ts`） | **3 pass / 0 fail**，14 断言 |
| `packages/ai` 429/402 回移回归（`overflow-utils.test.ts`） | **49 pass / 0 fail** |
| `bun --cwd=packages/workflow-agent run check`（oxlint + oxfmt + tsgo） | 退出 0 |
| 真实模型 high | `deepseek-v4.1-flash` / effort=`high`，HTTP 200，答复 `391`，总耗时 5.24 秒；trace `payloadReadyMs=157`、`responseHeadersMs=1446`、1 次 transport attempt（status 200） |
| 真实模型 max | `deepseek-v4.1-flash` / effort=`max`，HTTP 200，答复 `391`，总耗时 2.89 秒；trace `durationMs=1396`、`ttft=1380.6`、`payloadReadyMs=21`、`responseHeadersMs=1377`、`firstSseEventMs=1385`、1 次 transport attempt（status 200） |
| 机器沙箱状态（`bun run agent:sandbox status`） | `srt-win 0.0.81 (alpha)`，errors/warnings 为空 |
| `bun run agent doctor` | 退出 0；`win32/x64`、`stdioMcp: requires-explicit-full-access`、`mcp: []`；当前 shell 未带凭据（`credentialAvailable: false`），真实请求由探针从 `env.local` 注入 |

真实模型探针固定在 `.verification-tools/win-realmodel-2026-11-09/probe.ts`，结果 `results.json`；探针只调用 `openHost` 并发送一个最小算术问题，不启用工具、不读取真实工作区内容。两次请求各仅 1 次传输尝试，未观察到重试；high 档的 trace 在读取时仍为 `running`，属于探针在请求收尾前读取目录的时序现象，不是产品错误。

## 边界

- 本轮**没有**运行完整 Windows 产品全量（需单独安排长时段），也没有重跑 `agent:prepare`（现网原生组件仍为 10-28 安装，版本未变）。
- 新临时资源（`/skills`、`/mcp temporary`）的 Windows 实机验收、arm64、隔离 stdio MCP、长时间/断网/限流仍未覆盖。
- `E:\myagent` 目录仍为 Low 完整性标签；`srt-win.exe` 当前是 Medium（2026-10-30 单文件修复），重装依赖后需复查，否则 `.acl-init.lock` 拒绝访问会复发。
- 本轮没有推送；本地 main 领先 origin/main 2 个提交。
- 真实模型只做最小连通验证，不代表质量、延迟或人工接受；两次请求均使用 `allowNetwork: false`（工具网络），模型 HTTP 请求不受影响。

## 复验命令

```sh
# 隔离专项（本机已安装沙箱）
MY_AGENT_WINDOWS_SANDBOX_TEST=1 bun test packages/workflow-agent/test/windows-sandbox.test.ts --test-name-pattern 'real Windows isolation'

# 定向与计时
bun test packages/workflow-agent/test/windows-processes.test.ts packages/workflow-agent/test/windows-sandbox.test.ts
bun test packages/workflow-agent/test/model-trace.test.ts packages/workflow-agent/test/model-trace-timing.test.ts
bun test packages/ai/test/transport-timing.test.ts
bun --cwd=packages/workflow-agent run check

# 真实模型（使用 env.local 的授权密钥）
bun --no-env-file .verification-tools/win-realmodel-2026-11-09/probe.ts
```
