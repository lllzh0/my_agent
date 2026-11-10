# 任务化对话历史与记忆管理

日期：2026-10-29。状态：已提供 [三个交互 Demo](../demos/session-history/index.html) 与 [接口复核说明](../demos/session-history/README.md)，尚未接入产品或启用 memory。本轮只处理同一 session 的长对话预览；跨 session 项目总览留待后续。

## 1. 问题

复杂项目里，当前 session 的对话是线性时间流，但用户脑中的工作是任务图：

- 项目分 A/B/C/D 四部分；
- 处理 A 时遇到 bug，最近 3 轮都在修 A 的 bug；
- 修完后回看，最近 3 轮和 A 主线脱节，也看不到 B/C/D 的整体进度；
- 多个 session 之间只能靠自动标题或手动改名区分，任务内容不可见。

用户希望：**以 todolist/任务节点组织对话历史；一个节点可以包含单条到多条、甚至不连续的轮次。** 例如轮次 1、5 属于 A，轮次 2、3、4 属于 B。

这不是“再加一层摘要”，而是要把对话历史的索引单位从“消息”提升为“轮次”，并建立轮次与任务节点的多对多关系。

## 2. 可行性结论

**可行，而且现有数据比预期更适合。**

关键事实：

- 会话条目有稳定 `id`、`parentId`、`timestamp`，并且按树结构保存（[session-entries.ts](../../packages/coding-agent/src/session/session-entries.ts)）。
- 用户消息可以通过 `role=user`、`synthetic`、`userInitiated`、`attribution` 区分真实用户输入和系统续跑/提醒。
- `tool_call`、`tool_result`、`task_list`、`task_update` 都在会话条目里，可以重放任务状态变化。
- 文件修改日志已经带每轮 `turn` UUID 和时间戳（[journal.ts](../../packages/workflow-agent/src/changes/journal.ts)、[store.ts](../../packages/workflow-agent/src/changes/store.ts)），可以和轮次时间范围对齐。
- 当前 `workflow.json` 的任务只有 `title/status/evidence`，没有稳定 ID、版本历史或轮次关联（[workflow.ts](../../packages/workflow-agent/src/workflow/workflow.ts)），这是需要扩展的部分。

**结论**：历史轮次可以事后重建，不需要重写旧会话；需要新增的是“任务节点 + 轮次关联 + 任务版本”这一层结构化数据。难点不在 AI，而在轮次边界规则、关联准确性和 UI 的低摩擦录入。

## 3. 轮次模型

### 3.1 什么是一轮

建议把“轮次”定义为**用户可见的一次交流**，而不是模型内部的 `turn_start/turn_end`（一次用户请求可能包含多次模型调用和工具执行）。

规则：

1. 从一条 `message` 条目开始：`role=user` 且 `synthetic !== true`，且 `attribution !== "agent"`。
2. 到下一条满足条件的用户消息之前结束；会话结束时收尾。
3. 中间的 assistant、toolResult、custom message 都属于这一轮。
4. 系统续跑、目标 continuation、提醒等 `synthetic` 用户消息不开启新轮，标记为当前轮内的 `synthetic` 活动。
5. 流式回答中的用户插话（steer）建议作为同一轮的 `sub-round`，保留 `kind: "steer"`；不要另起一个看起来像新任务的轮次。离线投影如果无法区分 steer，先并入当前轮；运行时用 `message_start` 事件和流式状态补强标记。
6. 重试/重答不新建轮次，使用同一 `roundId` + `attempt` 计数。
7. 中止、空回答也保留轮次，状态为 `aborted`，否则用户会丢失“我做过但失败了”的记录。
8. compaction 条目不是对话轮次，作为元数据挂到当前轮或会话级。
9. 分支/分叉会话：轮次以条目 ID 为锚点，关联记录必须带分支信息；UI 默认只显示当前分支，另一分支可显式查看。

### 3.2 轮次 ID

建议用 `roundId = sessionId + ":" + firstUserEntryId`，或直接使用第一条用户消息的 entry ID。原因是：

- 旧会话不需要迁移，第一条用户消息已经存在。
- 分支和恢复后 ID 仍然稳定。
- 跨会话时加上 `sessionId` 就能唯一。

