# 多 agent 协作方案比较与优化候选

日期：2026-10-19。本文是保存检查点后的只读、有限范围方案评估，不是新一轮实现批准，也不是全仓库审查。

后续进展注：下文保留评估时的基线与复现数据。当前 `codex/team-scheduler-wait` 已实现动态补位、指定等待、单成员及后代停止、轻量时间线、任务范围/交付/停止约定和结构化报告，具体状态及验证见 [交接](../HANDOFF.md) 和 [协作说明](workflow-agent-collaboration.md)。本次分派直接复用成员 ID，成员与负责人一一对应；根 todo 仍是整体计划，成员交付不自动完成 todo。共享抢单、任务依赖、运行中消息操控及隔离并行写入仍是候选，不能据本注声称已落地；真实效率收益也尚未验证。

本地保存：协作分支 **b23f3fb0fa**；main 的逻辑调用计数说明 **c8b5ccbd10**。保存后两工作区干净，未推送。本轮重新执行产品 check（oxlint、oxfmt、tsgo）通过，审查核心哈希与既有验证记录一致；343 pass / 6 skip / 0 fail 是前一轮最终树完整测试，本轮没有重复整套。此文形成后是唯一新增的未提交文档。

结论：保留现有模型执行与权限边界，先改调度和等待，再补任务合同与结果交接。角色数量、选模和空白决策者已经具备；多 agent 的实际质量、token 和速度收益仍需真实任务对比。

## Routing Decision / 范围

使用 brainstorming 的调研路径、code-quality-workflow 的 focused architecture 检查。A0：目标为保存已有成果并比较协作短板；红线为不改运行行为、不推送、不装外部依赖、不执行下载代码、不访问个人模型配置；验收为本地提交、源码依据、官方来源、可复现的窄测试和分阶段建议。资料路由 code-quality-workflow / ST-A0，知识快照 2026-08-18，无设计候选。

本地覆盖：collaboration 的 controller、runner、store、types、tools、context、提示模板；CaseService 的裁决/写入门；host、team TUI；Workflow 待办；原生 executor 的会话打开路径、schema 入口及 Semaphore。没有重新审查所有原生执行器、所有案件分支、全部 provider、生产会话或工作副本合并。

对照原始源码：OMP main 5d72f5d3f49a802e51d04c810002eb1830440172；OMO dev c2c258d6ea7284b3aeae052fbcee3a5231e0793e；OpenHands SDK main 33d8aa29c3078d074799e2fbf5e847aeb2d71360。它们的文档能力不等于本地 18.10.3 全部已适配。OpenCode 和 Roo 使用本日读取的官方页面，未锁定其整个仓库或安装实测。

## 当前已经有的能力

- 同角色多个实例、多个 coordinator 继续分派，避免固定角色流水线。
- root/member/decider 显式选模和强度、冻结连接身份、密钥隔离。
- 组内消息、阶段性发现、重启后的持久结果、不会自动重放中断成员。
- 共用逻辑调用、已观察 token 和墙钟预算；未知消费与零消费分开。
- 双方本人陈述、匿名证据、全新决策上下文、补证/转人工及争议写入约束。
- 成员对话历史能够继续：runner 使用同一个成员 ID 和 artifactsDir，原生 executor 在相应 members/<id>.jsonl 上调用 SessionManager.open。keepAlive:false 关闭活实例，并不代表清空历史。因此不能把“成员没有会话记忆”列为缺口。

## 公开源码方案对照

