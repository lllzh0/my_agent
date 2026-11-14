# GUI worker 自动恢复与预设切换（2026-11-14）

Windows x64 / Bun 1.3.14，`win` 分支。处理 HANDOFF「接下来处理」第 3 项的两块代码工作：worker 意外退出自动恢复（此前只关闭服务）、GUI 内预设切换（此前 `selectPreset` 直接抛 `restart_required`）。侧聊持久化、安装包/升级迁移、Tauri/WebView2/高 DPI 按原计划仍属后续独立范围。全程未读取真实 env.local、未调用付费服务、未做系统沙箱安装。

## 实现

- **监督层** `src/gui/worker-supervisor.ts`（新增）：持有 worker 子进程生命周期。意外退出按 1×/2×/4× 指数退避重拉（默认最多 3 次）；worker 存活超过稳定窗口（默认 30s）后死亡时崩溃预算回满，启动即崩的循环会耗尽预算；预算耗尽或替补从未就绪 → `onExit` 判永久死亡（服务关闭，与旧行为一致）。`onRecovered` 在替补就绪时回调（带新 `WorkerScopeInfo`）。swap 全程串行，进行中的第二个切换被拒（`swap_in_progress`）。
- **服务端恢复** `src/gui/server.ts`：`GuiWorkerHandle` 增加可选 `onRecovered`；恢复时清空待决审批、重置事件纪元（epoch 归零）、广播「已重新启动」通知并向全部 socket 推新快照。浏览器保持连接：快照事件豁免 epoch 校验，`draftDirty` 的本地草稿保留。
- **预设切换**：监督层在 `execute` 拦截 `presets.select`，用新 preset 环境原地换出 worker 子进程（与崩溃恢复共用同一 swap）；选中当前预设短路不换。worker 快照把 `workspace.presets` 合并为全量可用列表（含 legacy 当前项）。前端运行时面板由静态提示改为预设选择器：切换发送命令，失败提示并回退选中值，成功后由恢复快照刷新。
- `server-main.ts` 接线监督层；worker.ts 的 `selectPreset` stub 保留为无监督路径的防御。

## 测试（新增 9 项）

| 文件 | 覆盖 |
| --- | --- |
| `gui-worker-supervisor.test.ts`（新，7 项） | 意外退出换替补（事件/命令跟随新子进程）；连续崩溃耗尽预算判永久死亡且不再重拉；稳定期回满预算后再次恢复；预设切换以新 preset 环境替补且丢 `resume`；选中当前预设短路；swap 进行中并发选择被拒；替补从未就绪判永久死亡 |
| `gui-server.test.ts`（+1） | 恢复回调 → 通知（seq 1）+ 新纪元快照 + 后续广播 seq 连续 |
| `gui-workbench.test.ts`（+1） | 运行时面板选择器发送 `presets.select`；失败提示并回退选中；成功 + 新 scope 后选中值更新 |

全部以假客户端/帧层/DOM 层断言既有契约，无 skip。

## 红绿验证

| 检查 | 实际结果 |
| --- | --- |
| 新增 9 项首跑 | **9 pass / 0 fail**（supervisor 7 项 579ms） |
| GUI 组 11 文件（含真实 worker 子进程用例） | **109 pass / 0 fail**（17.89s） |
| `workflow-web` 包测试 | **18 pass / 0 fail** |
| 两包 check | 退出 0（oxlint、oxfmt、tsgo；无新增告警） |
| `agent:prepare` | 退出 0，GUI 工作台产物按新前端重建 |
| 完整 82 文件套件 | **650 pass / 25 skip / 0 fail**，3201 断言，1856.14s；与夹具复核基线（634 pass / 82 文件口径下 +16 项新增测试）相比零回归，skip 口径不变 |

## 边界与剩余

- 恢复语义为「有界 + 稳定期回满」：慢性崩溃循环（每次都活过稳定窗口）不会被预算拦住，这是有意取舍——该形态下服务可用性优先。
- 预设切换会终止旧 worker 的运行中回合与临时授权（新进程新状态），与终端交接的语义一致；切换结果以恢复快照为准，未做切换前的二次确认。
- 真实子进程路径由 `gui-worker.test.ts`（demo 模式）覆盖握手/命令回路；真实 preset 环境的端到端切换与浏览器实机点击属人工清单范围，本轮未验收。
- 崩溃恢复的实测（真实 kill worker 进程后浏览器自动恢复）待实机复验，自动测试以假客户端验证监督契约。
