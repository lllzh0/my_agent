# My Agent 当前开发交接

更新：2026-11-10。产品入口 `packages/workflow-agent`，My Agent 0.2.0 / OMP 18.10.3 / Bun 1.3.14。主线保持单 agent；TUI 和本地浏览器 GUI 共用产品控制层。

## 当前源码与 Git 状态

本批基于 `67e87d2ea3`。此前相对 GitHub main `1e93374b83` 尚有 6 个本地提交：Windows 修复 `0d60a5b0a6`、传输计时 `25bc9f886e`、复验文档 `7b6ca7b8a7`、GUI 首版 `3d00e60c6a`、Windows 测试修正 `76c897b722`、GUI 源码准备收尾 `67e87d2ea3`。用户现已授权提交本批 PDF/搜索修复，并将本地主线推送 GitHub；最终同步状态以 Git HEAD 与远端 main 为准。

GUI workspace 锁文件、工作台准备与构建、Windows 系统 tar、取消/MCP/SQLite 夹具已包含在上述提交。随后修复的 PDF 字体路径、grep 有界并发与搜索回归测试随本记录一并提交。两批均未升级依赖或修改系统 ACL；最新证据见 [PDF 与搜索验收](docs/verification/windows-pdf-search-2026-11-10.md)，上一批证据保留在 [交付与 Windows 基线](docs/verification/gui-delivery-baseline-2026-11-10.md)。

## 当前已实现

- 编程/研究工具、资源显式选择、编辑差异审批、修改来源/按轮撤销、模型管理、goal/BTW、会话新建/恢复和后台命令结果展示。
- 命名预设草稿/默认绑定、独立资源与会话目录、空闲终端交接、准备取消、保存/清理/激活及一次失败回退。
- 临时工具/技能/MCP 的单次或运行期授权、查看/撤销；退出和预设交接清空临时授权，原操作审批与目录/联网/计划限制继续生效。
- macOS arm64 Seatbelt、Windows x64 原生命令适配；Windows 使用独立 sandbox-runtime 0.0.81 alpha，Mac 保留 0.0.50，共享业务代码。
- PDF 字体目录转换为 pdfjs 接受的本地路径；grep 按排序路径进行最多 16 文件并发，保留逐次授权、稳定分页和原 15 秒上限。Win/Mac 共用实现，本批运行证据在 Windows。
- 本地 GUI：`bun run agent --gui`；流式聊天/停止、会话历史与只读预览、审批问答、按会话草稿、项目任务与人工验收、只读侧聊、模型/权限/计划/资源管理、请求轨迹。服务只监听 `127.0.0.1`，一次性票据、控制租约、世代校验、命令去重和重连均已接线；浏览器会话凭证通过 sessionStorage 支持刷新，模型密钥不交给浏览器。
- 项目任务按 `queued / active / review / done` 保存，最多关注三项；完成须人工验收和非空依据。**目前只关联整个会话，没有任务到不连续消息/轮次片段的关联**，尚未完成“按任务阅读长对话”的核心需求。
- `/trace` 记录实际传输尝试和 payload/响应头/首个 SSE 阶段。已捕获连接失败与重试造成长等待的证据；未证明唯一根因，不更改默认 max 思考或连接复用设置。

## 最新验证与边界

- 主线 GUI 导航移植（11-10，本地改动）：隔离合并预检发现 46 个冲突，按现有主线前端和协议逐项接入。包括 `$` 技能菜单和授权、会话状态、任务编号与双向跳转、保存正文的搜索和定位。修复新建项目首次保存任务或草稿的目录锁错误，以及旧草稿保存回执覆盖新搜索的情况。
- Mac 大回归 667 通过、17 跳过、0 失败。最终 GUI、协议、前端、任务存储、技能授权和历史读取定向复验 155 通过、0 失败。Edge 端到端 29 通过、1 跳过、0 失败，覆盖长技能简介、拒绝保留草稿、单次技能授权、状态徽标与标签页计数、任务双向跳转、正文命中定位和草稿保存时发起新搜索。三包检查和浏览器构建通过。离线用例跳过模型主动发起的工具审批，Windows 实机、中文输入法人工验收和远端模型未在本轮复测。

