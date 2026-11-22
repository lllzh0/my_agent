# Windows 夹具与预算复核（2026-11-14）

Windows x64 / Bun 1.3.14 / OMP 18.10.3，`win` 分支（基线 `7c30c61c7d`）。本批处理 HANDOFF「接下来处理」第 1 项的剩余：commands 两条历史失败、POSIX 命令夹具、扩展处理器预算，并复核完整 Windows 套件。全程使用 `--no-env-file`，未读取真实 env.local、未调用付费服务、未做系统沙箱安装（`agent:sandbox install` 仍需单独授权，本轮未修改系统 ACL）。命令夹具与权限夹具的历史问题中，权限部分已在 11-10 交付基线批次修复；命令与进程部分由 11-13 `f86006df8a` 完成，本机此前的验收记录未覆盖它们，本轮为首次实机确认。

## 历史失败的实机确认

| 历史项 | 本轮结果 |
| --- | --- |
| commands ① 撤销后文件 mode `438`（预期 `493`=`0o755`） | **已修复**（`f86006df8a` 改为比较产品报告的 `undoExpectedMode`，win32 下 stat/chmod 均归一 `0o666`，断言自洽） |
| commands ② 20ms 扩展处理器预算下 slow-ui 超时 | **已修复**（夹具预算改为真实余量 1000ms，对话框超出预算仍须完成；11-09 版本的超时不再复现） |
| processes 的 POSIX 用例（printf/setsid/负进程组 PID） | **已修复**（`f86006df8a` 以 `quoteCommand` 可移植命令与 `Process.killTree` 重写） |

## 新发现并修复的夹具缺陷

全量 `processes.test.ts` 首轮出现 1 fail（确定性复现）：`timeout finishes even when a detached descendant keeps the output pipes open`。任务确实按 `timed_out` 结束且 `endedAt` 落账，但日志缺少「命令输出管道未关闭」提示（`supervisor.ts:220` 的 drainTimer 分支）。修复前复现保留在探针与本记录，未删断言、未加 skip、未放宽产品超时。

探针证据（本机一次性脚本，已删除）：

- Bun 1.3.14 在 Windows 上退出时会终止自己的直接子进程：`Bun.spawn`/`node:child_process` 产生的子进程在 spawner 退出后 1 秒内死亡。
- 因此旧夹具（bun fork → bun leaf，`detached:false`）里叶子在 killTree 之前就已死亡，管道从未被持有，drainTimer 提示在 win32 上不可触发。
- 可行构造：叶子必须由**非 Bun 中间进程**经 `CreateProcess`（句柄继承）产生，且中间进程先退出，使叶子的记录父 PID 落在存活进程树之外。探针确认该链路下 main 退出后 close 事件 5 秒不发生（管道被叶子持有）、叶子存活。

修复（`test/processes.test.ts`）：win32 分支改为 PowerShell 中间层 `.NET ProcessStartInfo`（`UseShellExecute=$false`）启动静默叶子并打印 `leafpid`，随即退出；POSIX 分支保持 detached setsid 机制不变。所有断言保留（含 drainTimer 提示与 `timed_out`/`endedAt`），另在清理处等待叶子真正退出以避免 Windows 上 cwd 句柄导致的 `EBUSY`。

## 红绿验证

| 检查 | 实际结果 |
| --- | --- |
| 修复前 `processes.test.ts` 目标用例 | 2/2 次 fail（日志缺 drainTimer 提示） |
| 修复后目标用例 | **1 pass**，6.14s（5s 超时 + 1s drainTimer + 提示落账） |
| `processes.test.ts` 全量 ×2 | **16 pass / 0 fail** ×2（8.06s / 8.24s），夹具稳定性确认 |
| `commands.test.ts` 全量 | **20 pass / 0 fail**（178.9s），历史两条失败所在的完整文件 |
| 产品 check | 退出 0；oxlint、oxfmt、tsgo 通过，仅保留既有 `test/mcp.test.ts:231` lint warning |
| 完整 81 文件套件 | **634 pass / 25 skip / 0 fail**，3128 断言，1625.59s；Windows 实机全量首次 0 fail（旧基线 602 pass / 23 fail / 1 hang） |

25 个 skip 均为既有设计，不计为通过：Mac 实机/真实模型/终端 Ink 类约 11 个；依赖系统沙箱 provisioning 的真实隔离分支（含 `windows-sandbox.test.ts` 的 real isolation、sandbox warm、CLI auto reviewer、sandboxed Git/build）约 10 个；startup cooked-mode/bracketed paste 与 escape/palette 停止等 TTY 交互类。与 11-10 交付基线的 skip 口径一致。

## 边界与剩余

- 系统沙箱未安装（需单独授权），`windows-processes`/`windows-sandbox` 中依赖真实隔离开关/provisioning 的分支按既有设计 skip；本轮不把 skip 计为通过。
- 本批仅改测试夹具，产品行为零改动；POSIX 分支夹具等价重排（`detached: true` 显式化），Mac 实机未复跑，不以 Windows 通过代替 Mac 验收。
- Bun「退出时终止直接子进程」的行为是本轮实测结论（Bun 1.3.14 / Windows x64），不构成对其他 Bun 版本或平台的承诺；产品 `killTree` 快照树遍历无法到达已退出中间进程的孤儿的语义保持依赖。
- 待办 3（stdio MCP 隔离）、4（依赖重装后 Low 标签）、5（arm64 实机）仍按原计划单列。
