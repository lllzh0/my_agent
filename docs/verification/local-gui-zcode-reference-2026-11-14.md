# zcode GUI 参考调研与吸收清单（2026-11-14）

状态：调研与规划，本轮未改产品代码。对照对象：[zai-org/ZCode](https://github.com/zai-org/ZCode) v3.18.2（浅克隆在 `/tmp/zcode-gui-analysis/zcode`，临时目录，仅调研期可用）；我方基线：main `1c24a0c8ce` 的 vanilla 工作台（`workflow-web` 前端约 5.3k 行 + `src/gui/` 服务约 3.6k 行，无框架全量重渲）。zcode 侦察由三个并行探索完成（架构协议 / 前端功能清单 / 插件与测试体系），本文是汇总结论与落点建议。

## 一、双方形态对照

| 维度 | My Agent GUI | zcode GUI |
| --- | --- | --- |
| 宿主 | 浏览器（仅回环 + 一次性票据 + 控制权单租约） | Electron 桌面 + Web + 手机远控三宿主共享 `packages/ui` |
| 传输 | WebSocket（服务端 epoch/seq 事件流，512 条重放窗口） | 自研 6 层 IPC（MessagePort/WS 可换）+ agent 子进程 stdio JSON-RPC（zcode-protocol-v4） |
| 前端 | vanilla TS、模板字符串全量重渲、零运行时依赖 | React 19 + Vite + Zustand + Lexical + shadcn/Tailwind v4 设计系统 |
| 会话协议 | 快照 + 增量事件，游标过期降级快照 | snapshot 权威 + delta 序号衔接 + 断档重订阅（`deliveryKind: initial\|online\|recovery`） |
| e2e | `gui-e2e.ts`（mock model fixture，28+ 检查点组） | WebdriverIO + 757 个 spec，**真实流量录制回放**，容器化，报告聚合 |
| 安全面 | 更紧：loopback、票据一次性、控制权租约、协议校验层 | preload 命名通道、webview 按 src 分派 sandbox partition |

我方在安全模型与实现克制上占优；zcode 的优势在交互打磨与规模化工程。吸收原则：**只抄行为契约与交互语义，不抄框架与形态**。

## 二、值得吸收的点

### 第一梯队（低成本、直接对口）

1. **e2e 真实流量录制回放** —— zcode：`packages/desktop/test/e2e/helpers/upstream-replay-server.ts` + `network-capture-proxy.ts`（录制真实上游响应→脱敏→本地回放，支持 `{{latestAgentId}}` 类占位符）。直接治我方 mock 盲区：此前真实模型探针发现的「停止丢正文」缺陷正是 mock fixture 无真实流式节奏/思考增量所致（详见分支 `codex/local-gui` 的 `gui-test-gaps-2026-11-11.md`）。录制一段 deepseek 真实流做 fixture，停止场景回归即可自动化。
2. **断线/失序恢复三规则** —— zcode：`packages/ui/src/v4/conversationProjectionStore.ts`。snapshot 整体替换；delta 仅当 `frame.fromSeq===snapshot.seq` 衔接才应用；断档即弃 delta、携水位重订阅，由服务端裁决回 recovery 或 snapshot。我方 `event-stream.ts` 已有 epoch/seq + 降级快照，值得对照把「失序 delta 的客户端处置」同样严格化（与已修的 locate/selectSession 竞态同类问题）。
3. **Esc 语义过滤** —— zcode：`packages/ui/src/v4/composer/escapeStop.ts` + `SessionPane.tsx`。Esc 停止生成仅当 `canStop` 且事件在对话 pane 内；Radix dialog 内的 Esc 只关弹窗、不误停。我方 `workflow-web/src/main.ts` 全局 keydown Esc 需核对确认：弹窗/抽屉打开时不得触发停止。
4. **通知分层** —— zcode：renderer 侧 `hooks/useTaskNotifications.ts`（边沿检测，首个快照只作基线防重放）+ main 侧 `desktop/src/main/desktopNotifications.ts`（任一窗口有焦点不弹、3s 按 `status:taskId/requestId` 去重、点击恢复聚焦）。我方目前只有标题徽标；做 Tauri 壳前可先上 Web Notification API + 焦点判断。
5. **工具卡展开态持久化 + 完成边沿自动收起** —— zcode：`ToolLayout.tsx` 的 `toolLayoutOpenState` Map（跨渲染持久展开态），running→completed 边沿自动收起一次。小改动，长会话体验提升明显。

### 第二梯队（结构性、中期）

6. **busy 时消息排队，服务端权威** —— zcode：`ConversationQueuePanel.tsx` + 服务端 `QueueState`。交付语义 `startNow|queue|guide`（guide=busy 时 steer 或回退 queue，由命令层裁决）、排队项可拖拽排序/编辑/撤回、admission 门禁。契合「大地图」多任务等待场景；我方目前只有单条 `submitPending`。
7. **快捷键纯数据表** —— zcode：`packages/shared/src/shortcutCommands.ts`（id/channel/scope/defaultBindings 一张表 + `CmdOrCtrl` 平台归一 + 设置页改键）。我方快捷键散在各 addEventListener，表化后命令面板有地基。
8. **会话内查找 Ctrl+F** —— zcode：`v4/conversationFindIndex.ts` + `TaskFindDialog.tsx`。我方有跨会话正文搜索，缺会话内查找。
9. **流式逐词浮现** —— zcode：`message.tsx`（reveal 系统）：DOM 从第一帧就完整，只给新词写 `--zcode-reveal-delay`（CSS transition-delay + EWMA 自适应排期，CJK 按字/拉丁按词切分，非追加帧不动画）。替代打字机截断；我方 `renderLiveEntries` 增量 append 架构上加动画成本不高。`packages/stream-animate` 是其节奏→动画的基准工具。
10. **思考块交互细节** —— zcode：`reasoning.tsx`。流式收起态显示末行滚动摘要；计时仅在展开时跑；手动展开后禁用自动折叠；收起 300ms 动画后才卸载重 DOM。

### 第三梯队（形态级、远期）

11. **Markdown 渲染升级** —— zcode 用 streamdown + shiki + KaTeX + mermaid，外层 ErrorBoundary 渲染失败降级纯文本。我方 marked 已有降级但无高亮/公式；可按需渐进（shiki 优先），HANDOFF 已列 Markdown 缺口。
12. **只读分享视图** —— zcode：`packages/share-ui`（只复用主时间线组件渲染只读快照）+ `web-share` 独立站点。「任务视图给管理者看」最便宜的落地：先做任务/会话只读导出，再做快照页。
13. **UI 插件走 MCP Apps 标准** —— zcode：`@modelcontextprotocol/ext-apps`，工具 `_meta.ui.resourceUri` 内嵌展示 + 侧栏 surface；guest 强制 sandbox partition（`pluginSandbox/CONTRACT.md`：独立 partition、CSP `default-src none`、上限 64 实例）。我方已有 MCP 支持，是让 MCP 工具带 UI 的标准化路线，成本高，远期。
14. **桌面壳安全纪律**（Tauri 时参考）—— zcode Electron 经验可映射：preload 只暴露**命名通道**（`preload/index.ts` 1140 行，无任意透传）、webview guest 按 src 分派专属 preload、自动更新 manifest feed + Windows Authenticode 校验、托盘/徽标分平台（macOS `setBadgeCount`，Windows 4× 超采样自绘红点）。

## 三、明确不建议吸收的

- **6 层自研 IPC 框架**：为远程/多进程形态服务，我方单机回环 WebSocket 够用。
- **React/Zustand/Lexical 全家桶**：vanilla 路线是刻意选择（5.3k 行 vs 对方前端数十万行），换框架收益为负。
- **内置终端/文件树/Git pane**：IDE 形态，稀释「审批优先工作台」定位。
- **插件商店/远程连接/五语言 i18n**：规模不匹配；中文单语是产品决策。
- **757 个 e2e spec 的规模**：但**分层思想**值得学（按域分目录、容器化、报告聚合 `e2e-report`）。

## 四、Gen UI 专项调研（Codex intelligent UI 的对应物）

zcode 上该功能叫 **Gen UI**（生成式对话 UI）：agent 按需生成可交互 HTML 界面内嵌在对话流中（表单、看板、可视化等），用户可操作并回传意图。我方产品「任务视图/证据链」场景（结构化任务汇报、审批上下文展示、多方案对比）是典型受益场景。

### zcode 的实现契约（`packages/shared/src/gen-ui/CONTRACT.md`、`packages/services/src/gen-ui/`、UI 侧 `packages/ui/src/gen-ui/`）

- **生成物是引用不是授权**：agent 生成 HTML 文件，事件里只携带 executor 侧文件的引用；宿主负责授权并规范化路径，引用本身不授予文件访问。
- **沙箱边界**：guest 页强制 contextIsolation + sandbox、独立内存分区、CSP `default-src none`；**无 callTool、无文件访问**，工具权限不因生成 UI 而产生。
- **注入 API（`window.zcode`）最小面**：`widgetState`（≤16KiB JSON 快照整体替换）、`sendFollowUpMessage`（把界面操作转成预填跟进输入）、**Tweak**（registration/update/disposal + ACK 生命周期；每个注册绑定一个 DOM 目标 + ≤12 个类型化控件；页面持有者 ≤64 个活跃注册）。
- **模型上下文隔离**：只有显式 `modelContent` 进入有界不可信模型上下文，作为 `genUiContext` 输入元数据，绝不追加进用户正文；状态快照在 admission 时冻结。
- **样式通道受限**：`zcode/genUiStyles` 只允许 `--gen-ui-*` 命名空间的 CSS 变量字符串。
- UI 组件：`GenUiCard.tsx`（卡片 + 最大化 Dialog + TweakPanel）、`GenUiMessageResponse.tsx`、`useGenUi.ts`；规格文档 `docs/specs/gen-ui-{styles,model-context,external-links,inline-sizing,output-directory,file-summary}.md`；专用 e2e `packages/desktop/scripts/gen-ui-e2e.mjs` + `gen-ui-fixture`。

### 我方 MVP 建议（对齐既有安全模型）

1. **生成与存放**：worker 侧把 agent 生成的 HTML 写入受管目录（建议 `<配置目录>/state/<会话ID>/gen-ui/<引用ID>.html`），沿用 state 目录既有隔离；transcript 投影新增 `gen-ui` entry 类型，只带引用 ID + 标题，不带路径正文。
2. **渲染**：前端 `renderEntry` 新增卡片 → `iframe sandbox="allow-scripts"`（不给 `allow-same-origin`）+ `srcdoc` 注入；高度自适应 + 最大化复用现有 preview Dialog 模式。
3. **桥 API 最小集（V2）**：postMessage 单通道，仅 `followUp`（预填输入框，用户仍需显式发送）与 `widgetState`（≤16KiB，替换式）；不提供任何工具/文件能力；服务端校验消息来源 iframe 引用 ID。
4. **分期**：MVP=静态卡片 + 打开/最大化 + 复制；V2=widgetState + followUp；V3=Tweak 类型化控件（对照 zcode ≤12 控件/≤64 注册的限幅）。
5. **安全红线**（写进协议校验层 `workflow-ui-protocol/validation.ts`）：引用必须落在受管目录内（路径规范化 + 越界拒绝）、生成物大小限幅、事件不携带 HTML 正文（防注入事件流）、不因 Gen UI 授予任何工具/资源权限。

## 五、建议落地顺序

1. e2e 录制回放夹具（与「停止丢正文」修复同批，见第四梯队前先修 bug 1 的既定顺序）。
2. 对照 v4 三规则核查 `event-stream.ts` 失序/断档路径。
3. Esc 语义过滤 + 快捷键表化（一次小提交）。
4. busy 队列服务端权威（单独一轮）。
5. Gen UI MVP 立项（本文第四节；先做协议与校验层设计评审）。
6. 通知分层与 Markdown 升级随 Tauri 壳批次。
