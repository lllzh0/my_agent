# OMP 上游稳定性修复移植

## 2026-12-04 批次

对照 OMP 上游快照 [`3e1db36223`](https://github.com/can1357/oh-my-pi/commit/3e1db3622399bfb194bed1d1b3ba60899aab0890)，基于本地 `12e52b5d02` 适配，继续使用 OMP 18.10.3 和现有锁定依赖。

- 补上中转网络故障重试，修正中文推理循环识别，并在发出请求前检查取消信号。进入传输层时已取消的请求跳过 HTTP 尝试计数。 [`b49a75d27d`](https://github.com/can1357/oh-my-pi/commit/b49a75d27d) · [`ab906cf3d6`](https://github.com/can1357/oh-my-pi/commit/ab906cf3d6) · [`7b5eebe584`](https://github.com/can1357/oh-my-pi/commit/7b5eebe584)
- 按错误码识别上下文超限。外层的 429 或 402 优先走原有恢复路径。状态为 413 时，错误码可区分上下文超限和仅凭状态推断的负载过大。 [`37730522cc`](https://github.com/can1357/oh-my-pi/commit/37730522cc) · [`a88a76b9b7`](https://github.com/can1357/oh-my-pi/commit/a88a76b9b7) · [`a37f01da62`](https://github.com/can1357/oh-my-pi/commit/a37f01da62)
- 从下一轮上下文一并移除失败回复和对应的未执行工具占位结果。配对按工具调用 ID 检查，实际执行过的结果继续保留。 [`d607b85077`](https://github.com/can1357/oh-my-pi/commit/d607b85077)
- 将 `platforms` 接入产品配置、诊断和临时授权。平台不匹配的服务在断开操作后仍会保持停用。 [`2847f53b50`](https://github.com/can1357/oh-my-pi/commit/2847f53b50) · [外部工具配置](workflow-agent-mcp.md#配置示例)

macOS 验证中，产品、GUI 前端和协议套件共 704 项通过、17 项跳过、0 项失败。模型与会话专项 515 项通过，GUI 服务端端到端 25 个检查点通过。修改文件的 lint、格式检查、三个改动包的类型检查及 GUI 构建均通过。端到端使用本机模拟模型。Windows 实机、真实供应商和浏览器交互走查留待复测。

## 2026-11-22 批次

- [`49543a3a3a`](https://github.com/can1357/oh-my-pi/pull/19711) 让没有 HTTP 状态的 `stream interrupted` 进入已有的暂时性错误重试流程。明确的 HTTP 400 同类错误仍直接返回。
- [`dafe7eebfc`](https://github.com/can1357/oh-my-pi/commit/dafe7eebfc2af04661f5edf4c86f19e61429c9df) 让 `/retry` 续接已从历史移除失败响应的原请求。按本地提交门禁和文件撤销记录适配。新建、重置、切换会话或跳转到其他历史节点时，会清除上一段对话保留的失败状态。

macOS 离线定向回归 236 项通过，覆盖流错误分类、手动重试、会话切换、重试上限、产品命令与撤销。AI 和 coding-agent 类型检查通过，Edge 端到端 51 项通过。使用本地模拟模型，Windows 实机及真实供应商留待后续复验。

## 2026-11-08 批次：审查前沿后的七项

上游快照已固定为 tag `upstream-snapshot-20261108`（`5e20c1cfb3`），并新增 `upstream` remote；审查前沿为 2026-11-02（`d76367ee`，输入恢复）。本批在其后按产品稳定性区域过滤 845 个 commit、深审 25 个候选后回移七项，保持 OMP 18.10.3、Bun 1.3.14 与现有依赖，未整体升级。开发分支 `codex/upstream-stability-20261108`。

- 持久化抛错 getter：`2900bf5a6c 3403177cb9` → 回移组 1。工具 result details 挂抛错访问器（firecrawl-js SearchData）不再锁死 session 磁盘写入；重试退化为纯 JSON 行走，失败保留首个错误。
- 自动标题三合一：`d532c8c6f8 20e595f4ce 84cc11402c` → 回移组 2。无可标题文本的请求（brief 附件、纯代码、问候语）经确定性预过滤拒绝后武装延迟重标题；运行中标题请求保留重试；就绪延迟可越过运行请求存活。
- 孤儿子进程超时：`f18113471c` → 回移组 3。根进程已退出时 attachTimeout 不再跳过 deadline，孤儿握住管道的读取仍会截止；随附上游 ptree-timeout 套件的 Linux 门禁用例。
- 429/402 token-cap 否决：`f5c15583f8` → 回移组 4。限流状态否决 overflow 文本匹配（classifyText 与 isContextOverflow 文本臂），一次限流不再跳过重试/走链并触发无效压缩。上游 AgentSession 级回归依赖本地不存在的 `retry.rateLimitWalksChain`，未引入；否决契约由 overflow-utils 用例覆盖。
- MCP CA bundle：`51d9123be5` → 回移组 5。MCP HTTP/SSE fetch 应用共享按请求 CA bundle；适配本地 `sameOriginOnly` 守卫。
- MCP prompt 位置参数：`896c9f7fea` → 回移组 6。`/server:prompt value` 的位置 token 按声明顺序填充参数，跳过 key=value 已占用名，null 原型累积。
- print-mode 信号退出：`5461dee652` → 回移组 7。dispose 在有界 drain 后再摘除事件转发（工具在 drain 内收尾仍可达订阅者），信号清理在 dispose 后汇合串行 stdout 尾部；本地缺 `#ircWakeHoldListeners.clear()` 行，按本地形态搬移，未引入 cost-gate/hindsight notice 来源。

深审判 C 未回移：transitions 集群、skills rediscovery host、idle-recap journal、continue 快捷键、eval 快照持久化（前置链缺失）；MCP 按 session 作用域（30 文件 764 行落在本地修改重灾区，单 agent 收益小）；edit cost-gate（本地无该子系统）；Responses API replay 三连（产品走 chat completions 通道不经过）。红绿证据与验证边界见 [本批验收](verification/upstream-stability-2026-11-08.md)。

## 2026-10-28—29 追加：用户批准的 1/2/3

固定上游快照 `413d278a87a69b453efabf8d1fedb9940385e8c6`，保持 OMP 18.10.3、Bun 1.3.14 与现有依赖，未整体升级。当前工作区为 `main`；本批代码和验收记录已保存为提交，当前同步状态以 Git 为准。下方 2026-10-21 的分支、保存点和测试数量均为历史记录。

- 文件约定与取消：`0ffd42c7146a f77456fe1d75 28cc26edb5b4 f4ab1de8ca2c f4a34dea8182 9f93dddf2f87` → `70d95e7c5d`。适配产品审批、桥接和撤销；实际测试另发现 Bun SQLite 字符串绑定丢 BOM，最小补齐快照字节绑定，保留旧 schema/查询。
- 短摘要失败隔离：`649b095b9514` → `8b47294e21`。完整摘要保留，普通可选失败省略展示摘要；取消仍中止。
- 队列恢复：`27ff9369b700 0e884e58320b 470fcb26c281 318144430141` → `96af7dbb60`，审查补正 `d9e187fa60`。只回收本次具体消息，保留其它来源、较新压缩输入和掉落技能，避免已接收首条重发；没有采用中间时间标记方案或捎带后台唤醒重构。

最终产品 **359 pass / 16 skip / 0 fail**，真实 Mac 沙箱与终端专项 **10 pass / 0 fail**；文件专项 75 pass / 1 skip、摘要 189 pass、队列去重 242 项通过，三包 check 与独立整批审查通过。这些分组存在重叠，不累加为总测试数。唯一非阻断加固项为格式化器移除 BOM/CRLF 后提示不误报的回归；该轮未做 Windows 实机、真实服务与新增队列时序的人工终端验收；后续 Windows 复验见 [批次 1](verification/batch1-cross-platform-2026-10-29.md)。完整命令、红绿证据及限制见 [本批验收](verification/upstream-stability-2026-10-28.md) 和 [计划](superpowers/plans/2026-10-28-upstream-stability-123.md)。

## 2026-10-21 历史批次

更新：2026-10-21。基于用户已批准的筛选结论，使用固定上游快照 `57b56631ee009098a78d9badf91afc3a48eef32e`，不整体升级 18.10.3 底座，也不改变 package 版本或依赖。

先保存点：main `5ae2bb2f29`、协作 `aa37e2fe13`。同步开发分支为 `codex/upstream-stability-20261021`，复用 `.worktrees/main-sync`。

## 第一批：模型通信和写盘

- DeepSeek 解析：`bc6d1c686b46 b5069878b4f9 3291a5ef3275 88ce10ae3104 4dad10b24761 98217653b24e 4e94436137f6`，完整复用上游源码与回归。
- 并行工具调用：`88e19a564d72`，保留调用 ID，避免相同流索引将不同参数拼接。
- 短暂服务/结束原因错误：`77e080cb836a`；Go 网关断线措辞：`9d572fad2f5e`。
- 网络诊断：按 `89ac5cf9666a` 保留 fetch 原始 cause，并补齐网络诊断措辞重试；不引入该提交依赖的整套新 network-cause API 或未开放的旧 Pi shim。
- OpenCode Go：按 `4670fe373108` 更新 44 项现有 Go 目录记录的 baseUrl，生成器复用相同端点函数，其他元数据不变；补齐所依赖的端点常量迁移。按 `21ef65fb3a22` 将原生账户查询映射回单独的 Zen usage 地址，不开启产品账户查询功能。
- 会话写盘：`67832fc715a7`，等每次异步 write 确认后再发布新记录。

测试先于修复：上游模型/parser/error 回归出现 22 项失败；文件写盘的 ENOSPC 回归揭示旧内容被替换；默认 Go 请求地址回归捕获旧 `/zen/go/v1`；fetch cause 回归也先失败。修复后复用同一组测试验收，额外确认显式自定义模型地址保持优先。

该历史批次的实施及最终结果见 [实施计划](superpowers/plans/2026-10-21-upstream-stability.md) 和下方记录；后续状态以上方 2026-10-28—29 追加及当前交付说明为准。

第一批验证：模型相关 175 项、Go usage/endpoint 10 项、fetch 37 项、会话写盘 1 项、产品 model-host 8 项通过；AI/catalog/utils/产品的 lint、格式和类型检查通过。均为离线或本地模拟测试。

## 第二批：取消、恢复和计量

- `8fbaf75aa288 908a90f1f8f7`：按本地接口适配轮次编号，旧轮次收尾不再清掉新轮次状态，同时保留空闲回调的收尾。
- `dc8f2a7269a6 bb90cc8aa23d`：手动 retry 成功后解除中断抑制；用户中断后后台结果只入上下文，不自动启动模型。保留本地提交门禁和 file-undo 选项。
- `91326b08e994`：断开会话事件订阅期间仍补记工具结果；产品 new/resume 的空闲限制保持不变。
- `a9ff7cbdb3e7 db72f4bf1395 61062af4ac17`：完整复用思考循环异常的 token、响应 id 和逐次请求耗时修复，包含复用同一可变对象的重试场景。
- 本地补正：前一功能中一个 SDK skill 回调返回了自增值，改为 void，消除原生包完整类型检查发现的问题。

修复前：生命周期 5 项失败、手动重试 1 项失败、计量 5 项失败。修复后：生命周期 35 项、计量和解析 128 项通过。

## 第三批：显示、MCP 和读取

- 通用卡片按 `b898e4c123dc 10ea8a3c332f a3af9fb99fc5 b5a908616c52 8d2fa941776b` 适配：展开时保留完整行，移除原生卡片 64 KiB 预裁剪；大 JSON、会被树截断的 JSON 和不安全整数走原始文本；结果的 i/__partialJson 字段不再当参数元数据隐藏。保留现有 JSON 渲染 API，未捎带 LSP、原生 task 等专用卡片改版。
- `770a32936a89`：完整复用宽字符表格修复与回归。
- `231c9f81fb99 46d66ec83e8f 0bf6c7a82bca 033ab92e28b8`：完整移植 MCP 请求发出后禁止自动重放，以及 stdio 取消通知；保留本地环境隔离、进程组清理和头部策略。测试补入 `08593e499768 ce23ca212c4e` 的共享拒绝跟踪和新文件句柄轮询。HTTP 截断测试分开发送响应头与断开，避免 Bun 在不同阶段观测断线造成假失败。
- `212fbb5cb55f`：按当前收集器适配，保留 raw 换行/seek 行为，遇到过大的可选前文时从请求行重读。
- `e68cb22126cb` 的“最终页不能绕过输出上限”在本地无需追加：这个旧底座普通文件页始终经过 spill/inline 限制，未采用新上游的普通页跳过限制路径。因此没有为了搬补丁引入这项前置行为或改变既有分页/产物语义；现有超大正文、URL、artifact 和字节元数据回归作为保护。

修复前：卡片/表格 4 项失败，补齐 JSON/长行回归后仍失败；MCP/读取联合回归 21 项失败（另有一个测试报错）。MCP 修复并调整上游测试兼容后 82 项通过；通用卡片、JSON 树、表格 10 项通过；产品 MCP/core/source/metrics 39 项通过。

第三批最终补充：原生 read tool 75 项、leading-context/字节元数据 10 项通过；新增长行实际卡片渲染检查确认内容能换行且不超宽。TUI/coding-agent/agent 包完整 lint、格式、类型检查通过。

## 最终集成与验证

资源开关先保存：main `5ae2bb2f29` / 协作 `aa37e2fe13`。三批代码已集成：main `7216f18627 115d1d3444 2b87fdd96b`；协作 `cf2757bef0 3f9d8b7c9f 6e0f44695e`。未推送。主工作区仍在协作分支，main 位于 `.worktrees/main-sync`。

完整产品测试：main 266 pass / 6 skip / 0 fail，协作 409 pass / 6 skip / 0 fail。最终专项为 AI 232、原生会话/MCP/SDK/写盘/读取 138、原生 read tool 75、TUI 10、fetch 37 项通过；这里按不同命令分别报告，不把中途重复运行累加。8 份包检查全部通过。共享原生包目录一致，55 个回移文件逐一一致，main 没有协作代码，本次没有改产品源码或依赖版本。

六项真实 macOS 沙箱测试、真实 OpenCode Go/Tavily/MCP 服务和人工终端验收未做；独立审查代理在审查阶段遇到额度限制，最终复查由主代理完成，没有独立最终签字。完整命令范围、日志位置及源码摘要见 [验证记录](verification/upstream-stability-2026-10-21.json)。重启现有产品源码入口后生效；显式自定义 baseUrl 仍优先于默认目录地址。