需要一个投影器把 `SessionEntry[]` 转成 `Round[]`：

```ts
interface Round {
  id: string;
  sessionId: string;
  startEntryId: string;
  endEntryId: string;
  userEntryId: string;
  startedAt: string;
  endedAt?: string;
  status: "completed" | "aborted" | "running";
  synthetic: boolean;
  toolCalls: { name: string; target?: string; status: "ok" | "error" }[];
  changedFiles: string[];
  taskUpdateIndices?: number[];
}
```

投影器只读会话文件，不请求模型；可以在打开会话、恢复会话或 GUI 初次加载时运行。

## 4. 任务节点与关联

### 4.1 节点模型

```ts
interface TaskNode {
  id: string;                 // 稳定 UUID，不用 index
  parentId?: string;          // A -> A/bug-1
  title: string;
  kind: "task" | "bug" | "research" | "decision" | "side-quest";
  status: "planned" | "in_progress" | "blocked" | "done" | "abandoned";
  order: number;
  source: "user" | "agent" | "imported";
  planRef?: string;           // 可选：对应某次 task_list 快照
  createdAt: string;
  updatedAt: string;
}
```

关键点：

- **稳定 ID**：标题变化、重新排序、任务列表重写都不能改变 ID。
- **父子关系**：A/bug-1 挂在 A 下；子任务完成不等于 A 完成。
- **状态由人/工具确认**：模型说“完成”不能直接改成 `done`；必须来自 `task_update` 的 evidence 或用户操作。
- **任务版本**：`task_list` 每次重写都产生一个 `TaskSnapshot`，保留当时的标题、状态、证据和轮次；旧节点不删除，改为归档或标记被替换。

### 4.2 轮次关联

```ts
interface RoundLink {
  taskId: string;
  roundId: string;
  role: "primary" | "related" | "context";
  source: "manual" | "agent_task_update" | "auto_suggest" | "imported";
  confidence?: number;        // 0–1，仅 auto_suggest
  confirmed: boolean;
  createdAt: string;
}
```

多对多是必要的：

- 一个任务可以有不连续轮次（A: 1,5）。
- 一轮也可能同时服务多个任务（修复 A 的 bug 时顺手改了 B 的测试）。
- `primary` 用于“当前主要在做哪个任务”，`related` 用于“这轮和它有关但不是主线”。
- 自动建议必须 `confirmed: false`，在 UI 里显示为建议，不能静默改历史。

### 4.3 关联从哪里来

按可靠性排序：

1. **agent 的 `task_update`**：当模型调用 `task_update(index, status, evidence)` 时，宿主知道当前轮和任务 ID，自动建立 `source: "agent_task_update"` 的关联。这是最高置信度，但仍然允许用户取消。实现上在 host 的 `message_start` 记录 `currentRoundId`，`task_update` 从 `RunState` 读取，不从工具参数猜。
2. **用户手动关联**：在轮次卡片/时间线上多选，选择“关联到任务”；支持拖拽、键盘批量、拆分本轮。
3. **当前焦点继承**：如果用户正在查看任务 A 并发送消息，默认把新轮关联到 A，同时提供“取消关联/改到 B”的入口。低摩擦，但不能强制。
4. **启发式建议**：文件路径、工具名、任务标题关键词、来源 ID、时间邻近度；只在 UI 里显示“建议”，用户接受后才写入。
5. **可选 embedding/LLM 建议**：用本地 embedding 或 Mnemopi 召回相似任务，生成候选；默认不调用远程模型，不自动应用。

### 4.4 任务状态历史

当前 `Workflow.replace()` 会覆盖整个数组，`update(index)` 按数组下标更新；这既不能追溯，也不能稳定关联。建议改为：

- 每个任务有稳定 `id`；
- `task_list` 重写时显式沿用稳定 ID，新增分配新 ID，删除标记 `archived`；标题相同不足以证明同一任务，旧数据的身份对齐需单独确认；
- 每次 `task_list`/`task_update` 追加一个 `TaskSnapshot`（轮次 ID、时间、任务数组）；
- `workflow.json` 只保留当前视图；历史快照存 session custom entries 或 sidecar。

