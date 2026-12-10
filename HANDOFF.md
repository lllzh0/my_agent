# z9t 当前开发交接

z9t（zellosagent，原 My Agent）0.2.0 的源码入口在 `packages/workflow-agent`，基于 OMP 18.10.3 和 Bun 1.3.14。主 Agent 负责任务执行，终端和本地浏览器共用产品控制层。

## 当前源码与 Git 状态

z9t 版本包含双窗口协作、本机长期记忆、精简提示词和按聊天分组切换说话风格。启动命令为 `bun run z9t`，旧命令和已有的 `~/.my-agent-omp` 可以继续使用。 [工作台记忆和风格说明](docs/workflow-agent-memory.md) · [工作区改名和旧会话](packages/workflow-agent/README.md#工作目录改名后继续使用旧会话)

2026-12-05 的核对记录中，本地产品基线为 `29f305bee4`，当时的远端 `origin/main` 为 `7c30c61c7d`，`origin/win` 为 `2b8a00c2c7`。现在的同步状态以 `git status -sb` 为准。

| 本地提交 | 内容 |
| --- | --- |
| `29f305bee4` | Code Mode Auto 在证据搜集早期提供批处理，限制回传大小，首次空查找后保留一次修正机会。 |
| `23c693d57b` | TUI 与 GUI 接入会话级只读 Code Mode、命名预设默认值和脚本调用卡片。 |
| `2a076b0c94` | 回移 OMP 的传输取消和重试、错误分类、会话恢复及 MCP 平台过滤。 |
| `12e52b5d02` | 完善 GUI 项目任务验收、跨预设打开历史会话和返回任务。 |

浏览器任务卡可填写「下一步」，可从任务卡开新会话或继续最后关联的会话。消息由用户另行发送。对话中的连续读取和搜索会折叠，文件审批直接显示目标和差异。跨预设修改或删除会话时，工作台会检查目标会话是否正被使用。 [工作台用法](packages/workflow-agent/README.md#在当前工作区启动) · [自动化验收](docs/verification/local-gui-automated-checks.md)

2026-11-14 起 Windows 实机在 `win` 分支工作（基线 `7c30c61c7d`）：Windows 夹具与预算复核见 `43145e417b`（test）与 `308c06ed2c`（docs），均为测试夹具改动，产品行为零改动。

Windows 的锁文件、工作台构建、系统 tar 和测试修正见 [交付与 Windows 基线](docs/verification/gui-delivery-baseline-2026-11-10.md)。PDF 字体路径和 grep 并发见 [PDF 与搜索验收](docs/verification/windows-pdf-search-2026-11-10.md)。

## 当前已实现

- 编程/研究工具、资源显式选择、编辑差异审批、修改来源/按轮撤销、模型管理、goal/BTW、会话新建/恢复和后台命令结果展示。
- 命名预设草稿/默认绑定、独立资源与会话目录、空闲终端交接、准备取消、保存/清理/激活及一次失败回退。
- 临时工具/技能/MCP 的单次或运行期授权、查看/撤销；退出和预设交接清空临时授权，原操作审批与目录/联网/计划限制继续生效。
- macOS arm64 Seatbelt、Windows x64 原生命令适配；Windows 使用独立 sandbox-runtime 0.0.81 alpha，Mac 保留 0.0.50，共享业务代码。
- PDF 字体目录转换为 pdfjs 接受的本地路径；grep 按排序路径进行最多 16 文件并发，保留逐次授权、稳定分页和原 15 秒上限。Win/Mac 共用实现，本批运行证据在 Windows。
- 本地 GUI：运行 `bun run z9t --gui` 后打开 [http://127.0.0.1:47821/](http://127.0.0.1:47821/)。支持流式聊天和停止、会话历史与只读预览、审批问答、按会话草稿、项目任务与人工验收、只读侧聊、模型/权限/计划/资源管理和请求轨迹。页面通过同源请求自动建立会话，服务只监听 `127.0.0.1`，控制租约、世代校验、命令去重和重连均已接线，模型密钥不交给浏览器。
- 全局命令：`bun run z9t:link` 把 `z9t` 安装到 Bun 全局 bin（默认 `~/.bun/bin`，Windows 同时生成 `z9t.cmd`），任意目录的 bash/PowerShell 可直接运行；移动仓库后重跑，`--uninstall` 移除。
- 模型配置：同一数据目录的原生登录跨命名预设共享（`z9t login [provider]`、终端内 `/login` / `/logout`）。原生模式不会回退到环境变量密钥，`/model` 可搜索并切换模型，`doctor` 离线报告本地凭据状态。显式 API-key 连接继续由 `config.json` 的 `model` / `models` 和 `apiKeyEnv` 管理。 [登录与旧配置切换](packages/workflow-agent/README.md#配置真实服务)
- 项目任务按 `queued / active / review / done` 保存，最多关注三项；完成须人工验收和非空依据。任务支持关联整个会话，也可从只读历史手动收录分散的已保存消息。任务卡按原文时间排列片段，可跳转原文、返回阅读位置或移除关联。
- Code Mode 默认关闭。TUI 用 `/code-mode off|on|auto`，GUI 在「运行时」面板切换。脚本可串联预设已允许的 `find`、`grep`、`read`。Auto 优先在首次请求或普通搜索后做一次批处理，证据正文最多 4 KiB，查空后最多修正一次。 [操作与实测记录](docs/verification/code-mode-2026-12-05.md)
- `/trace` 记录实际传输尝试和 payload/响应头/首个 SSE 阶段。已捕获连接失败与重试造成长等待的证据；未证明唯一根因，不更改默认 max 思考或连接复用设置。

## 最新验证与边界

- 2026-12-09 工作台收尾。产品测试 763 项通过、17 项跳过，macOS Edge 离线端到端 58 项通过。用临时项目走通了任务卡开会话、审批文件差异、继续原会话、送审和保存依据。另用解压后的 Bun 在干净的 macOS arm64 源码副本完成准备与离线启动。Windows 实机和真实模型待复测。 [工作台验收](docs/verification/local-gui-automated-checks.md) · [便携 Bun](docs/workflow-agent-delivery.md#没有安装-bun-时)

- 2026-12-09 z9t 改名验证，产品测试 730 项通过、17 项跳过，macOS Edge 离线端到端 55 项通过。另验证了预设的跨进程会话锁、改名后任务与草稿的继承、旧路径再次使用的隔离。Windows 实机和真实模型未在改名批次复测。

- 12-05 Code Mode 最终离线回归 136 项通过，含空查找后直接修正、先普通查找再批处理、再次查空后收回入口。空查找修复前的 Auto 版本在 macOS Edge 通过 53 项端到端检查。真实模型实测覆盖单文件查询与 Vite 批量题，空查找修复后的真实模型和 Windows 实机待复测。 [验证记录](docs/verification/code-mode-2026-12-05.md)
- 12-04 OMP 回移批次在 macOS 跑通 704 项产品、GUI 与协议检查，17 项跳过，模型与会话专项 515 项通过。GUI 服务端 25 个端到端检查点通过。 [回移详情](docs/workflow-agent-upstream-backports.md#2026-12-04-批次)

- 11-22 将 `win` 截至 `afd01ba70f` 的 GUI 功能和测试合入主线。补测并修复了切换预设后恢复到错误预设、旧启动会话跨预设继承两种情况。macOS 定向回归 176 项通过，两包检查与 GUI 构建通过，Edge 离线端到端 51 项通过。另在 Edge 里从原配置切到纯聊天，结束实际 worker 后自动恢复且保留纯聊天预设，再成功切回原配置。

- GUI worker 自动恢复与预设切换（11-14，`win` 分支）。新增监督层：worker 意外退出按指数退避有限次重拉（稳定期回满崩溃预算，启动即崩循环耗尽后才判永久死亡并关服务），服务端恢复时重置事件纪元、清待决审批并向全部浏览器推新快照——连接不断、未发草稿保留。GUI 预设切换落地：监督层拦截 `presets.select` 原地换出带新 preset 环境的 worker 子进程，快照合并全量预设列表，运行时面板由「需终端交接」提示改为真实选择器（失败提示并回退）。新增 9 项测试首跑全绿，GUI 组 109/109，完整 82 文件套件 **650 pass / 25 skip / 0 fail** 零回归，两包 check 通过。[验证记录](docs/verification/gui-worker-recovery-preset-2026-11-14.md)
- GUI DOM 与快照并发测试补齐（11-14，`win` 分支）。服务端 4 项：3 socket 并发重快照叠加事件洪峰（逐 socket 断言恰好一次快照、三条事件无缺口无重复，靠「加入快照窗口前靠广播、窗口后靠重放」的机制在已连接 socket 上触发）、快照在途时 resume 让位不重复构建、epoch 重置恰好重试一次且新纪元游标归零、命令缓存 128 淘汰最旧重执行。DOM 3 项：IME 合成期间 shell 重建与增量更新一并延后、compositionend 单次冲刷最终态、流式中快照整帧替换 transcript 且保留未发草稿、generation 切换丢弃旧会话条目。新增 7 项首跑全绿，两文件 35/35 双遍稳定，GUI 组 9 文件 99/99，check 通过；产品代码零改动。[GUI 并发测试记录](docs/verification/gui-concurrency-tests-2026-11-14.md)
- Windows 夹具与完整套件复核（11-14，`win` 分支）。`f86006df8a` 的可移植夹具在本机首次实机确认：commands 全量 20/20（含历史 undo mode 与扩展处理器预算两条失败所在的完整文件）、processes 全量 16/16 双遍稳定。期间新发现并修复一处夹具缺陷：探针实测 Bun 1.3.14 在 Windows 退出时会终止自己的直接子进程，旧夹具 bun→bun 链的叶子在 killTree 前已死亡，「detached 后代持有输出管道」场景此前在 win32 上从未真正执行 drainTimer 提示路径；win32 分支改为 PowerShell 中间层经 CreateProcess 句柄继承启动静默叶子后退出，POSIX setsid 机制不动，全部断言保留、无 skip、无产品超时放宽。完整 81 文件套件 **634 pass / 25 skip / 0 fail**（3128 断言，27 分钟），为 Windows 实机全量首次 0 fail（旧基线 602 pass / 23 fail / 1 hang）；skip 均为既有设计口径（Mac 实机类、未装系统沙箱的隔离分支、TTY 交互类），不计为通过。[夹具与预算复核](docs/verification/windows-fixture-recheck-2026-11-14.md)
- GUI 中途停止（11-12）。复核 `codex/local-gui` 的探针交接（`f09537b237`）。原探针统计整张消息卡的 1533 字，其中 1516 字与保存的思考块长度一致，差值正好是该卡的署名、状态、思考标题和空格。记录无法证明停止前已有正文。用固定响应模型在原分支验证，思考阶段停止时正文为空，正文开始后停止保留已流出内容。主线补上「回答已停止」，自动验证停止前确有正文、停止后和刷新后仍保留。定向回归 167 项、Edge 端到端 38 个检查点通过。[GUI 自动化验收](docs/verification/local-gui-automated-checks.md)
- 同日在 macOS Edge 用 `.env.local` 的凭据验证真实 `opencode-go/deepseek-v4.1-flash`。最初的探针在 95 秒内未观察到「仍在生成且已有至少 180 字正文」，当时未采集分段轨迹。换成逐行重复的输出请求后，约 5.8 秒时已显示 424 字，停止和刷新后仍保留全部正文及中文提示。随后一轮返回指定短句。两次请求均为 HTTP 200，首个流式数据分别在约 3.7 秒和 3.1 秒到达。
- 同一长提示词累计五轮分段复测。首段正文在 40.3–53.4 秒出现，五轮均一次传输成功，均在正文前收到思考内容。95 秒未再复现，暂按偶发样本记录，原请求的等待阶段仍待确认。[分段计时记录](docs/verification/long-wait-2026-10-30.md#2026-11-12-macos-gui-复测)

- GUI 任务片段（11-11）。定向回归 214 项通过，Edge 离线端到端 30 项通过、1 项跳过。Windows 实机和真实项目会话待验收。 [验收与复跑命令](docs/verification/gui-task-fragments-2026-11-11.md)

- 主线 GUI 导航移植（11-10，`7f06d5c660`）：隔离合并预检发现 46 个冲突，按现有主线前端和协议逐项接入。包括 `$` 技能菜单和授权、会话状态、任务编号与双向跳转、保存正文的搜索和定位。修复新建项目首次保存任务或草稿的目录锁错误，以及旧草稿保存回执覆盖新搜索的情况。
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

Code Mode 的下一步是用相同的 Vite 批量题复测空查找修复，检查修正后的脚本是否实际拿到证据，再比较普通模式、旧 Auto 和当前 Auto 的请求数及 token。Windows 实机验证也待补。

1. GUI 实机验收包括 Windows 和 Mac 的隔离工具审批、取消和退出清理，以及中文输入法、焦点、刷新与草稿、窄窗和长历史性能。DOM 与快照并发测试已补齐。流式回答显示纯文本，结束后渲染 Markdown。[并发测试记录](docs/verification/gui-concurrency-tests-2026-11-14.md) · [人工清单](docs/verification/local-gui-manual-checklist.md)
2. 用真实项目会话验收手动收录片段、聚合预览与返回阅读位置，再评估模型辅助分类。
3. Windows stdio MCP 隔离（上游 srt-win alpha 能力缺口，已有 HTTP MCP / 显式 full 出路）、依赖重装后的 Low 标签（单机环境问题，反应式处理）、win32-arm64 实机验收（已构建、缺硬件）继续单列。真实 Tavily/复杂研究、长期/断网/限流、大历史和真实交接故障继续单列。完成模型连通不等于任务质量或用户验收。
4. 后续独立范围：侧聊持久化列表、安装包/升级迁移、Tauri/WebView2/高 DPI 桌面封装。
5. ZCode GUI 参考与 Gen UI 分期方案见 [ZCode 参考调研](docs/verification/local-gui-zcode-reference-2026-11-14.md)。
6. 在 Windows 上用最新主线复测工作台的会话管理、记忆隔离、下载、模型授权及聊天分组风格。用真实模型验证说话风格，并对照协作与记忆带来的重复解释、返工和调用成本。 [长期记忆验证](docs/workflow-agent-memory.md#验证记录) · [早期协作设计](docs/workflow-agent-collaboration.md)

## 开发约束

除用户明确授权的真实服务验收外不读取 env.local；离线命令使用 `bun --no-env-file`。按工作区 AGENTS 使用 Git Bash。准备入口 `bun run z9t:prepare` 同步工具视图、GUI 产物及同版本官方原生组件；Windows 沙箱系统安装仍是独立步骤。Git 提交/推送、系统安装、付费服务与人工接受分别授权，不用自动测试替代用户接受。