| 方案 | 本次证实的能力 | 对本项目有用的部分与边界 |
|---|---|---|
| [OMP Task](https://github.com/can1357/oh-my-pi/blob/5d72f5d3f49a802e51d04c810002eb1830440172/docs/tools/task.md) | 原生执行器、结构化输出、异步任务与隔离/合并接口 | 本地已有 Semaphore、输出 schema 和会话执行层可以复用；包装层需要继续负责产品权限、来源和案件一致性，不能直接放开原生全部发现/工具 |
| [OMO Team Mode](https://github.com/code-yeongyu/oh-my-openagent/blob/c2c258d6ea7284b3aeae052fbcee3a5231e0793e/docs/guide/team-mode.md) | 共享任务、成员领取、邮箱、停止协商、可选 worktree/tmux | 可借鉴任务所有权与队内可见性；其 team_create 禁止嵌套，不等于所有 task 子委派都被禁止。不能简单宣称本项目独占嵌套协作 |
| [OpenCode agents](https://opencode.ai/docs/agents/) | 自定义角色、独立模型/权限、子会话导航 | 本项目角色模型已补齐，仍可改善角色定义和实例导航；自动发现全局代理配置不应照搬到本项目 |
| [OpenHands SDK 示例](https://github.com/OpenHands/software-agent-sdk/blob/33d8aa29c3078d074799e2fbf5e847aeb2d71360/examples/01_standalone_sdk/25_agent_delegation.py) | 子 agent 注册、各自上下文与工具、并行委派、追问复用、可视化和合计费用示例 | 借鉴交接展示与生命周期观察；本地已有历史、合计用量，不能重复列为缺失。此处只核对示例，未评测它的任务完成率 |
| [Roo Boomerang](https://roocodeinc.github.io/Roo-Code/features/boomerang-tasks/) | 父任务暂停、子任务独立上下文、简短结果返回、层级导航 | 借鉴有边界的交接；这套文档主要描述层级交接，不能据此认定其具备任意并行团队调度，也不宜把主 agent 强制改为只调度 |

[OMO 依赖判断](https://github.com/code-yeongyu/oh-my-openagent/blob/c2c258d6ea7284b3aeae052fbcee3a5231e0793e/packages/team-core/src/team-tasklist/dependencies.ts) 和 [任务领取](https://github.com/code-yeongyu/oh-my-openagent/blob/c2c258d6ea7284b3aeae052fbcee3a5231e0793e/packages/team-core/src/team-tasklist/claim.ts) 把任务、负责人及阻塞条件作为明确合同，而不是依靠成员名字和自由文本猜测。设计上值得借鉴；[OMO 根许可证](https://github.com/code-yeongyu/oh-my-openagent/blob/c2c258d6ea7284b3aeae052fbcee3a5231e0793e/LICENSE.md)含 Sustainable Use License 1.0 及第三方组件例外，本次只参考设计，不将整个 team-core 当作 MIT 代码直接复制。

## Findings / 已证实路径与功能差距

本节优先级是开发顺序，不是宣称存在安全漏洞。此次没有确立新的安全/正确性阻断；以下是优化证据和能力缺口，不代替完整代码审查。

| 优先级 | 当前差距 | 代码依据 | 建议与代价 |
|---|---|---|---|
| P1 | 新到任务可能等待整批慢成员，空槽闲置 | controller.ts:392–411；真实控制器窄测试见下 | 复用原生 Semaphore，按可用槽调度新任务；需重新验证停止、后代唤醒和延后清理，不只是换一个 Promise API |
| P1 | team_wait 只能等整组，无目标和首个结果模式 | tools.ts:70–80、controller.ts:537–551 | 增加按实例 ID、any/all 和游标等待；新增等待超时只结束等待，根会话取消仍遵循整组取消，避免重放旧结果及反复轮询 |
| P1 | 只能整组停止，缺少单实例及其后代的受控停止 | tui/team.ts:30–32、controller cancel 入口 | 逐实例停止后保留局部发现和已用预算，正确通知父任务；争议案件不能因停止一方被自动判定 |
| P2 | 待办和成员分派未形成共享任务合同 | Member.task 是文字；workflow/workflow.ts:3–9 只有 title/status/evidence | 增加稳定任务 ID、范围、交付、负责人、可选依赖与原子领取；与现有 Workflow 建立单一权威或明确映射，避免另造互相矛盾的状态库 |
| P2 | 普通成员结果主要是自由文本，存在固定截断 | runner.ts:137–139 structured:false；controller.ts:485、518、358 的 32000/4000 截断 | 简短结论、证据引用、未完成项、检查及截断标记独立表示；复用原生 schema/validator，保留文本兼容，不能把格式校验当成事实核验 |
| P2 | 消息按下一有界轮次处理，没有明确接收状态和按类通知 | controller.ts:325–346、431–438；TeamMessage 只有 seq/from/to/text | 区分普通消息、补充要求、阶段发现和完成；队列接收不等于成员已处理。先补可见状态与事件，再评估是否需要运行中 steering |
| P2 | TUI 以总数和数据面板为主，定位慢任务成本较高 | host.ts:163–178、tui/team.ts:21–28 | 轻量实例树、当前工具、等待/启动/执行/清理耗时、单实例详情与取消；保留原始统计查看，不必先引入 tmux 或 GUI |
| P3 | 子实例只读，没有隔离并行实现代码 | runner.ts:78–86、roleTools 白名单 | 有实测需求再接 OMP isolation/worktree 执行及合并；必须接通权限、来源/撤销、争议文件检查和显式合并验收，不能直接增加 write/bash |

当前 auto 协作的提示已要求独立分工、尽早分派、避免主 agent 重复调查；这些不是新增建议。它们仍主要靠模型遵守，因此需要量化重复阅读、重做比例和有效发现，不能只再加几句提示词就宣称效率提升。

### 受控调度复现

真实 Collaboration 控制器、SQLite、maxParallel=2，使用无模型/无网络的受控 runner：

| 事件 | 毫秒（从测试开始） |
|---|---:|
| A、B 开始 | 2 |
| C 入队 | 12 |
| A 完成、出现空槽 | 24 |
| B 完成 | 204 |
| C 才开始 | 205 |
| C 完成 | 346 |

出现约 **181ms 空槽闲置**。原因是 #drain 对当前 queued 快照执行整批 allSettled 后，才重新取队列。此结果证明特定路径的调度延迟；没有实现优化版，也没有真实模型任务对照，不能换算成产品提速百分比或 token 节省。

窄脚本和原始 JSON 在父目录 artifacts/team-scheduler-probe-2026-10-19.{ts,json}，均未加入 Git。测试运行后删除了自己建立的临时 SQLite 目录。

## Refactor or Slimming Signals / 复用与取舍

- 调度改控制器边界，继续使用原生 Semaphore、runSubprocess 与清理回调；不新增调度框架、模型循环或消息服务。
- 成员会话历史、固定模型身份、预算及空白裁决保持现状。不能因参考其他项目就改成固定“规划→执行→审查”的流水线。
- 任务板可以借鉴 OMO 的领取/依赖合同，但需先确定与 Workflow 的关系；直接搬整套 team-core 会带来存储、目录、依赖与授权适配工作。
- 原生结构化输出已有基础；启用时需验证工具白名单、收尾调用和失败重试仍受现有预算，不把“要求 JSON”变成无限纠错调用。
- OpenHands 是不同语言/运行时的 SDK；参考行为合同，不为本项目替换 Bun/OMP。

## Gate Recommendation / 建议的实施顺序

第一批：**动态补位 + 按目标等待**。controller 采用 Refactor Backlog / Staged Refactor；tools 的等待接口为单独、有兼容默认值的行为变更。保留 team_wait() 等整组的旧语义，新增目标和 any/all，不增加自动模型总结。两项分别提交、分别回归。any 可能增加主 agent 唤醒次数，所以默认保留 all，按游标仅返回新变化，不强制每个完成事件都调用模型汇总；对比时同时统计额外根调用。核心目标是“已知有空槽的后续任务不被慢批次拖住；只等 A 不必等 B”。

第二批：单实例取消、轻量运行时间线，再补任务 ID/范围/交付与结构化结果。任务依赖是可选关系，由当前任务需要决定，不能强制所有角色走统一流程。

第三批：根据真实编程与研究对照决定是否增加隔离并行写入、角色自定义及更复杂的执行恢复。硬编码 provider 路由、自动换连接、无界恢复失败任务均不在建议范围。

第一批验收应覆盖：新增任务及时取得空槽；并发始终不超设置；coordinator 的后代不会因父任务等待占槽；停止后无新准入；超时不误取消未选任务；游标不重复交付；旧组事件不唤醒新组；预算、模型连接、争议门与延后清理保持原合同。性能对照应使用相同假任务耗时及代表性真实任务，而不是预设一个未经测量的提速百分比。

## Do Not Touch Yet

保持空白上下文决策者、双方本人陈述和转人工选择；保持显式资源、凭据隔离、子实例只读、组预算和未知用量标记。保留 main 单 agent，不把对照项目的全局配置扫描、插件自动发现、OAuth 或工具权限一并打开。GUI、常驻团队进程、自动重放崩溃任务及所有成员并行写入尚无本轮批准设计。

## Verification Gaps / Residual Risk

已执行：当前代码 check、提交前 diff 检查与敏感形态扫描、两次本地提交并核对工作区；一项真实控制器的无模型调度复现；读取所列官方文档/源码并记录上游提交。没有运行外部项目，也没有证明其优于本项目的质量或稳定性。

没有真实模型效率对照、故障恢复/多进程压力测试、采用任一新方案后的回归或人工 TUI 验收。消息与结果格式的改进仅是有代码依据的候选，不代表已经节省 token。此文不是新的实现规格；进入实现时按选中的小批次补齐行为合同、迁移/兼容、测试和回退点。

## 2026-11-15 增补：移植评估与修改建议

背景：分支自 2026-10-24 停摆，落后 main 63+ 提交；main 期间重写了 preset 体系（supervised handoff）、重构出 control 层（ProductUI/审批桥/交互队列）并交付了浏览器 GUI。worktree 未提交工作已存档为 `fb10cf214a`；设计文档与验证记录已归档 main。`src/collaboration` 12 文件约 2400 行，依赖面窄（runtime/state、runtime/tools、runtime/resources、storage、policy、models/controller + 6 个 prompt .md），且不依赖 presets，模块级移植可行；整分支 rebase 不可行（preset 架构分叉 + control 重构 + GUI 加入）。

按序建议：

1. **移植前先做真实效率对照（成本门，可在旧分支直接做）**：现有验证全为离线模拟模型。用真实凭据（deepseek，同任务、同模型）对照单 agent 与 2 成员小组，量化 token、时长、交付质量与返工率。无收益则只保留文档，不移植代码；有收益再投入移植。contract/报告协议新增的每轮提示开销应计入统计。
2. **移植落点改为 main 的 control 层**：第一件事是把成员工具审批路由进 GUI 交互队列（interaction-broker）。每个成员是独立会话与独立审批源，不接入就会形成绕过审批安全模型的并行写入路径；控制权租约需明确"谁代成员审批"的语义（建议：成员审批同样进胶囊"等你 N"，归属发起会话）。
3. **报告与 GUI 任务视图打通（结构同构点）**：`contract` 的 scope/deliverable/stopWhen 映射为任务 acceptance；成员报告的 evidence/checks/remaining 进入任务 evidence（kind=agent/check）待用户确认落账；`outcome=partial` 或 remaining 非空自动生成 `waiting.kind="dependency"`。红线不变：成员报告永不直接置 done（与任务视图"只有 user 证据能完成"一致）。
4. **砍掉/降级第三批候选中的隔离并行写入与共享抢单**：多写者与"审批优先、单写者、可撤销"冲突，undo/审计会失效；共享抢单需要任务依赖系统，与 focus≤3 的注意力模型冲突。若需依赖，只做 waiting.dependency 的结构化边，不建通用 DAG。
5. **contract/报告按需启用**：简单分派保持自由文本默认；contract 仅在显式要求或跨会话任务时启用，避免格式说明成为固定提示税。
6. **UI 面收缩到 GUI**：TUI `/team` 命令族保持最小维护态，新能力（成员区、报告卡、胶囊计数）只做 GUI 侧，与 main 近期投入一致。
7. **预设底座对齐 main**：成员会话复用 main 的 supervised preset/handoff 与一会话一 worker 模型；分支上的 preset JSON 导入导出基于旧架构，不要随移植带回，需要时在 main 重做。
