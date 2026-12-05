# My Agent · OMP 入口

面向编程与资料研究的产品入口，使用当前 fork 内的 OMP SDK 和终端界面。当前版本是 **0.2.0、本地源码试用版**。已提供显式资源、受控工具、研究来源、后台任务、直接文本恢复、MCP 与预设终端交接；本地浏览器 GUI 首版已实现并提交到本地主线，详见下方 GUI 说明。

本地 `main` 保持单 agent；多角色协作保留在独立分支，当前源码未发布。

2026-11-10 修复：PDF 字体目录使用跨平台本地路径格式，grep 以最多 16 文件并发减少大目录搜索等待，保留逐次授权、稳定分页和 15 秒上限。Windows 研究/搜索 31 项及真实 Host 的 620 文件搜索通过；Mac 实机与完整 Windows 套件尚未复验，见 [PDF 与搜索验收](../../docs/verification/windows-pdf-search-2026-11-10.md)。

2026-11-09/10 增量：新增 `--gui` 本地浏览器工作台与独立 `workflow-web` 前端包、GUI 协议包和宿主 worker；提供流式聊天/停止、会话历史与只读预览、审批问答、项目任务与人工验收、按会话草稿、侧聊、轨迹和运行时管理。服务只监听 `127.0.0.1`，票据换取短期会话凭证（浏览器用 sessionStorage 支持刷新），浏览器不接触模型密钥；权限档位与命令沙箱/MCP 联动。快速套件、headless 浏览器走查及真实模型审批批准/拒绝有记录，见 [GUI 验证](../../docs/verification/local-gui-2026-11-09.md)；人工试用、Windows GUI 隔离全流程与 Mac GUI 实机仍待验收。

2026-10-28 增量：编辑审批使用共享差异预览，命令结果显示状态和日志首尾；命名预设使用独立会话及 SDK 目录，资源清单在启动时冻结。启动版历史证据见 [验证记录](../../docs/verification/batches-1-3-2026-10-28.md)。

2026-10-29 增量：`/preset` 管理草稿、资源和默认；`/preset use work [--new]` 在同一终端准备并切换独立会话，`/resume` 可跨预设选择旧历史。忙碌时拒绝，准备时可取消，失败尝试恢复原会话；没有真实密钥可用 --demo。Win/Mac 共用源码，本轮交接实机与真实 Go / DeepSeek max 验收在 Windows；Mac、全量 Windows 回归和原生命令隔离仍有缺口。见 [用法](../../docs/workflow-agent-presets.md) 和 [批次 3 证据](../../docs/verification/batch3-terminal-handoff-2026-10-29.md)。

第一阶段面向有一定编程基础的 TUI 使用者，允许编辑配置、设置环境变量。已接入 OMP 原生会话选择器，可在启动后用 `/resume` 恢复当前工作区旧会话；不要求完整配置向导。最新验收范围见 [TUI 范围修订](../../docs/workflow-agent-phase1-scope.md)。

默认内置消息统计：每条模型回复结束后显示平均 TPS（输出 token / 整次请求耗时）和首个输出等待时间，普通/轻量模式及恢复会话均生效。复用 OMP 原生显示，不消耗额外模型请求；口径与缺失数据说明见 [消息统计](../../docs/workflow-agent-message-metrics.md)。

2026-10-17 P0 增量包括手动/自动/完整授权、原生 grep/glob 搜索、长资料续读，以及不再因 100/200 条记录上限停止工作。使用方式和边界见 [P0 说明](../../docs/workflow-agent-p0.md)；真实服务与六项任务验收仍独立进行。

目标模式与旁问已复用 OMP 原生实现：`/goal set 目标` 启动持续工作，`/goal pause` 暂停，恢复旧会话后需主动 `/goal resume`；`/btw 问题` 在独立面板回答，不执行工具、不写入主聊天。用法、预算和权限边界见 [目标模式与旁问](../../docs/workflow-agent-goal-btw.md)。

