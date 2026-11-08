# OMP 稳定性回移验收（2026-11-08 批次）

本批按用户批准的范围回移上游 2026-11-02 审查前沿之后的七项修复。基线为 `a99fabd636`（main），开发分支 `codex/upstream-stability-20261108`（worktree `.worktrees/stability-20261108`），上游快照已固定为 tag `upstream-snapshot-20261108`（`5e20c1cfb3`）。继续使用 OMP 18.10.3、Bun 1.3.14 和现有锁定依赖，未整体升级。所有测试离线运行（`bun --no-env-file`），模型结果来自本机受控服务，没有读取凭据文件或调用付费服务。

## 回移范围与来源

| 修复 | 上游依据 | 本地结果 |
| --- | --- | --- |
| 工具结果 details 挂抛错 getter 时持久化遍历锁死磁盘写入 | `2900bf5a6c`、`3403177cb9`（成对） | 回移组 1；逐字 pre-image，干净落地 |
| 无可标题文本的请求（附件/纯代码/问候语）拿不到自动标题 | `d532c8c6f8`、`20e595f4ce`、`84cc11402c`（同 PR 三合一） | 回移组 2；`#noteTitleInput`/`#advanceDeferredTitle` pre-image 逐字一致 |
| 根进程先退出时孤儿子进程跳过超时，管道读取挂死 | `f18113471c` | 回移组 3；`attachTimeout` pre-image 逐字一致 |
| 429/402 带 token 措辞不再是 context overflow（否决文本匹配） | `f5c15583f8` | 回移组 4；`isUsageLimitStatus`/`statusFromId`/`errorStatus` 本地均已存在 |
| MCP HTTP/SSE fetch 走 agent CA bundle | `51d9123be5` | 回移组 5；适配本地 `sameOriginOnly` 重定向守卫，两处 fetch 各包一层 |
| MCP prompt 位置参数映射 | `896c9f7fea` | 回移组 6；新文件 prompt-args.ts + sdk.ts 一处替换，干净落地 |
| print-mode 信号退出保留 tool_end 与 stdout 尾部 | `5461dee652` | 回移组 7；dispose 重排本地缺 `#ircWakeHoldListeners.clear()` 行（18.10.3 无 ircWakeHold），按本地形态搬移 |

未纳入：上游 commit 自带的 spotlight prompt 尾换行清理与 subagent-mcp-follow.test.ts 未用 import 清理（无关本修复）；AgentSession 级 429 走链回归（依赖本地不存在的 `retry.rateLimitWalksChain` 基建，否决契约由 overflow-utils 四个状态载体用例覆盖，沿用"不为搬补丁引入前置行为"先例）；print-mode notice 分支的 cost-gate/hindsight 来源常量（18.10.3 无对应子系统）。

## 红绿证据

每组先落上游回归测试并确认在未修复基线上失败，再应用修复转绿：

| 组 | 红（未修复） | 绿（修复后） |
| --- | --- | --- |
| 1 抛错 getter | 1 fail（`shouldExternalizeImagePayload` 触发抛错访问器） | 1 pass |
| 2 auto-title | 3 fail / 3 pass | 6 pass / 0 fail |
| 3 孤儿超时 | （新用例红） | 16 pass / 16 skip / 0 fail（skip 为 Linux 门禁） |
| 4 token-cap 否决 | 4 fail / 45 pass | 49 pass / 0 fail |
| 5 MCP CA bundle | stash 修复后 1 fail / 5 pass | 6 pass / 0 fail |
| 6 prompt 位置参数 | 新模块无旧实现；契约由 8 个单测固定 | 8 pass |
| 7 print-mode 信号退出 | stash 后 3 fail / 2 pass | 5 pass / 0 fail |

组 3 附带吸收了上游 ptree-timeout 套件的 Linux subreaper 用例（本地此前未引入，非本地独有内容丢失）；组 5 的红绿用 stash 临时移除修复实现取得。

## 验证记录

| 整体验收 | 结果 |
| --- | --- |
| 定向套件（session-manager + mcp 目录 + retry/title/dispose/print-mode） | 897 pass / 0 fail；90 files、32.44 秒 |
| 静态检查 | utils / ai / coding-agent 三包 oxlint + oxfmt + tsgo 全部通过 |
| workflow-agent 产品全量 | 见下方补充记录 |
| 源码准备 | worktree 内 `bun install --frozen-lockfile` + `agent:prepare`：锁定依赖安装、工具视图生成、官方 native 18.10.3 校验通过 |

- 组 1 持久化回归复用上游 `accessor-details-persistence.test.ts`；组 2 复用上游 `agent-session-title-untitleable-message.test.ts` 全量（含三轮 review 修复）。
- 各分组存在重叠，不累加为总测试数。

## workflow-agent 产品全量（补充）

| 验收 | 结果 |
| --- | --- |
| 隔离 worktree 产品全量（`bun --no-env-file test packages/workflow-agent/test`） | 499 pass / 16 skip / 0 fail；515 tests、63 files、354.23 秒 |

与 2026-11-04 批次的隔离目录全量（499 pass / 16 skip / 0 fail）一致，本批七项回移在产品层零回归；剩余跳过为平台门禁，Windows 实机不在本轮。

## 验证边界

本批不包含 Windows 实机、真实远端模型/MCP、长时间运行或用户人工接受；既有 Windows ACL 锁问题继续单列。组 4 未引入上游的 rate-limit 走链行为（`retry.rateLimitWalksChain`），限流下的走链时序维持 18.10.3 现状；组 7 的 dispose 重排已在本地形态下复用上游回归，但未覆盖上游同 PR 内依赖新子系统的其它用例。

## 复验命令

在去除服务密钥的环境中执行，统一 `bun --no-env-file`：

- 定向：`packages/coding-agent` 内 `bun --no-env-file test test/session-manager test/mcp test/agent-session-retry-cap.test.ts test/agent-session-retry-fallback.test.ts test/agent-session-title-untitleable-message.test.ts test/agent-session-dispose-forwards-tool-end.test.ts test/print-mode-json-flush.test.ts`
- AI：`packages/ai` 内 `bun --no-env-file test test/overflow-utils.test.ts`
- utils：`packages/utils` 内 `bun --no-env-file test test/ptree-timeout.test.ts`
- 产品全量：仓库根 `bun --no-env-file test packages/workflow-agent/test`
- 静态：`packages/{utils,ai,coding-agent}` 内 `bun run check`
