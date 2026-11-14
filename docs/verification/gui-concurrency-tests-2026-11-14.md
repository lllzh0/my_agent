# GUI DOM 与快照并发测试补齐（2026-11-14）

Windows x64 / Bun 1.3.14，`win` 分支（基线 `7c30c61c7d` + 夹具复核两笔）。处理 HANDOFF「接下来处理」第 1 项中的「补 DOM 和快照并发测试」，对应 11-09 记录的缺口：快照竞态缺少专门并发测试、DOM 级前端测试仍缺（刷新/IME/草稿竞态）。本批仅新增测试，产品代码零改动。

## 落点与机制确认

- **服务端快照并发** → 扩展 `test/gui-server.test.ts`（FakeWorker 增加 `snapshotDelayMs`，可让快照真正在途以制造多 socket 重叠）。关键机制：`sendSnapshot` 把 socket 加入 `snapshotSockets` 后至游标捕获之间无 await（同步窗口），因此**加入前发布的事件必须靠广播送达、加入后发布的事件走重放**；并发测试据此在已连接的 socket 上触发重快照，而不是初连时序碰运气。
- **DOM 并发** → 扩展 `test/gui-workbench.test.ts`（真实 `workflow-web/src/main.ts` 打包 + linkedom 沙箱，已有 harness 不变）。关键机制：`render()` 在 IME 合成期间置 `renderPending` 并保持 DOM 不动，`renderLiveEntries` 见 `renderPending` 时退回 `render()`，compositionend 单次冲刷；`syncDraftFromServer` 在同会话 `draftDirty` 时保留本地草稿。

## 新增测试（7 项，全部断言既有产品契约）

| 层 | 测试 | 契约 |
| --- | --- | --- |
| server | concurrent re-snapshots deliver a flooding event log without gaps or duplicates | 3 个已连接 socket 并发重快照 + 逐快照事件洪峰：每 socket 恰好 1 帧快照、3 条洪峰事件各恰好一次（广播 + 重放互补，无缺口无重复） |
| server | a resume that would need its own snapshot defers to the opening snapshot in flight | 快照在途时 `snapshotSockets` 互斥：需要快照的 resume 不二次构建，可重放的 resume 不抢先出帧 |
| server | an epoch reset during the opening snapshot retries once under the new epoch | 快照构建中 epoch 变化 → 恰好一次重试，新纪元下 cursor 归零、后续事件 seq 连续 |
| server | the command result cache evicts the oldest entry beyond 128 and re-executes it | 129 条命令后最旧结果被淘汰：重发重执行、最新条目仍命中缓存 |
| DOM | transcript updates during IME composition stay deferred until compositionend flushes once | 合成期间 shell 重建与增量 transcript 更新一并延后，compositionend 单次冲刷到最终态且文章数不增 |
| DOM | a fresh snapshot during streaming replaces the transcript and keeps the unsent draft | 流式中到达更高 cursor 的快照整帧替换 transcript（不追加、不残留），未发草稿保留 |
| DOM | a runtime generation switch during streaming drops the previous session's entries | generation 切换发生在流式洪峰中：旧会话条目不残留，新会话条目正常渲染 |

## 红绿验证

| 检查 | 实际结果 |
| --- | --- |
| 新增 7 项首跑 | **7 pass / 0 fail** |
| `gui-server` + `gui-workbench` 全量 ×2 | **35 pass / 0 fail** ×2（8.58s / 8.49s） |
| GUI 组 9 文件 | **99 pass / 0 fail**（10.95s） |
| 产品 check | 退出 0（oxfmt 首轮报 1 文件格式问题，已按其规则修正后复检通过；oxlint/tsgo 通过） |
| 产品代码改动 | 0 文件；仅两个测试文件 +203 行 |

## 边界与剩余

- 服务端并发测试断言在帧层（传输契约），前端 reducer 不变量的状态层断言已由 `workflow-web` 包既有测试覆盖，不重复。
- IME 的候选窗口行为、真实键盘焦点仍属人工清单（浏览器 E2E 的合成输入腿已覆盖发送侧）；本批 DOM 测试验证的是合成期间的渲染延后与冲刷契约。
- FakeWorker 的 `snapshotDelayMs` 为增量字段，既有测试不受影响。
- Mac 实机未跑本批测试（纯 Node/linkedom 侧无平台分支，但按纪律不以 Windows 通过代替 Mac 验收）。