Code Mode 在一次脚本里串联 `find`、`grep` 和 `read`。终端用 `/code-mode on` 手动开启、`/code-mode auto` 让模型按任务选择、`/code-mode off` 关闭，浏览器在「运行时」面板切换。默认关闭，命名预设可在编辑菜单设定 `Code Mode 默认`。脚本只使用当前预设已允许的工作区只读工具，每段最多 16 次调用和 15 秒，最多 3 路并发，其余调用排队。手动模式每段最多返回 16 KiB。自动模式在任务开始和首次普通工具发现之后提供一次批处理机会，最多返回 4 KiB 的证据正文。脚本只做了空查找，或在取得证据前失败，本轮可以修正一次。批处理取得结果后，使用普通工具补查。对话里的脚本卡片和 `/trace list` 会显示子调用摘要。

## 在当前工作区启动

本地浏览器 GUI（首版）：首次或更新源码后先运行 `bun run agent:prepare`，冻结安装依赖并生成工作台，再运行 `bun run agent --gui`，按终端打印的地址在浏览器打开（地址携带一次性票据，兑换后从 URL 移除；会话凭证按浏览器标签页保存，支持刷新）。`--gui` 与 `--demo`、`--home`、`--cwd`、`--preset`、`--resume`、`--permissions`、`--light` 组合使用；离线体验用 `bun run agent --gui --demo`。服务只监听 `127.0.0.1`，检查 Host/Origin，拒绝跨站请求和未认证 WebSocket；浏览器不保存模型密钥。预设切换仍通过终端/重新启动完成。会话、项目任务（`projects/<projectId>/project.json`）、界面状态与草稿（`ui.json`）、侧聊记录（`sidechats.json`）保存在 `--home` 下。停止用 Ctrl+C 结束终端进程。当前证据和边界见 [GUI 验证](../../docs/verification/local-gui-2026-11-09.md) 与 [交付基线](../../docs/verification/gui-delivery-baseline-2026-11-10.md)，E2E 可运行 `bun run gui:e2e`。

在浏览器聊天区打开「历史消息」，在已保存的用户或助手消息上点「添加到任务」，选择现有任务并点「保存片段」。任务卡按原文时间排列片段，点击片段可在只读预览中定位，点击「返回任务」恢复任务卡的滚动位置和焦点。「移除」仅删除关联。原文离开当前分支或已删除时，任务卡仍可查看摘要。 [任务片段验收](../../docs/verification/gui-task-fragments-2026-11-11.md)

新增原生 Windows 准备与 PowerShell 命令适配，Windows 隔离为上游 alpha 后端，需要人主动进行一次系统账户/WFP 安装；不会因未安装而降级执行。2026-10-30 已修复本机 helper 继承 Low 标签导致的 `.acl-init.lock` 拒绝访问及 PowerShell 工作目录回退，原产品路径真实隔离专项通过，见 [最新验收](../../docs/verification/windows-isolation-2026-10-30.md)；完整 Windows 产品回归仍待补齐。本地 stdio MCP 的隔离 stdin 尚不可用，普通权限启动前拒绝；HTTP MCP 和显式 full 路径保留。先阅读 [Windows 使用说明与验证边界](../../docs/workflow-agent-windows.md)。此前真实 OpenCode Go / DeepSeek V4.1 Flash `max` 最小调用链见历史记录，下述 macOS 环境也是此前验收基线。

此前完整验收环境：Bun 1.3.14、macOS arm64、OMP 18.10.3。完成对应平台的源码准备后运行：

```sh
cd my_agent
bun run agent --demo
```

默认使用“墨线”界面：宽窗口显示工作区侧栏，少于 100 列或 16 行时自动收起，输入固定在底部。`Ctrl+P` 打开可搜索操作面板，`F2` 切换或新建当前工作区会话，`F3` 管理资源与导入技能，`Ctrl+O` 展开/折叠执行记录。菜单用方向键选择、Enter 确认、Esc 返回；`/` 只列命令，`$` 只列已启用技能。会话草稿及附件在当前进程内随会话保留，退出后不保存未发送草稿。

操作面板可以查看实际文件差异、研究来源和模型轨迹。差异与来源面板为只读，支持方向键、PgUp/PgDn、Home/End 滚动；轨迹仍需主动开启。侧栏可从操作面板收起。浏览器 Demo 中的鼠标按钮和独立分栏滚动没有照搬，真实终端使用键盘菜单和临时全屏查看面板。

需要回到原界面时运行 `bun run agent --ui classic`；离线验证可加 `--demo`。墨线布局面向普通 ANSI 终端，Tern 原生界面继续使用原生布局；Windows 已通过工具驱动的 ConPTY 离线交互，Tern 尚未实测。