- [GUI 首版记录](docs/verification/local-gui-2026-11-09.md)：11-10 修复权限/沙箱联动、会话与草稿串扰、审批代际、刷新认证、快照竞态、去重、输入分类、流式增量、只读预览等；快速套件 144 pass，Edge E2E 23 pass / 1 skip，三包 check 和前端 build 通过。真实模型审批批准/拒绝另有记录，不能把离线 demo 的工具审批 skip 算作通过。
- GUI 合入后的 Windows 按文件覆盖历史记录为约 602 pass、23 个失败及一个挂起，**不是全量通过**。tar、SQLite 清理与取消夹具修正见 [交付基线](docs/verification/gui-delivery-baseline-2026-11-10.md)；随后 PDF/搜索三个文件 31 pass，真实 Host 的 620 文件 grep 用例 1 pass，产品 check 通过。PDF 路径与搜索超时不再列为当前未修复；POSIX 命令夹具、扩展处理器预算和完整 Windows 全量仍待处理，详见 [最新验收](docs/verification/windows-pdf-search-2026-11-10.md)。
- [11-09 Windows 复验](docs/verification/windows-merge-2026-11-09.md)：真实隔离专项 1 pass / 30 断言，进程/隔离定向 7 pass / 2 skip，trace 10 pass、传输计时 3 pass，真实 DeepSeek high/max 各一次 HTTP 200。本轮不重复调用真实服务。
- `.acl-init.lock` 已确认与本机 helper 继承 Low 标签有关，单文件改为 Medium 后原路径正常恢复、隔离通过。工作区根 Low 标签来源仍未查明，重新安装依赖可能再次继承；不把单机标签修复描述为永久产品修复。[原记录](docs/verification/windows-isolation-2026-10-30.md)。
- Windows 隔离 stdio MCP 仍在启动前拒绝；当前使用 HTTP MCP，显式 full 无隔离。arm64、GUI 隔离全流程、最新 GUI 的 Mac 实机与人工接受未完成。

## 已归档的阶段证据

- 上游六组可靠性回移：[11-04/05 验收](docs/verification/upstream-reliability-2026-11-04.md)；七组稳定性回移：[11-08 验收](docs/verification/upstream-stability-2026-11-08.md)。保持 18.10.3 与锁定依赖，不是整体上游升级；Mac/隔离 worktree 的历史全量结果不能代替最新 Windows GUI 全量。
- [临时工具](docs/verification/temporary-tools-2026-10-29.md)、[临时技能与 MCP](docs/verification/temporary-resources-2026-10-29.md)、[终端交接](docs/verification/batch3-terminal-handoff-2026-10-29.md)、[Mac 交接](docs/verification/mac-preset-handoff-2026-10-29.md)、[Windows 真实模型预设任务](docs/verification/preset-real-agent-2026-10-29.md) 保留原始测试数字和边界，各组有重叠，不累加。

## 接下来处理

1. 处理剩余 Windows POSIX 命令/权限夹具及扩展处理器预算，再复核完整 Windows 套件；PDF 路径与 620 文件 grep 超时已定向修复。保留失败正文，修复前先复现；不要删除断言、直接加 skip 或笼统增加产品超时。搜索的更大目录、并行任务与 Mac 实机仍需独立测量。
2. GUI 实机验收：Windows 审批→隔离工具→拒绝/取消→退出清理；Mac 同一共享链路；中文 IME、焦点、刷新/草稿竞态及窄窗。补 DOM 和快照并发测试；目前聊天仍以纯文本展示，Markdown 和长历史渲染成本待完善。[人工清单](docs/verification/local-gui-manual-checklist.md)。
3. 实现任务关联不连续消息片段、聚合预览、原文跳转及返回阅读位置。优先复用项目存储与只读历史，先人工纠正归属，再评估模型辅助分类；不先建立完整记忆插件。
4. GUI 内预设交接目前返回 `restart_required`；worker 意外退出时关闭服务，未自动恢复。侧聊持久化列表、安装包/升级迁移、Tauri/WebView2/高 DPI 属后续独立范围。
5. Windows stdio MCP 隔离、依赖重装后的 Low 标签、真实 Tavily/复杂研究、长期/断网/限流、大历史和真实交接故障继续单列。完成模型连通不等于任务质量或用户验收。

## 开发约束

除用户明确授权的真实服务验收外不读取 env.local；离线命令使用 `bun --no-env-file`。按工作区 AGENTS 使用 Git Bash。准备入口 `bun run agent:prepare` 同步工具视图、GUI 产物及同版本官方 native；Windows 沙箱系统安装仍是独立步骤。Git 提交/推送、系统安装、付费服务与人工接受分别授权，不用自动测试替代用户接受。