这样即使模型把任务列表从 4 项改成 5 项，旧的 A/B/C/D 节点和轮次关联仍然可用。

## 5. 存储方案

### 5.1 权威数据：session custom entries

建议用 `SessionManager.appendCustomEntry` 写入：

- `customType: "my-agent.task-history.v1"`：独立命名空间，data 区分节点创建/修改、轮次关联和任务快照事件；
- data 携带独立 eventId、稳定 taskId、round entry ID 与关联来源；不覆写底座保留的 todo 条目。

原因：

- custom entry 不进入模型上下文，不会被 LLM 误读；
- 与会话文件同生命周期，导出/恢复/分叉时一起走；
- 天然有 `id/parentId/timestamp`，可分支；
- 不需要新数据库，旧会话仍可打开。

### 5.2 派生索引

为了 UI 快速查询，可在 `state/<sessionId>/` 下建一个可重建的 `threads.sqlite`：

- `rounds`：轮次投影；
- `task_nodes`：节点；
- `round_links`：多对多；
- `task_snapshots`：版本。

索引不是权威数据；删除后可以从 session entries 重建。跨会话项目视图再建一个 project-level 索引，只存 `sessionId/path/taskId/roundId` 引用，不复制对话正文。

### 5.3 不要只写 workflow.json

`workflow.json` 是当前任务的展示缓存，不是历史记录：它会被覆盖、没有分支、没有稳定 ID。任务历史必须写入 session 层或可重建索引。

## 6. UI 形态

> 2026-10-29 本轮修订：聊天仍按时间完整显示。选任务只改变预览，不过滤模型上下文、不切换执行焦点、不改状态。任务面板默认关闭，避免任务管理界面压过聊天。

本轮 [Demo](../demos/session-history/index.html) 提供三种形态，共享同一关联模型和虚构的 10 轮会话：

### A. 顶部清单（推荐默认）

平时只有“任务回看”入口。打开后点 A 显示 #1、#5，点 B 显示 #2、#3、#4；点轮次定位原文，可返回原阅读位置。

适合偶尔回顾，关闭后恢复完整聊天空间。

### B. 按需窄侧栏

按需打开右侧预览，集中对照多个任务；窄窗口使用临时覆盖。没有常驻任务树、记忆面板或多栏仪表盘。

适合连续查阅，任务选中不改变当前执行任务。

### C. 对话内折叠

最近 #8–#10 都在修 A 下的重复写入问题，折为一段摘要，展开仍是三轮原文。消息旁的任务锚点可以预览非连续轮次，不重排原文。

适合减少连续 bug 排查的视觉噪声；完成 bug 不等于完成 A。

### 后续：跨 session 项目总览

本轮不实现。多会话入口与记忆召回不能作为当前单 session 预览的前置条件。

多 session 项目、隔天回来和交接的需求单独确定范围。

### 共同交互

- **轻量状态提示**：bug 已解决，但 A 主线仍在进行；不显示主线偏离评分或警报。
- **回看主线**：只打开 A 的原轮次预览，不替用户发送继续执行的消息。
- **未归类桶**：任何轮次都不会消失；可以后续关联。
- **关联徽标**：手动 / agent / 自动建议必须可区分。
- **同轮多关联**：本轮用 #7 的 C 主关联/B 相关关联演示；编辑、拆分、批量归类暂不加入预览界面。
- **多对多**：一轮可以关联多个任务，但只有一个主关联。
- **不自动改历史**：自动建议默认不写入；用户确认后才落盘。

## 7. 与记忆管理的关系

### 7.1 omp 现有的记忆后端

`memory.backend` 有五种模式（[memory.md](../memory.md)）：

| 模式 | 作用 | 与任务历史的关系 |
| --- | --- | --- |
| `off` | 不运行记忆 | My Agent 当前默认 |
| `local` | 项目级会话摘要 + lessons，启动时注入 | 偏长期知识，不保留轮次映射 |
| `hindsight` | 远程 bank 记忆，recall/retain/reflect | 远程、语义召回，不适合作为本地权威索引 |
| `mnemopi` | 本地 SQLite 工作/情节记忆、facts、图、embedding | 最适合做任务摘要和跨会话召回 |
| `sharpshooter` | 项目决策文件（architecture/product/style） | 明确排除“当前任务状态/进行中 bug”，不适合 |