新 clone 的源码先运行 `bun run agent:prepare`。它从官方 npm registry 按锁文件安装产品、GUI workspace 和工具视图生成器的依赖，生成视图并构建 GUI，再下载、校验同版本官方原生组件，不执行依赖安装脚本；保留锁定依赖集合，网络并发限制为 8。Windows 固定使用系统 tar，避免 Git Bash 的 GNU tar 误解析盘符。需要访问 npm registry；macOS arm64 是原有验收平台，最新 GUI 准备的实机证据在 Windows，Mac 尚待补验。这是使用预编译组件的源码启动流程，没有编译 Rust。此包依赖同仓库 workspace，不能直接当作独立 npm 包安装。

启动后等到“输入已就绪”再输入命令或粘贴问题。初始化期间的按键会被忽略，已积压的粘贴与按键片段会清理；若持续输入超过 2 秒未停止，启动会退出并提示重试。

`--demo` 只返回固定的本地模拟回答，可检查界面、菜单、会话保存与恢复，不代表真实模型能力。输入 `/agent` 打开主菜单，`/quit` 退出。退出后显示的完整恢复命令可以直接运行。

指定工作目录、使用轻量模式或取得一次回答：

```sh
bun run agent --demo --cwd /你的项目目录
bun run agent --demo --light
bun run agent --demo --print --prompt '你好'
```

`--cwd` 控制模型工具和终端状态栏的工作目录；优先级为显式 `--cwd`、`MY_AGENT_CWD`、启动目录。`--light` 不加载选定的工作流指令、技能或工具，适合纯问答。`--print` 没有交互批准者，默认拒绝需人工批准的动作；显式选择 `--permissions auto` 或 `--permissions full` 时按该模式执行。

## 配置真实服务

```sh
bun run agent setup --defaults
bun run agent doctor
```

默认配置在 `~/.my-agent-omp/config.json`。使用 `--home /绝对路径` 或 `MY_AGENT_HOME` 可指定另一个独立目录；会话、资源清单、来源、任务和恢复记录保存在同一目录内。不会自动导入旧 Pi 配置或会话。`setup --defaults` 保存当前有效配置，首次运行时使用默认值，不覆盖已有配置为出厂值。

在自己的终端设置环境变量，密钥不要发送到聊天中：

```sh
export OPENCODE_API_KEY='你的 OpenCode Go 密钥'
export TAVILY_API_KEY='你的 Tavily 密钥'
bun run agent doctor
bun run agent --cwd /你的项目目录
```

默认模型配置为 `provider: opencode-go`、`id: deepseek-v4.1-flash`；搜索为 Tavily。配置只保存密钥的环境变量名。`doctor` 仅检查配置、运行时与依赖，不发送模型或搜索请求，也不证明真实连通性。已有 OpenCode Go / DeepSeek V4.1 Flash max 的最小链路和辅助式代码任务证据；地区、长期额度、Tavily 真实账号及更广任务质量仍待验证，见 [当前交付](../../docs/workflow-agent-delivery.md)。

OpenCode Go 要求的 `x-opencode-session` 已由 OMP 自动附加：同一会话的工具调用和恢复沿用同一个 ID，新会话使用新 ID，轻量模式也会携带。当前客户端 `User-Agent` 为 `omp/18.10.3`。无需在配置中手填固定请求头；官方要求和实际请求验证见 [OpenCode Go 请求头核对](../../docs/workflow-agent-opencode-go.md)。

若模型长时间停在“思考中”，可以按 Esc 取消，再正常退出。错误或取消会将最近一次异常的响应摘要保存到 `<配置目录>/state/<会话 ID>/model-stream.json`，对照收到的完整 SSE 事件（服务逐段推送的响应）、结束标记和 agent 解析出的字符数。摘要不含密钥、请求头或正文；缓冲区淘汰、截断和未形成完整事件的数据会限制判断，不能仅凭“没收到数据”断定服务端或网络故障。查看 [读取后停顿调查](../../docs/workflow-agent-read-stall.md)。

不使用 Tavily 时可以不设置 `TAVILY_API_KEY`，改用下文的 Exa MCP。内置 `web_search` 仍调用 Tavily，不会自动换后端。

