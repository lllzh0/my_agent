# My Agent 当前开发交接

更新：2026-11-09。产品入口为 `packages/workflow-agent`，版本 0.2.0；OMP 18.10.3 / Bun 1.3.14。当前主线保持单 agent；本地浏览器 GUI 首版已实现但**全部未提交**。

## 当前基线与本轮范围

当前基线 `1e93374b83` 与 origin/main 一致。2026-11-08 批次：审查前沿（上游 2026-11-02）之后的七项 OMP 稳定性回移已合入本地主线，源码提交 `7a17120b1d` 至 `ea6db69b4f`、文档 `c5b163d294`，版本和锁定依赖保持不变；上游快照固定为 tag `upstream-snapshot-20261108`（`5e20c1cfb3`）并新增 `upstream` remote。该批已包含在 origin/main（`1e93374b83`）；本地在其之上另有 3 个未推送提交 `0d60a5b0a6`、`25bc9f886e`、`44b797c0c1`（Windows 复验与文档）。隔离 worktree 产品全量 499 pass / 16 skip / 0 fail，定向 897 pass / 0 fail，各组红绿证据见[本批验收](docs/verification/upstream-stability-2026-11-08.md)。

本地工作区在 11-08 基线上补跑了 Windows 验证（[Windows 复验](docs/verification/windows-merge-2026-11-09.md)）：真实隔离专项 1 pass / 30 断言，进程/取消/命令结果定向 7 pass / 2 skip，`/trace` 生命周期 10 pass、传输计时 3 pass，产品 `check` 通过；使用 `env.local` 授权密钥的 `deepseek-v4.1-flash` 在 high、max 两档各 1 次真实请求成功，新计时字段记录到真实 timings/transportAttempts。完整 Windows 产品全量、`agent:prepare`、新临时资源 Windows 实机、arm64 与重装依赖后的 Low 标签复查仍未进行。

本地 GUI 首版（11-07 方案，按 Task 1→7 实现，**未提交**）：新增 `packages/workflow-agent/src/control/`、`src/gui/`（协议接线、worker、控制租约、认证/事件流/服务、只读历史、项目与草稿、侧聊、轨迹）、`packages/workflow-ui-protocol`、`packages/workflow-web`（浏览器工作台），以及 `--gui` 启动分支与 `bun run gui:e2e`。阶段证据与命令见[本地 GUI 验证](docs/verification/local-gui-2026-11-09.md)：协议/控制器/存储/前端快速套件 144 pass；真实 worker 集成（项目/草稿/轨迹）通过；`--gui --demo` E2E **23 pass / 1 skip / 0 fail**，headless Edge 完成认证、发消息收回复、1440/1024/768 无横向溢出、明暗切换并留截图；真实模型 GUI 审批（批准→工具输出、拒绝→工具失败无输出）已记录。11-10 独立只读审阅发现 3 个 Blocker 与 11 个 High，已修复权限沙箱联动、会话/草稿串扰、审批代际、刷新认证、快照竞态、去重、命令分类、流式 delta、只读会话预览、stderr 泄漏等，并补相应测试；仍缺 DOM 级前端测试、快照竞态压力测试、真实浏览器人工试用（输入法/焦点/窄窗）、GUI 隔离实机、Mac 实机、完整 `workflow-agent/test` 串行全量（已按文件定界覆盖）与 `bun install` 锁文件同步。

Mac 路径回归、终端交接与临时工具授权保存在 `eae675cc32`，技能/MCP 临时授权保存在 `08e90726d8`。此前一轮完成用户批准的六组 OMP 稳定性回移，源码提交 `8c8cbedeec` 至 `3b5ee4b815` 已合入本地主线，版本和锁定依赖保持不变。详见[该轮验收](docs/verification/upstream-reliability-2026-11-04.md)。此前批次 1 `bc8ae2f29d`、批次 2 `4ad2f31dc3` 和批次 3 `58cce6f8e9` 的证据继续保留。

此前进程交接批次已实现共享 IPC、空闲门禁、准备取消、保存/清理/激活和失败回退，并以当时授权的 env.local / OpenCode Go / DeepSeek V4.1 Flash max 在单一 Windows 终端完成开源任务与 A/B/A 交接。启动版冷恢复基线单列，不混算。本轮稳定性验收全部使用本机受控服务，没有读取真实凭据文件或调用付费模型。[当前交付](docs/workflow-agent-delivery.md)、[批次 2](docs/verification/batch2-preset-management-2026-10-29.md)、[批次 3 实现与边界](docs/verification/batch3-terminal-handoff-2026-10-29.md)。

## 已完成的产品能力

