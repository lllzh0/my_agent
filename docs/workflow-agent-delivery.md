# 当前源码交付与验证

更新于 2026-12-09。z9t 0.2.0，基于 OMP 18.10.3，需要 Bun 1.3.14 或更新版本。终端和本地浏览器工作台均从源码启动，准备脚本下载同版本的原生组件，无需编译 Rust。可用已安装的 Bun，也可解压后直接运行。独立安装器尚未发布。

## 没有安装 Bun 时

源码准备支持 macOS arm64 和 Windows x64/arm64。下载对应平台的 Bun 可执行文件并解压。把可执行文件所在目录加入当前终端的 `PATH`，这一步仅影响当前终端。下面假设文件放在用户目录的 `tools/bun` 下。 [Bun 安装与直接下载](https://bun.com/docs/installation)

在 Windows PowerShell 中执行。

```powershell
$env:Path = "$env:USERPROFILE\tools\bun;$env:Path"
bun --version
```

在 macOS 的终端中执行。

```sh
export PATH="$HOME/tools/bun:$PATH"
bun --version
```

之后用本节下方的源码启动命令。首次准备需要联网。macOS arm64 已在干净的源码副本里验证便携 Bun 的准备与离线启动，Windows 仍待实机复测。

## 准备与启动

先克隆源码，再运行准备和离线试用。

~~~sh
git clone https://github.com/lllzh0/z9t.git
cd z9t
bun run z9t:prepare
bun run z9t --gui --demo
~~~

服务启动后打开 [http://127.0.0.1:47821/](http://127.0.0.1:47821/)。页面会自动建立同源连接。默认端口被占用时，可加 `--gui-port 47822` 并访问对应端口。

准备按锁文件从官方 npm registry 安装产品、GUI workspace 及工具视图生成器，忽略安装脚本，保留可选依赖并降低网络并发；随后生成工具视图、构建工作台，校验和加载对应平台原生组件。11-10 已补齐 GUI workspace 锁记录，第三方依赖版本不变；Windows 固定使用系统 tar。可选语音/向量运行时不因此自动启用或下载模型。终端界面用 `bun run z9t --demo`。

`bun run z9t:link` 把 `z9t` 安装进 Bun 全局 bin（默认 `~/.bun/bin`，Windows 同时生成 `z9t.cmd`），之后可在任意目录直接运行 `z9t`；移动仓库后重跑，`--uninstall` 移除。

Windows 命令隔离还需单独的系统安装，见 [Windows 使用说明](workflow-agent-windows.md)。doctor 不发模型请求；其依赖失败应先定位，不自动关闭隔离。首次源码加载在当前 Windows 测试机约 46–53 秒，不能把 30 秒测试截止直接解释为模型或 MCP 超时。

可以用 `--home`、`--cwd` 指定配置和项目。真实模型可先通过 `bun run z9t login` 登录供应商，再去掉 `--demo`。命名预设可由 `--preset` 指定，工作台可从历史会话切换到其所属预设。恢复后的会话会重新按已配置的权限启动，完整授权只在当次运行生效。

## 当前能力与证据

| 范围 | 状态与证据 |
| --- | --- |
| 工作台任务与会话（12-09） | 验证任务卡开新会话、逐次批准文件修改、恢复原会话、送审和保存依据。另用两个实际进程验证跨预设占用保护。macOS 产品测试 763 项通过、17 项跳过，Edge 离线端到端 58 项通过。 [验收用例](verification/local-gui-automated-checks.md) |
| GUI 源码交付（11-10） | 已同步锁文件、准备入口和工作台构建；无 node_modules/dist 的独立源码目录完成冻结安装、prepare、官方 native 18.10.3 加载和离线浏览器 E2E。首轮归档提取失败及重试如实保留，见 [交付基线](verification/gui-delivery-baseline-2026-11-10.md) |
| GUI 当前能力 | 流式聊天、历史只读预览、草稿、审批问答、项目任务、任务片段、侧聊与轨迹已实现。任务片段支持跨会话定位和返回。运行时面板支持切换预设，工作进程退出后可自动恢复。 [任务片段验收](verification/gui-task-fragments-2026-11-11.md) · [预设切换与恢复](verification/gui-worker-recovery-preset-2026-11-14.md) |
| 协作工作台长期记忆（12-08） | 支持项目规则、项目记忆三档与 Markdown 下载，以及经确认模型服务后使用用户偏好和聊天人设。macOS 上完成本机模拟模型与 Edge 验证，Windows 实机待验。 [使用和验证](workflow-agent-memory.md) |
| 聊天风格与提示词精简（12-08） | 各聊天分组可手动切换和恢复风格。主 Agent 与协作成员使用精简后的提示词，派工说明单独生成。该批产品测试 718 项通过、17 项跳过，macOS Edge 端到端 55 项通过。真实模型风格表现和 Windows 实机待验。 [切换与验证](workflow-agent-memory.md#按聊天分组切换说话风格) |
| Code Mode（12-05） | TUI 和 GUI 均可切换关闭、手动、自动三档。独立脚本进程通过已允许的只读工具访问工作区。最终离线回归 136 项通过，修复前的 Auto 版本有 53 项 macOS Edge 端到端证据。最终修复的真实模型和 Windows 实机待复测。 [使用与验证](verification/code-mode-2026-12-05.md) |
| OMP 回移（12-04） | 模型传输、上下文错误、重试工具历史和 MCP `platforms` 已回移。macOS 产品、GUI 与协议共 704 项通过、17 项跳过，另有模型与会话专项 515 项和 GUI 服务端 25 个检查点。 [回移范围与验证](workflow-agent-upstream-backports.md#2026-12-04-批次) |
| Windows PDF 与搜索（11-10） | PDF 本地字体路径和 grep 有界并发已修复；相关 31 项、真实 Host 的 620 文件 grep 用例及产品 check 通过。保留原 15 秒上限和权限检查，Mac 共用源码但实机待补，见 [最新验收](verification/windows-pdf-search-2026-11-10.md) |
| 编辑审批、命令结果、输入与恢复 | 已实现；[共享 UI 记录](verification/approval-command-ui-2026-10-28.md)、[macOS 终端验收](verification/mac-preset-2026-10-28.md) |
| 文件格式、撤销、摘要及压缩队列 | 已回移并审查；Mac 产品 359 pass / 16 skip / 0 fail，见 [稳定性验收](verification/upstream-stability-2026-10-28.md) |
| Windows 最新回归与准备 | 10-30 单文件完整性标签及 PowerShell 目录修复，原路径真实隔离 1 pass / 30 断言，进程/取消/命令结果 11 pass，产品 check 通过；见 [最新验收](verification/windows-isolation-2026-10-30.md)。原专项 99 pass、宿主筛选 7 pass 及空缓存 prepare 见 [批次 1](verification/batch1-cross-platform-2026-10-29.md)，不与本轮累加 |
| Windows 合并后复验 | 11-09 真实隔离 1 pass / 30 断言、trace 10 pass、传输计时 3 pass、真实模型 high/max 各一次 200，见 [历史复验](verification/windows-merge-2026-11-09.md)。11-10 修正 tar 与测试夹具后，`win` 分支 11-14 实机全量达到 634 项通过、25 项跳过、0 项失败。12 月主线改动的 Windows 实机验收待补。 [11-14 结果](verification/windows-fixture-recheck-2026-11-14.md) |
| 预设管理与终端交接 | 已实现草稿、资源、默认绑定及空闲交接/取消/失败回退；Windows 真实模型 A/B/A 通过，未激活目标写入暂存；[使用方式](workflow-agent-presets.md)、[批次 3 证据](verification/batch3-terminal-handoff-2026-10-29.md) |
| Mac 管理交接补验（临时工具授权前） | 路径夹具修正、实际 PTY 管理/交接、权限重置、MCP 关闭、新源码/空缓存准备及同文件冷恢复通过；该轮全量396 pass / 16 skip / 0 fail，真实沙箱/终端另行14 pass；[Mac 验收](verification/mac-preset-handoff-2026-10-29.md)。本机受控模型，不代表真实服务或人工接受 |
| 临时工具授权 | 单次/当前运行期人工授权，保留原策略和操作审批，支持管理/撤销和关联任务收尾；Mac 该轮全量445 pass / 16 skip / 0 fail，真实 Mac 隔离/终端15 pass，静态检查及独立审查通过；[用法](workflow-agent-presets.md#临时使用预设未启用的工具)、[验收与环境边界](verification/temporary-tools-2026-10-29.md)。已提交为 `eae675cc32` 并同步主线，该功能 Windows 实机仍待验收 |
| 临时技能与 MCP 授权 | `$名称` 单次加载、`/skills` 管理，`/mcp temporary` 按具体工具授权；Mac 该轮全量498 pass / 16 skip / 0 fail，真实 Mac 隔离/终端17 pass，SDK 技能回归65 pass，静态检查和独立复审通过；[用法](workflow-agent-presets.md#临时使用-skill-和-mcp)、[验收](verification/temporary-resources-2026-10-29.md)。已提交为 `08e90726d8` 并同步主线，该功能 Windows 实机或真实付费服务仍待验收 |
| 真实模型 | Windows 新增 10 次 Go / DeepSeek V4.1 Flash max 请求，开源源码修复独立检查 45/45，A/B/A 冷恢复及请求隔离通过；[本轮验收](verification/preset-real-agent-2026-10-29.md)。历史最小命令链及 Mac 代码任务仍见 [Windows 记录](verification/windows-2026-10-28.md)、[代码任务](workflow-agent-real-code-acceptance.md) |
| 研究服务 | 内置 Tavily 路径及 HTTP MCP 已实现；Exa 曾有真实来源链验证，Tavily 真实账号/研究质量仍待验收 |

自动、模拟模型、真实系统隔离、付费模型任务和用户接受是不同证据。Windows alpha 暂不支持隔离 stdio MCP，普通权限拒绝启动，不自动改为 full；网络过滤仍保留已记录的匿名令牌 loopback 边界。

## 下一步

- 在 Windows 实机复测最新主线及 Code Mode。更大目录、多任务并发、大历史与长期行为另验。
- 补 GUI 隔离全流程及真实中文输入法、焦点、草稿和重连的人工试用。用真实项目会话验收任务片段定位和返回。
- Windows 本地 MCP 隔离能力修复、其余硬件架构验收。
- 六项真实任务的用户试用、Tavily 与长期/断网/限流验证，见 [任务验收](workflow-agent-acceptance.md)。
- 复测 Code Mode Auto 空查找修复后的真实模型批处理效果。独立安装包和升级迁移另行处理。

原 2026-10-15 的迁移、MCP、基本命令和交付数字属于历史轮次，不再作为当前待办或全量总数。原始证据分别见 [迁移](workflow-agent-migration.md)、[MCP](workflow-agent-mcp.md) 和对应 verification 文件；当前范围以本页和 HANDOFF 为准。
