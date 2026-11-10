# 同一会话的任务历史预览：三个 GUI Demo

日期：2026-10-29。交互原型，使用虚构的 10 轮会话；没有接入真实 agent、会话、模型或记忆数据库。不读取 env.local、不发服务请求、不保存预览操作。

打开 [index.html](index.html) 即可离线使用，Windows/macOS 共用同一套文件，无需安装前端依赖。也可在仓库根目录运行：

```sh
bun --no-env-file docs/demos/session-history/preview.ts
```

然后访问 `http://127.0.0.1:4387`。服务只绑定回环地址，只提供 Demo 白名单资源，不提供仓库或私有配置。

## 三个方案

| 方案                                     | 如何使用                                            | 适用场景                       |
| ---------------------------------------- | --------------------------------------------------- | ------------------------------ |
| [01 顶部清单](index.html#peek)，推荐默认 | 点“任务回看”，在小浮层选择任务，预览关联轮次        | 偶尔回顾，平时完全收起         |
| [02 按需侧栏](index.html#drawer)         | 点“任务侧栏”，对照待办与原文；窄窗口改为临时覆盖    | 连续查阅多个节点               |
| [03 对话内折叠](index.html#fold)         | 连续修同一 bug 的 8–10 轮折成一段；展开保留三轮原文 | 减少长对话里重复修复的视觉噪声 |

三种方案共享 `fixture.js` 数据和 `model.js` 关联模型，不复制业务规则。默认均无常驻任务面板；任务清单不作为项目管理首页。顶部研究页签仅用于比较原型，正式产品不需要保留。

## 交互检查点

- A 主线只关联 **#1、#5**；B 主线只关联 **#2、#3、#4**。节点可以包含不连续的轮次。
- A.1 bug 关联 **#8、#9、#10**。勾选“包含子任务”后，A 才合并显示这三轮；bug 完成不等于 A 完成。
- #7 主关联 C，同时作为 B 的“相关轮次”引用，不改成两份聊天、不混入 B 的主关联计数。
- #6 未归类。示例里有一个未确认建议，但它不会自动改变归属。
- D 没有对话，显示空态，仍可回到清单。
- 点预览中的轮次会定位、高亮原文；“返回刚才的位置”恢复阅读位置。Esc 关闭预览。
- 顶部方案页签支持左右键、Home/End；清单、轮次和关闭均可用键盘操作。
- 预览不改变 agent 的执行焦点、任务状态、消息顺序、上下文或会话文件。

## 可行性与记忆结论

本项目已有稳定 session entry ID、分支和自定义条目。最小实现只需要：

1. **轮次投影**：按真实用户输入界定交流轮次，引用原 entry ID；模型内部多次工具调用不等于多轮用户交流。
2. **关联日志**：任务稳定 ID ↔ 用户轮次 entry ID；区分主关联、相关、已确认与建议。显示“第几轮”时再计算编号，避免分支后编号变化导致错链。
3. **只读预览**：从当前分支重建索引，点击才加载原文。摘要有原轮次依据，不能冒充已完成证据。

**不建议先造通用记忆插件或新 memory backend。** 任务关联是确定性数据，语义记忆负责召回建议，两者不能互相替代。当前产品 memory 关闭也应完整支持预览。

源码复核修正了旧草案的一点：虽然 `ctx.sessionManager` 是只读接口，**`ExtensionAPI.appendEntry()` 可以持久化自定义条目**，且不发送给模型。因此可以先做一个轻量 task-history extension，使用自己的命名空间 `my-agent.task-history.v1`，从 `getBranch()` 重建。不要写底座保留的 `todo` 条目并期待它同步更新产品 `workflow.json`。依据：[扩展 API](../../../packages/coding-agent/src/extensibility/extensions/types.ts)、[实际接线](../../../packages/coding-agent/src/modes/runtime-init.ts)、[官方扩展文档](https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md)。

| 选择                                                                | 建议                                                                                                                                                     |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OMP 内置 Mnemopi                                                    | 后续优先复用；适合任务摘要与跨会话召回，不作为精确轮次索引。见[官方说明](https://github.com/can1357/oh-my-pi/blob/main/docs/mnemosyne-memory-backend.md) |
| `local` / `hindsight` / `sharpshooter`                              | 分别偏项目摘要、远程记忆、长期决策；本轮不启用，不依赖它们组织 GUI                                                                                       |
| 外部 [pi-memsearch](https://github.com/espadat-studio/pi-memsearch) | 可参考语义召回和来源展开。当前 1.5.1 的 peer 依赖是 pi 的 `@earendil-works/*` 包，不能视为 OMP 18.10.3 已兼容或直接安装可用；本轮未安装                  |
| 新造 memory backend                                                 | 当前无必要。先明确关联数据，再按需要加摘要/召回适配器                                                                                                    |

另一个接口边界：当前 `ctx.memory.save()` 只接收 `content/context/source/importance`，没有任意 metadata 或 `memoryType` 参数；Mnemopi 的这条路径写入 `fact`。未来可以把任务与轮次引用写进 source/context，先验证召回；需要独立 task 类型时再设计适配，不假定接口已经支持。依据：[memory 类型](../../../packages/coding-agent/src/memory-backend/types.ts)、[Mnemopi 保存实现](../../../packages/coding-agent/src/mnemopi/backend.ts)。

## 开源参考

| 项目                                                                            | 借鉴内容                         | 与本需求的区别                                                     |
| ------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------ |
| [Roo Code Todo](https://roocodeinc.github.io/Roo-Code/features/task-todo-list/) | 轻量待办及状态展示               | 官方页面展示待办管理，没有据此确认它实现任务与不连续聊天轮次的索引 |
| [Cline Focus Chain](https://cline.ghost.io/focus-attention-isnt-enough/)        | 长任务中持续保留目标和剩余步骤   | 侧重 agent 保持目标；本 Demo 侧重人回看原文                        |
| [LibreChat Fork](https://www.librechat.ai/docs/features/fork)                   | 原消息锚点、保留原对话的分支导航 | 分叉产生新对话，和同一会话内的任务分组不同                         |

以上是交互与接口参考，没有复制第三方源码、界面资产或接入插件。研究日期为本页日期；产品实现以本仓库固定版本源码为准。

## 验证

关联模型的定向检查：

```sh
cd docs/demos/session-history
bun --no-env-file test ./model.test.js
```

这是交互原型，不代表已实现真实 session 投影、分支/恢复适配、任务日志持久化、自动归类或 memory 接入。下一步适合先选定预览形态，再接一份脱敏的真实 session，验证“同一轮”的边界与精确原文锚点。

本轮实际检查（Windows / Codex 内置浏览器）：

- 关联模型：6 pass / 0 fail，14 条断言。
- 三种方案都已操作验证。A/B 的不连续轮次、包含子任务、B 与 C 共用 #7、未归类 #6 和 D 空态正常。
- 原文定位与返回通过；桌面侧栏关闭后，返回的是同一轮、同一阅读偏移。折叠模式可定位到关闭组内的 #9，返回后恢复组的关闭状态。
- Esc 关闭并返回入口焦点，方案页签的方向键和 End 切换通过。
- 桌面 1024 像素检查三种方案；390 像素检查清单/折叠，320 像素检查侧栏，页面及预览无横向溢出。
- 浏览器未捕获脚本错误或警告。格式检查通过；另用仓库相同 lint 规则、临时取消 docs/JS 忽略项，显式检查本 Demo 脚本通过，未更改仓库 lint 配置。

本轮不运行产品全量测试，未宣称 Mac 实机、真实 agent 或 memory 验收通过。截图留在本机 `E:/myagent/.verification-tools/gui-history-2026-10-29/`。