- 编程与研究工具、SQLite 修改/来源记录、按轮撤销、模型管理、新建/恢复、差异审查、goal/BTW 与资源热开关。
- 墨线 TUI、草稿保持、菜单审批退让；停止时收回排队输入，避免取消后自动续发。
- 创建/覆盖/替换审批共用差异预览，绑定旧文件版本；命令前台/后台/停止共用状态、日志首尾和游标展示。
- 文件写入、审批和撤销保留 CRLF/LF 与 BOM；完整摘要不因可选短摘要失败丢弃；压缩队列按消息归属恢复，保留新输入和掉落技能。
- 本轮稳定性：拒绝输出截断的主摘要/交接，保护长行读取投影不覆盖源文件；MCP 取消/超时阻止延迟进程启动；发送前缺模型或密钥时恢复草稿；手动压缩期间结果等待落盘接回，图片异步处理后仍检查原归属；额度恢复等待计入休眠时间，普通错误保留原重试方式。
- 命名预设启动、清单检查与资源/模型/MCP/聊天/撤销隔离；A→退出→B→退出→恢复 A 已有实际请求和 macOS 终端证据。
- 临时工具授权：`request_tool` 提交具体调用，人工选择单次或当前运行；`/tools` 查看/启用/撤销。运行期授权跨同进程新对话保留，退出或预设交接清空；原操作审批和目录/联网/计划限制保持。后台任务仅凭关联 ID 收尾，停止不返回其它任务信息。[本轮验证](docs/verification/temporary-tools-2026-10-29.md)。
- 临时技能/MCP：已登记技能用 `$名称` 申请单次加载或当前运行授权，`/skills` 管理；`/mcp temporary` 对已配置服务的具体工具授权。三类共用审批队列，技能正文冻结、读取范围可撤销，MCP 工具权限与原操作审批分别检查，不修改预设。[用法](docs/workflow-agent-presets.md#临时使用-skill-和-mcp)、[验收](docs/verification/temporary-resources-2026-10-29.md)。
- 共享预设草稿编辑、显式资源选择、复制和保存前检查；取消不写盘、编辑冲突不覆盖。工作区/全局默认只影响后续启动，旧会话恢复优先原归属，模型不能触发管理入口。
- `/preset use ID [--new]` 与命名会话 `/resume` 共用终端交接；准备后才关闭源，失败回退一次。旧目标的启动/退出文本在激活前暂存，连接 key/思考强度/计划状态随命名会话保存，full/临时授权不传递。
- macOS arm64 Seatbelt 与 Windows x64 原生命令入口。Windows 使用独立 0.0.81 alpha 依赖，Mac 保留 0.0.50；共享业务代码，平台适配集中在 Shell、进程和隔离后端。

## 已有验收记录

- [合并后 Windows 复验](docs/verification/windows-merge-2026-11-09.md)：在 `1e93374b83` + 本机 2 个提交上，真实 Windows 隔离专项 1 pass / 30 断言，Windows 进程/隔离/MCP 定向 7 pass / 2 skip，`/trace` 10 pass、传输计时 3 pass、`overflow-utils` 49 pass，产品 check 通过；真实模型 `deepseek-v4.1-flash` high/max 各 1 次请求 200 并返回 `391`，真实 transport attempt 计入 trace。未跑完整 Windows 全量、未推送。
- [六组稳定性回移](docs/verification/upstream-reliability-2026-11-04.md)：合并后主目录开启 Mac 隔离/TUI 的完整产品验收 **507 pass / 8 skip / 0 fail**；隔离目录普通全量 **499 pass / 16 skip / 0 fail**；工具库完整并行 **873 pass / 13 skip / 0 fail**，会话组合 **388 pass / 0 fail**。各组有重叠，不相加。五包静态/类型检查及整批独立复核通过；主目录视图重建、native 18.10.3 和源码路径已核对，官方产品 check 通过。并行 JSON 性能比值曾失败，后续 A/B 均通过，原因仍未确定，未改解析器或阈值。未做 Windows、真实远端、硬件休眠或人工接受；未推送。
- [Windows 锁文件与工作目录修复](docs/verification/windows-isolation-2026-10-30.md)：Low helper 标签单文件改为 Medium 后原路径正常恢复成功；真实隔离专项 1 pass / 30 断言，进程/初始化取消/结果展示 11 pass，产品 check 通过。完整 Windows 回归、新临时资源的 Windows 实机及 Mac 本轮复验未运行。
- [临时技能与 MCP 授权](docs/verification/temporary-resources-2026-10-29.md)：当时产品全量 **498 pass / 16 skip / 0 fail**，真实 Mac 隔离/终端组合 **17 pass / 0 fail**；SDK 技能回归 65 pass，两包静态检查和独立复审通过。本机受控模型/MCP，未做当时批次的 Windows、真实付费服务或人工接受；实现现已保存在 `08e90726d8`，原验收文件中的 Git 状态是当时记录。
- [临时工具授权](docs/verification/temporary-tools-2026-10-29.md)：最新产品全量 **445 pass / 16 skip / 0 fail**，真实 macOS 隔离/终端专项 **15 pass / 0 fail**，静态检查和独立审查通过。localhost 模拟服务验收；未做 Windows 实机或真实付费服务验收，原 Mac 改动继续保留。
- [上一批稳定性回移](docs/verification/upstream-stability-2026-10-28.md)：macOS 产品 359 pass / 16 skip；真实沙箱/终端专项另行 10 pass。不同分组有重叠，不累加为总数。
- [macOS 与预设验收](docs/verification/mac-preset-2026-10-28.md)：实际请求、A/B/A 冷恢复、审批拒绝/返回、命令展开与后台停止。
- [Windows 原验收](docs/verification/windows-2026-10-28.md)：真实命令隔离和最小 OpenCode Go / DeepSeek V4.1 Flash max 链路；第二轮模型约 272 秒，不代表延迟合格。
- [真实代码任务](docs/workflow-agent-real-code-acceptance.md)：辅助式完成小型开源修复，另做只读核验；不等同于用户整体接受。
- [Windows 真实预设任务](docs/verification/preset-real-agent-2026-10-29.md)：10 次真实 Go / DeepSeek max 调用、请求资源/工具/历史隔离、默认绑定及 A/B/A 冷恢复通过；开源源码夹具修复后独立行为检查 45/45，未运行原项目完整 npm test。
- [终端交接](docs/verification/batch3-terminal-handoff-2026-10-29.md)：真实模型共捕获 14 次 max 请求，包含主任务 11 次及最终存储缓冲版本的旧 B→旧 A 恢复复验；A/B/A 历史和资源隔离、源码检查 45/45。另有实际取消、准备失败、源退出失败回退、计划保持及本机 HTTP MCP 关闭记录。1 次输出上限截断后继续完成，未隐去。
- [本轮 Mac 新验收](docs/verification/mac-preset-handoff-2026-10-29.md)：两处测试夹具统一真实路径，默认目录回归 30 pass / 7 fail → 37 pass / 0 fail；真实终端覆盖编辑取消/保存/绑定、同窗口 A/B/恢复 A、运行选择与权限重置、准备取消、目标引用失败和 HTTP MCP 关闭。空缓存新源码准备、离线启动/冷恢复及 check 通过；首轮全量发现一处测试提前输入竞态，经语义等待修正后最终 **396 pass / 16 skip / 0 fail**；另行开启的真实 Mac 沙箱/终端组合 **14 pass / 0 fail**，各组不相加。全部本机受控模型，不代表真实远端服务或人工接受。

历史定量证据保留在对应验收文件；本交接不再重复已完成批次的待办和逐轮保存状态。

## 仍须处理

1. 本地 GUI 首版尚未提交：等待用户确认后提交/推送；提交前跑完整 `bun test packages/workflow-agent/test`（后台已启动）、协议/前端 check+build，并执行 `bun install` 同步 `bun.lock`（新增 `workflow-web`/`workflow-ui-protocol` workspace 依赖，当前本机用 node_modules 链接绕过）。仍须补：真实浏览器人工试用（审批/拒绝/取消、输入法、键盘焦点）、受控真实模型 GUI 审批证据、Windows 隔离实机 GUI、Mac 实机、明暗与窄窗人工确认、README/HANDOFF/CHANGELOG 已更新但需复核。
2. 推送本机 3 个提交（`0d60a5b0a6`、`25bc9f886e`、`44b797c0c1`）；在 `1e93374b83` 基线上补完整 Windows 产品全量（旧全量在过时的 30 秒用例预算处中断；Windows host 用例现按 240 秒预算，预计耗时较长），并重跑 `agent:prepare`：现网原生组件仍是 10-28 安装，版本未变但视图需重建。依赖重装后仍需检查 Low 标签继承，新临时资源也需 Windows 实机验收。源清理/目标激活后的真实故障、较大历史准备成本和长期运行仍单列边界。
2. Windows 隔离 stdio MCP：当前启动前拒绝，使用 HTTP MCP；显式 full 可直接启动但没有隔离。alpha 的匿名令牌 loopback 边界保留。
3. 真实 Tavily、复杂研究任务、长期/断网/限流行为和已有研究任务的用户验收。已完成的模型连通和代码样例不再作为全新待办。
4. GUI 首版方案（`docs/superpowers/plans/2026-11-07-local-gui.md`）待用户审阅，尚未开始产品实现；Windows 上现有 TUI 与只读 HTML 导出自包含视图，原型 demo 已在 Windows 浏览器验证。GUI 接入后需分别记录 Windows 浏览器和 Windows 隔离实机证据，不能用浏览器通过代替隔离验收；Tauri 阶段还需验 WebView2、中文 IME 和高 DPI。
5. 若完整并行工具库再次出现 JSON 扫描耗时比值异常，保留环境和时序做受控对照。本轮没有证明具体原因，也没有通过降低阈值或跳过用例处理。

## 开发约束

除用户明确授权的真实服务验收外，不读取 env.local；授权使用时仅传入进程环境，不输出或保存密钥值。离线回归用 `bun --no-env-file`。源码更新后运行 `agent:prepare`，以 [产品 README](packages/workflow-agent/README.md) 为使用入口。新功能与 Git 提交/推送、系统安装、付费服务及人工接受分别记录，不用自动测试替代用户验收。