Mnemopi 已经按 `session_id`、`source_id`、`message_count`、`retained_through_user_turn`、`cwd` 保存 episode，并支持 metadata、facts、episodic graph 和本地 embedding（[mnemosyne-memory-backend.md](../mnemosyne-memory-backend.md)、[state.ts](../../packages/coding-agent/src/mnemopi/state.ts)）。它是最接近“任务记忆”的底座。

### 7.2 为什么不能直接把任务历史做成 memory

- **权威性**：memory 是启发式上下文，可能摘要、合并、过期、冲突；任务关联需要精确的 entry/round ID，不能靠 recall 猜。
- **可用性**：memory 默认关闭；My Agent 还显式设置 `"memory.backend": "off"` 和 `"autolearn.enabled": false`（[host.ts](../../packages/workflow-agent/src/runtime/host.ts)）。GUI 不能在 memory 关闭时不可用。
- **成本与隐私**：local 需要模型抽取，mnemopi 可能需要 embedding/LLM，hindsight 是远程；任务历史应该是零额外模型请求、本地可用的。
- **可审计**：用户需要看到“轮次 1,5 属于 A”的确定性映射；memory 的 recall 分数不能替代。
- **分支/撤销**：会话有分支和重试；memory 的全局摘要无法表达“这个轮次在另一个分支”。

### 7.3 有没有现成的 OMP 记忆插件可复用

- **OMP 的 memory backend 不是可注册插件**：`MemoryBackendId` 是固定 union，`resolveMemoryBackend()` 只识别五个内置 ID（[types.ts](../../packages/coding-agent/src/memory-backend/types.ts)、[resolve.ts](../../packages/coding-agent/src/memory-backend/resolve.ts)）。新增后端要改类型、设置枚举、resolver 和实现，属于 fork 级修改。
- **Mnemopi 的 PluginManager 不是外部插件系统**：它内置 logging/metrics/filter/compression，但 `discoverPlugins()` 目前直接返回空数组，插件目录没有实际加载逻辑（[plugins.ts](../../packages/mnemopi/src/core/plugins.ts)）。写一个“Mnemopi 插件”需要先改 Mnemopi 的发现/加载代码。
- **Extension 可以持久化自己的任务日志**：虽然 `ctx.sessionManager` 是只读接口，`ExtensionAPI.appendEntry()` 明确支持不发送给 LLM 的持久化条目，实际接到 `SessionManager.appendCustomEntry`（[类型](../../packages/coding-agent/src/extensibility/extensions/types.ts)、[接线](../../packages/coding-agent/src/modes/runtime-init.ts)）。使用 `my-agent.task-history.v1` 等独立命名空间，从 `getBranch()` 重建；不能期待 append 自定义条目自动修改产品的 `workflow.json` 或底座 todo 缓存。
- **Extension 的 memory 接口范围有限**：`ctx.memory` 提供 `status/search/save`，save 只有 `content/context/source/importance`，无任意 metadata 或 memoryType 参数；当前 Mnemopi 实现以 `fact` 保存（[类型](../../packages/coding-agent/src/memory-backend/types.ts)、[实现](../../packages/coding-agent/src/mnemopi/backend.ts)）。任务引用可以放在 source/context，不能直接假设支持 task 类型保存。
- **产品当前没有开放 memory 工具**：`restrictToolNames: true`，工具目录不含 `recall/retain/reflect/learn`；即使把配置改成 mnemopi，也要把工具和 UI 一起接入。