模型候选、读取范围和命令联网域名通过配置文件编辑，重启生效；已配置的模型可用 `/model` 在本会话切换。旧 `model.authPath` 凭据文件、模型 OAuth 登录和第三方代码扩展尚未接入；遇到这类启用配置会明确拒绝启动。MCP 可通过菜单配置，单个服务配置无效只影响该服务；轻量模式不连接任何 MCP。

## 显式选择资源

使用 `/resources` 或 `/agent` → “修改资源选择” 热切换工具、技能、指令文件及附加提示词，也可添加文件或技能目录。命令和限制见 [通用资源开关](../../docs/workflow-agent-resource-switches.md)。

预设中临时缺少工具时，使用 `/tools` 管理运行期授权，或让模型通过 `request_tool` 提交具体调用，由你选择“仅此次调用”或“本次Agent运行有效”。临时授权保存在内存，重启或切换预设后清空；目录、联网、计划模式和具体操作审批仍生效。参见 [临时工具用法](../../docs/workflow-agent-presets.md#临时使用预设未启用的工具)。

已登记但未启用的技能可通过 `$brainstorming 任务说明` 申请单次加载，或用 `/skills` 管理运行期授权。已配置 MCP 可通过 `/mcp temporary` 按具体工具临时授权，原连接和业务操作审批继续生效。模型入口为 `request_skill`、`request_mcp`；不自动安装技能或增加服务。参见 [临时技能与 MCP 用法](../../docs/workflow-agent-presets.md#临时使用-skill-和-mcp)。

从其他 agent 复用技能：打开 `/resources` → “导入外部技能”，选择常见来源或自定义目录，逐项勾选、预览，再选复制或软链接。默认不勾选；同目录或同名冲突会跳过。导入到 `<配置目录>/skills` 后立即启用，也可随时从资源菜单关闭。完整用法见 [外部技能与模型请求轨迹](../../docs/workflow-agent-zcode-reuse.md)。

配置的 `resources` 部分例如：

```json
{
  "instructions": ["/绝对路径/coding/AGENTS.md"],
  "skills": ["/绝对路径/coding/skills"],
  "extensions": [],
  "appendSystem": []
}
```

菜单/命令切换空闲时立即应用并保存，下一次模型请求生效；`/resources reload` 重新读取已选择的文件，已有聊天内容保留。直接编辑 config.json 仍需重启。技能可以选择单个 `SKILL.md`、含该文件的技能目录，或包含多个技能的目录；重名技能会报错。可在交互输入框使用 `$技能名称 [需求]` 显式调用，例如 `$brainstorming 帮我设计一个小功能`。输入 `/` 只显示产品命令，输入 `$` 显示当前启用的技能；Tab 补全后可继续填写需求。旧 `/skill:名称` 会提示改用 `$名称`。技能名称与原生命令相同也不会放行原生命令。

未选择的祖先、项目或全局 AGENTS/SYSTEM/技能/代码扩展不自动进入模型请求。技能通常只先提供名称、说明和路径，正文在需要时读取。资源清单中的 `bodyLoaded` 记录自最近一次资源加载后，产品 `read` 工具是否读取过技能文件，并非所有原生技能调用路径的完整 token 审计。

“不自动加载”不等于“禁止模型主动读取”：允许范围内的普通文件仍可通过读取工具打开。显式选择的指令/技能文件应由用户维护；文件发生变化后，恢复检查会要求使用匹配版本或新开会话。

## 常用操作

| 入口 | 行为 |
|---|---|
| `/help` | 查看与输入补全一致的产品命令表；斜杠只显示产品命令，技能使用 `$名称` |
| `/agent` | 查看实际资源、工具、权限、研究来源、后台任务、文件差异与恢复、任务进度；配置和连接 MCP |
| `/resources [list\|on <ID>\|off <ID>\|reload]` | 查看、热切换工具/技能/指令/附加提示词，保存选择；无参数打开菜单 |
| `/context`、`/tools` | 查看估算的上下文占用及实际资源、工具清单 |
| `/skills [list\|allow 名称\|revoke 名称\|clear]` | 查看、启用或撤销已登记技能的临时授权；单次使用输入 `$名称` |
| `/mcp temporary` | 发现已配置服务的工具，并按具体工具临时授权或撤销 |
| `/model [连接key] [强度]` | 查看显式连接或切换本会话模型，成功后清除临时授权；不修改配置 |
| `/new` | 保存旧会话并开始空白聊天，任务、来源、撤销记录独立；旧会话可通过 `/resume` 恢复 |
| `/diff [本地基准]` | 查看暂存、未暂存及未跟踪文本差异，显示未覆盖部分，不请求模型 |
| `/review [本地基准]` | 使用当前模型做有请求上限的只读审查，可取消，统计计入 `/usage` |
| `/effort [强度]` | 查看当前模型支持的思考强度；仅修改本会话，不保存全局默认值 |
| `/retry`、`/redo` | 同一个重试入口，续接上一轮失败或中断的回答；成功的回答不会重跑 |
| `/undo` | 撤销最近一轮尚未恢复的直接文件修改；先预览，再批准，聊天记录保留 |
| `/fresh` | 重建模型连接状态，保留本地聊天和产品会话；不自动请求模型 |
| `/usage` | 查看当前会话累计 token 与估算费用；不查询账户额度或消耗重置机会 |
| `/trace [on\|off\|list\|show <ID>\|compare <ID-A> <ID-B>]` | 手动开启本地请求正文记录，查看或比较已记录请求；默认关闭，对比不调用模型 |
| `/jobs`、`/jobs output <id> [cursor]`、`/jobs stop <id>` | 查看产品后台任务、按游标读取日志或停止托管进程 |
| `/todo`、`/mcp` | 查看产品任务进度，或打开已有受控 MCP 菜单 |
| `/goal [set\|show\|budget\|pause\|resume\|drop]` | 管理持续目标，复用 OMP 自动续跑、预算及暂停恢复；仅正常交互模式可用 |
| `/btw [问题]` | 独立旁问，不执行工具；无参数查看本会话的旁问历史 |
| `/permissions [manual\|auto\|full]` | 切换手动、自动或完整授权；无参数时打开选择菜单 |
| `/plan`、`/agent-plan` | 在只读计划与执行模式间切换；切换时清除会话授权 |
| `/compact [soft] [关注内容]` | 使用 OMP 摘要压缩；真实模式可能产生模型请求。当前不开放 `remote` 和 `snapcompact` |
| `$名称 [需求]` | 调用本次选择的技能；输入 `$` 显示技能补全 |
| `/session [info]`、`/hotkeys` | 查看会话信息、快捷键；不开放会话删除或 OAuth 账户绑定 |
| `/resume [会话ID]` | 列出当前工作区旧会话并选择恢复；也可输入完整 ID 或唯一前缀 |
| `/quit`、`/q` | 关闭 MCP、清理本会话托管命令并退出，显示产品恢复命令 |
| `--resume 会话文件` | 恢复同一配置目录、同一工作区且资源签名一致的产品会话 |

新会话默认进入执行模式，授权方式默认 manual，也可在配置中选择 auto；full 仅由人通过当前启动参数或菜单/命令选择，不会写入配置或随恢复继承。`/resume` 成功后，授权按当前配置的 manual/auto 重新开始，清除会话临时许可；计划/执行模式和当前模型连接配置保持不变。退出后用 `--resume` 重启时，计划模式需重新开启。不要使用原生 `omp --resume` 恢复产品会话。模型、资源或权限配置变化后建议新开会话；`/new` 保留当前模型与计划/执行模式，授权按配置重置。

`/resume` 复用 OMP 已有选择器和历史切换，同时切换产品任务、研究来源、文件修改及撤销记录，不自动恢复旧文件内容或启动模型。上下键选择、Enter 恢复、Esc 取消；也可输入文字搜索。列表仅来自当前配置目录和当前工作区，资源内容必须匹配；有运行中的回答、排队消息或后台任务时先停止。取消或切换前检查失败会保留当前会话。实现和验证见 [会话恢复](../../docs/workflow-agent-resume.md)。

`/redo` 只表示重试，不能恢复被 `/undo` 撤掉的内容。一次 `/undo` 按一次 agent 运行产生的修改分组（重试算新的运行）；重复执行会继续恢复更早的未撤销轮次，无文件修改的回答会跳过。只覆盖已经进入文件记录的 `write`、`edit`、`write_report` 文本修改；恢复起点包括该轮开始前已有的人工编辑。shell、Git、MCP 和外部服务操作不会回滚，重试前应核实结果未知的外部操作。

文件被继续编辑时拒绝覆盖；预检发现冲突时不写入任何目标。会话忙碌、有排队消息、后台命令正在启动或运行，以及计划模式下均拒绝恢复。多个文件恢复并非磁盘事务：若执行过程中出错，可能只完成一部分，会报告已恢复文件并保留备份。后续模型请求会收到实际恢复文件的通知，命令本身不会自动请求模型。详细验证和上游方案比较见 [基本命令与撤销](../../docs/workflow-agent-basic-commands.md)。

撤销后再重试会保留已完成或失败的工具结果及撤销通知，由模型根据恢复后的文件状态继续处理；不会直接重放旧文件操作。立即取消重试也保留撤销通知。没有撤销通知的普通重试继续沿用 OMP 的原生续接。

同一会话被另一个进程占用时拒绝恢复；先退出原进程，再执行 `/resume` 或 `--resume`。产品会话不沿用原生自动换 ID 的冲突恢复方式，以免历史与修改、任务、来源记录分离。

未适配的原生命令和快捷键已关闭，包括原生模型切换、其他会话新建/分支/跳转入口、外部编辑器、原生子 agent 管理入口、MCP 重载、`!` 命令与 Python 直达入口。会话恢复通过产品 `/resume` 协调；可以让模型使用产品提供的 `bash` 工具执行获批命令。

## 编程与研究能力

当前模型工具：`read`、`write`、`edit`、`grep`、`find`、`ls`、`bash`、`job_output`、`job_stop`、`web_search`、`web_fetch`、`read_document`、`read_source`、`search_source`、`write_report`、`task_list`、`task_update`、`ask_user`、`mcp_list`、`mcp_call`、`import_mcp_source`。

目标模式额外启用 OMP 原生 `goal` 工具，模型仅可查看或完成当前目标；目标和预算由用户管理。旁问不执行这些工具。

文件读取和编辑复用 OMP 原生能力，外层检查真实路径与授权。只接受普通路径；行范围使用 `offset`、`limit`，不接受原生 URI、路径内选择器或通配符。`grep`、`find` 复用 OMP 原生 grep/glob 引擎，支持正则、字面匹配、路径筛选、忽略规则和分页，返回截断及跳过信息。`ls` 列出允许访问的直接子项，并提供续查位置。

研究工具区分“搜索发现”和“已取到正文”。只有取得正文的来源才能作为报告的事实引用；推断需明确标记。这是来源记录检查，不会自动证明结论准确或与原文一致。支持网页、Markdown、TXT、JSON、CSV 和文本 PDF；PDF 保留页码，扫描 PDF 暂不支持 OCR。首次最多返回 12,000 字符，可用 `read_source` 继续读取、用 `search_source` 检索正文，查看 `range` 和 `coverage` 区分本次片段与抓取/提取上限。资料限 5 MB，全文提取及 PDF 页数仍有明确上限；网页工具保留公共地址限制。

## 连接 MCP 外部工具

MCP 是接入其他程序所提供工具的协议。打开 `/agent` → “MCP 外部工具”，可以添加远程 HTTP 服务或本地 stdio 服务（通过程序输入输出通信），查看状态、连接、查看工具及断开。添加、启用或停用配置后重启生效；保存和启动都不会自动连接。

manual 模式首次连接需要批准，实际工具调用按完整参数另行批准；会话许可只复用完全相同的请求。auto 对连接与调用独立审核，高风险、未知或审核失败时询问人；full 跳过逐项批准，本地 MCP 不使用命令沙箱。切换授权方式会断开已有连接。计划模式禁止连接和调用，轻量模式没有 MCP 工具。连接失败、超时或取消后不会自动重放业务操作，需先核实外部结果再决定是否重试。

表单只填写密钥的环境变量名，密钥在启动终端设置。本地程序必须已经安装，工作目录固定为当前项目，并使用产品沙箱和受控环境变量。Windows 普通权限目前拒绝本地 stdio MCP；可选择 HTTP MCP，或由用户显式启用 full 直接运行，后者没有命令隔离。远程只支持 Streamable HTTP，外部地址必须是 HTTPS；本机可用 HTTP。OAuth、旧 SSE 和自动安装尚未接入。

配置例子、常见失败原因、权限边界和本轮验证见 [MCP 使用与实现记录](../../docs/workflow-agent-mcp.md)。

免搜索密钥试用可以将下列内容合并到配置的 `mcpServers`，并保持 `permissions.allowNetwork: true`：

```json
{
  "exa": { "type": "http", "url": "https://mcp.exa.ai/mcp", "enabled": true }
}
```

重启后按需批准连接，用 `mcp_list` 查看当时的工具参数，再用 `mcp_call` 搜索。本轮实际通过 `web_search_exa` 搜到 Bun 官方文档，随后用产品 `web_fetch` 读入来源 S1 并保存报告样本。搜索结果不会自动变成已读证据；免密钥服务仍可能限流。用户配置未被自动修改，完整记录见 [本地交付与验证](../../docs/workflow-agent-delivery.md)。

## 权限、后台和恢复边界

- manual 中允许范围内的读取、已启用的资料联网不逐项提问；写入和命令按请求批准。auto 自动通过普通直接文本修改，对命令和外部操作独立审核；未知或审核失败时转人工。full 取消逐项批准和命令沙箱、放开目录和网络限制。计划模式独立禁止项目写入和命令，但仍可更新产品内部任务记录。
- 非 full 模式中，`permissions.allowNetwork` 控制工具联网；命令及本地 MCP 还需配置 `sandbox.allowedDomains`。默认域名列表为空，本地执行不能联网。命令仅额外读取 `execution.envNames` 选定的变量名，MCP 使用显式变量引用；full 中命令与本地 MCP 会继承宿主环境。
- manual/auto 的命令使用 macOS 沙箱；初始化或格式检查失败时拒绝执行。限制常见凭据、产品状态目录、未选择范围的写入和网络。`readRoots` 可接入工具链读取目录，`writeRoots` 可选择额外输出目录；`gitWrite: true` 为单条 Git 命令申请元数据写权限，仍保护 hooks/config。沙箱运行时固定为 0.0.50，升级必须复测最终规则顺序；full 是用户主动选择的独立例外。
- 同时最多 4 个命令，包含等待批准或准备中的请求。日志保留上限为 256,000 字符，支持游标读取。取消和正常退出终止进程组；已经发生的文件或服务副作用不会自动撤销。崩溃后将旧运行记录标为中断，不按历史 PID 杀进程，也不自动重跑命令。
- 命令主进程结束时会清理同组剩余子进程。需要长期运行时，让模型使用 `bash` 的 `background: true` 托管前台命令，不用 `命令 &` 留下独立后台进程。
- 主进程退出后若输出管道仍被脱离进程组的后代占用，最多再等 1 秒便结束管道等待；这不保证终止主动脱离原进程组的程序。
- 直接写入、替换编辑、报告保存支持至多 1,000,000 字节的普通 UTF-8 文本，超限会在落盘前拒绝；非 full 模式限工作区及选定的 `permissions.writeRoots`。full 放开路径范围，但仍保留文本及撤销记录约束。
- 修改和来源记录使用 SQLite 按需读取及内容去重，旧 JSON 导入后保留原件。最近列表有界，但累计超过 100 次修改或 200 项来源不会再硬停；`/undo` 仍覆盖最新运行的全部已记录文件。`/session` 可查看存储统计，当前不自动删除旧证据。
- `/undo` 按轮恢复，菜单支持逐次查看差异和恢复；两者共用批准、计划模式和忙碌检查。目标又有变化时拒绝覆盖。shell、MCP 修改、链接文件、二进制、大文件和外部编辑器不属于通用撤销范围。操作时应暂停其他程序对目标文件的并发写入。

若配置损坏且存在最近有效备份，可运行 `bun run agent restore-config`，同样传入原来的 `--home`。损坏原件会单独保留。

## 本地诊断

排查模型长等待时，可先手动 `/trace on`，再用 `/trace list` 看当前阶段和实际传输次数，或 `/trace show ID` 查看 `timings` / `transportAttempts`。计时区分正文就绪、实际 HTTP 尝试、响应头与首个 SSE 事件；没有观察到的时间点保持缺失。最终 HTTP 200 不代表前面没有连接失败或重试，首个 SSE 事件也不等于首字输出。轨迹仍默认关闭，不新增请求头或原始响应流记录；具体对照与边界见[长等待验收](../../docs/verification/long-wait-2026-10-30.md)。

```sh
bun run agent diagnose
bun run agent diagnose --output /你选择的新路径/diagnostic.json
```

`diagnose` 默认在终端预览，只有指定 `--output` 才保存文件，已存在的文件不会覆盖。可以继续使用 `--home`、`--cwd` 选择配置及项目。即使配置损坏，诊断也会输出受控的配置错误提示，不改坏文件。

报告包含版本、运行环境、已识别的模型名称、凭据是否存在、所选资源数量、MCP 配置数量、沙箱依赖状态和近期错误类别，不包含任意自定义模型字段、密钥、配置路径、提示词或文件与会话正文。资源只检查存在性，不代表内容有效；不连接模型、搜索或 MCP，也不证明服务可达。需要分享时使用 `diagnose`；`doctor` 是供自己查看的环境信息，仍含本地路径。

会话在本地保留最近 200 条错误元数据；报告从更新时间最近的 20 个错误文件中选最近 200 条。分类覆盖鉴权、权限、限流、网络、超时、取消、解析、配置和未知错误。诊断写盘失败不改变原操作结果；超时或断网也不代表外部写入一定没有发生，继续前先核实实际状态。

若看起来卡在文件读取，先核对会话里的 `read` 是否已有成功结果：工具完成后还需等待模型继续回答。当前 DeepSeek 接入在没有环境变量覆盖时，连续无进展的默认流等待为 300 秒。可在启动终端设置 `PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS=90000`（首个有效响应）和 `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS=60000`（后续连续无进展），再重启或执行原恢复命令；这不是整项任务的总时限，自动重试也会延长整轮等待。具体停流调查见 [probe 调查记录](../../docs/workflow-agent-read-stall.md)。

## 复跑与当前限制

从 fork 根目录执行：

```sh
bun run --cwd packages/workflow-agent check
bun test packages/workflow-agent/test
MY_AGENT_SANDBOX_TEST=1 bun test packages/workflow-agent/test
```

真实系统隔离专项默认跳过，数量随平台和测试版本变化；最后一条启用 macOS 专项。Windows 使用 `MY_AGENT_WINDOWS_SANDBOX_TEST=1` 单独启用 `test/windows-sandbox.test.ts`，不要把另一平台的跳过项算作已执行。在 Codex 等外层沙箱中嵌套 `sandbox-exec` 可能被系统拒绝，不能因此关闭产品隔离。全部测试使用临时文件和本地模拟服务，不需要真实密钥。

此前 macOS 干净源码副本已用独立 HOME 和空 Bun 缓存跑通 `agent:prepare`、setup、doctor、diagnose、离线问答及命令恢复；删除源码副本后，独立用户目录中的配置和会话仍保留。本轮 Windows 准备及失败边界见 [批次 1 验证](../../docs/verification/batch1-cross-platform-2026-10-29.md)。这些证据不代表独立安装包、升级迁移或真实模型任务验收。

入口迁移证据见 [迁移记录](../../docs/workflow-agent-migration.md)，后续 MCP 证据见 [MCP 记录](../../docs/workflow-agent-mcp.md)，最新结果见 [本地交付与验证](../../docs/workflow-agent-delivery.md)。Win/Mac 原有运行与隔离、共享 UI、预设管理和有限真实模型链路已有分项证据。新增编辑界面的 Mac 实机复验、运行中切换、Windows 隔离修复/stdio MCP、Tavily/复杂业务、其他架构、独立分发、GUI 与用户接受仍分别保留；逐项状态见交付说明。


## 模型、新会话、差异审查和 MCP 证据

本轮新增功能的配置、限制和离线验收方法见 [第一阶段日常功能](../../docs/workflow-agent-daily-use.md)。`/model` 只列出配置明确给出的连接，不读取原生登录或自动发现模型；相同 provider/id 的不同地址或密钥使用不同 `key`。未知模型必须显式声明 API、地址、上下文/输出限制和输入能力；其费用显示为未知，不能把估算为零理解为免费。

`/diff` 和 `/review` 会列出凭据、链接、二进制、大文件、超出范围或上限的内容；有遗漏时不能当作完整项目审查。自动收集差异即使在 full 下也只检查工作区内安全路径。Git 过滤器不执行，重命名按删除和新增展示。`/review` 仅提供读取和搜索工具，没有命令、写入、MCP 或联网工具。