本轮另查到 [pi-memsearch](https://github.com/espadat-studio/pi-memsearch)，适合参考跨会话语义召回与来源展开；当前 1.5.1 的 peer 依赖是 pi 的 `@earendil-works/*` 包，不能据此宣布与本仓库 OMP 18.10.3 直接兼容，本轮未安装。没有把某个扩展认定为已完整覆盖本需求。

**结论：先做轻量 task-history extension 或等价产品模块，无需新造通用 memory backend。** 权威的关联日志与可选的 Mnemopi 摘要召回分开；不需要先 fork OMP 才能持久化任务关联。

### 7.4 推荐的分层

```text
┌──────────────────────────────────────────────┐
│ GUI：任务时间线 / 任务树 / 内联分组 / 总览    │
├──────────────────────────────────────────────┤
│ 结构化任务日志（权威）                        │
│ session custom entries + 可重建索引           │
│ TaskNode / Round / RoundLink / TaskSnapshot   │
├──────────────────────────────────────────────┤
│ 可选 Mnemopi 适配层（派生，不权威）            │
│ 任务摘要、跨会话 recall、当前焦点提示          │
├──────────────────────────────────────────────┤
│ 可选 memory backend（off/local/mnemopi/...）  │
└──────────────────────────────────────────────┘
```

- **MVP 不启用 memory**：任务历史完全离线可用。
- **需要跨会话“上次做到哪”**：评估 Mnemopi，先通过现有 memory.save 把任务引用放在 source/context；需要定制 task 类型或 metadata 时再设计适配。recall 结果只作为建议，不自动改任务状态。
- **需要项目决策记忆**：继续用 sharpshooter，但不要让它承担任务状态。
- **需要插件化复用**：等任务日志 API 稳定后，把它封装成 omp extension（读取日志 + `ctx.memory.save` + 注册 `task_recall` 工具），而不是新 memory backend。

### 7.5 如果一定要做插件，做什么

推荐做 **“task memory extension”**，不是新后端：

- 监听 `turn_start/turn_end`、`tool_call`、`agent_end`；
- 从 `ctx.sessionManager.getEntries()` 投影轮次；
- 用 `pi.appendEntry()` 追加自己命名空间的任务与关联事件；从当前分支重建，sidecar 只作可重建缓存；
- 用 `ctx.memory.save` 保存任务摘要（仅在 memory 开启时）；
- 注册 `task_recall` / `task_status` 工具；
- 提供只读 JSON 给 GUI 宿主；
- 自定义日志可以保存已确认关联，但不能自动完成产品任务或改写底座保留条目；摘要不是权威日志。

如果以后要服务其他 omp 用户，再把它提升为独立 package；在当前产品里，先放在 `workflow-agent` 内更简单。

## 8. 开源参考

以下只列已核实的项目；没有找到一个完全实现“任务节点 ↔ 不连续轮次多对多”的项目，这个组合本身是空白。

| 项目 | 可借鉴 | 不覆盖 |
| --- | --- | --- |
| [Roo Code · Task Todo List](https://roocodeinc.github.io/Roo-Code/features/task-todo-list) | 聊天内 checklist、PENDING/IN_PROGRESS/COMPLETED、任务头进度摘要、`update_todo_list`、环境详情里的持久提醒 | todo 不绑定具体轮次/消息 |
| [Roo Code · new_task](https://roocodeinc.github.io/Roo-Code/advanced-usage/available-tools/new-task) | 子任务独立对话、parent/child 任务栈、task ID、父任务暂停/恢复、完成摘要回传 | 子任务是独立会话，不是同一对话内的轮次分组 |
| [Roo Code · Boomerang Tasks](https://roocodeinc.github.io/Roo-Code/features/boomerang-tasks) | Orchestrator 委派、任务层级导航、上下文只通过 `new_task`/`attempt_completion` 传递 | 没有“A 的轮次 1,5”这种映射 |
| [Roo Code Task.ts](https://github.com/RooCodeInc/Roo-Code/blob/main/src/core/task/Task.ts) | `taskId/rootTaskId/parentTaskId`、`todoList` 与 `apiConversationHistory` 分离；任务元数据和消息历史分开存 | 代码层没有轮次关联表 |
| [LibreChat · Fork](https://www.librechat.ai/docs/features/fork) | 从任意消息分叉、可见消息/相关分支/全部分支三种复制范围、非线性的对话历史 | 分支不是任务；没有 todo 节点 |
| [Devika](https://github.com/stitionai/devika) | 项目级组织、把高层任务拆成步骤、项目内进度查看 | README 没有任务级聊天分组 |
| [GPT-Pilot](https://github.com/Pythagora-io/gpt-pilot) | Tech Lead 写任务、Developer 拆分、Reviewer 回退的流水线 | 没有任务列表 UI 与对话历史的绑定 |

可借鉴的组合：

- Roo Code 的 **任务 ID + 父子任务 + todo 持久化**；
- LibreChat 的 **非线性历史与分支可视化**；
- 本项目的 **轮次投影 + 多对多关联 + 当前焦点**。

## 9. 实施计划

### 本轮已完成：三个只读交互原型

[顶部清单 / 按需侧栏 / 对话内折叠](../demos/session-history/index.html) 已实现同一份虚构会话的预览、原文定位与返回。以下阶段仍是产品接入计划，不能把 Demo 当作真实会话投影、日志持久化或记忆接入验收。

### Phase 1：只读投影（不改产品存储）

- 从 `SessionEntry[]` 投影 `Round[]`；
- 覆盖 synthetic、steer、retry、abort、compaction、branch 的测试；
- 采用选定的轻量预览形态，读取真实会话；不默认增加时间线或常驻任务树；
- 任务节点暂时只来自当前 `workflow.tasks` + 手动创建。

### Phase 2：权威任务日志

- 扩展 `Workflow`：稳定 ID、任务版本、`task_update` 轮次关联；
- 写入 `task_node/task_link/task_snapshot` custom entries；
- 增加可重建的 `threads.sqlite` 索引；
- 支持手动关联、拆分轮次、未归类桶、当前焦点。

### Phase 3：自动建议与项目视图

- `task_update` 自动关联；
- 文件/关键词/embedding 建议（默认只建议）；
- 跨会话 project index；
- 项目总览、主线偏离提示、记忆摘要。

### Phase 4：可选 Mnemopi 适配

- 任务摘要 retain 到 Mnemopi，metadata 带 `task_id/round_ids/session_id`；
- 跨会话 recall 作为“相关任务”建议；
- 不改变权威日志；memory 关闭时自动跳过。

## 10. 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 轮次边界规则不完整 | 轮次归属错误 | 明确 synthetic/steer/retry/abort/branch 规则；用真实会话做 fixture |
| 任务 ID 不稳定 | 关联错乱 | 稳定 UUID；task_list diff 保留 ID；快照版本 |
| 自动关联误判 | 用户不信任 | 默认只建议；显示来源/置信度；一键撤销 |
| 一轮多任务 | 单父节点不够 | 多对多关联 + primary/related |
| 旧会话无任务数据 | 历史无法回填 | 只读投影 + 从 task_list/task_update 结果重放；用户手动补 |
| 多会话索引陈旧 | 总览错误 | 可重建索引；以 session entries 为准；启动时增量刷新 |
| 记忆摘要过期 | 误导 | 标注“摘要，非证据”；引用原始轮次；不自动改状态 |
| 性能 | 大会话卡顿 | 投影缓存 + 虚拟列表 + 按需加载轮次详情 |

## 11. 验收标准

1. 10 轮会话投影出 10 个轮次；synthetic 续跑不新增轮次；steer 标记为子轮；retry 不新增轮次。
2. A: 1,5；B: 2,3,4 的不连续映射在时间线和任务树中正确显示。
3. 一轮可以关联 A 和 B，UI 显示主关联/相关；取消关联不丢轮次。
4. 未归类轮次始终可见，可后续关联。
5. `task_update` 自动关联可被用户取消；自动建议默认不落盘。
6. 分支会话中，另一分支的轮次不混入当前视图。
7. memory 关闭时功能完整；memory 开启时摘要只作为建议，不修改权威关联。
8. 跨会话项目总览属于后续阶段，不纳入本轮单 session 原型验收。

## 12. 一句话结论

**先做结构化任务日志，不要先做 memory 插件。** 轮次投影和多对多关联解决“可读性和主线脱节”；Mnemopi 只作为可选的跨会话摘要/召回层。这样 GUI 离线可用、历史可审计，也不会把记忆的启发式结果当成事实。
