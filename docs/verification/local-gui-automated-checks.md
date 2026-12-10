# 本地 GUI 自动化验收

从仓库根目录运行。快速回归验证数据、状态和错误处理。端到端脚本启动真实 GUI 服务及工作进程，使用本机固定响应模型。配置浏览器路径后，脚本还会在全新浏览器配置中操作构建后的界面。运行无需 API Key，也不会写入现有会话或项目。

## 测试用例

| 编号 | 操作 | 通过条件 | 验证入口 |
| --- | --- | --- | --- |
| GUI-01 | 启动工作台，直接访问本地端口并刷新；尝试异源建立连接或未认证连接 | 同源页面自动取得项目和会话快照，异源会话请求和未认证的 WebSocket 连接被拒绝 | 端到端（连接、浏览器）、[服务测试](../../packages/workflow-agent/test/gui-server.test.ts) |
| GUI-02 | 新建、切换会话并发送消息；让模型先输出思考，再输出两段正文并保持连接；等正文显示后停止并刷新 | 正文元素只显示一份，停止后回到空闲并显示「回答已停止」，刷新后正文和提示仍在；过长的输出标记为已截断，旧会话消息不混入 | 端到端、[会话切换](../../packages/workflow-web/test/session-switch.test.ts)、[消息投影](../../packages/workflow-agent/test/gui-projection.test.ts)、[界面状态](../../packages/workflow-web/test/state.test.ts) |
| GUI-03 | 输入法合成过程中按 Enter，再试 Shift+Enter 和确认后的 Enter | 前两种都不向服务发送聊天命令，确认后恰好发送一次 | 端到端（浏览器） |
| GUI-04 | 在 A、B 会话分别填写草稿，切换并刷新；发送其中一份再刷新；另用旧游标重连 | 两份草稿各自恢复，只清空已发送的草稿；重放事件和刷新后，已发消息各只有一份 | 端到端、[草稿存储](../../packages/workflow-agent/test/gui-drafts.test.ts)、[界面状态](../../packages/workflow-web/test/state.test.ts) |
| GUI-05 | 打开第二个窗口、尝试操作并接管；在有待决审批时失去控制权 | 第二个窗口初始只读，接管后原窗口不能再发命令；待决审批取消，过期或属于其他会话的答复无效 | 端到端（连接）、[服务测试](../../packages/workflow-agent/test/gui-server.test.ts)、[审批测试](../../packages/workflow-agent/test/gui-interactions.test.ts) |
| GUI-06 | 对文件写入分别选择“仅本次”和“拒绝”；输入 `$`、使用键盘选技能，再调用需要批准的技能 | 文件在审批前不存在，批准后内容正确，拒绝后仍不存在；`/` 不列出技能，长描述可展开，技能审批和会话徽标跟随实际状态 | 端到端、[界面导航](../../packages/workflow-web/test/navigation.test.ts)、[临时技能](../../packages/workflow-agent/test/temporary-skills.test.ts) |
| GUI-07 | 搜索仅出现在消息正文的词，打开命中项；在旧导航还未完成时执行新的搜索 | 定位到保存的具体消息，后台执行会话不被切走，迟到的导航不覆盖新选择 | 端到端（浏览器）、[历史搜索](../../packages/workflow-agent/test/gui-history.test.ts) |
| GUI-08 | 新建项目任务，关联会话并补验收依据；选中非连续消息保存为任务片段，跨会话跳转、返回、移除其中一条，再刷新 | 任务与会话可双向跳转；只有带依据的人工验收能标记完成；最多关注三项；移除只影响选中片段，其余片段刷新后仍在 | 端到端、[项目存储](../../packages/workflow-agent/test/project-store.test.ts)、[历史搜索](../../packages/workflow-agent/test/gui-history.test.ts) |
| GUI-09 | 在侧聊提问并插入回复；分别在多个侧聊频道发问，停止进行中的请求 | 主会话没有侧聊内容，插入只更新主输入框；频道上下文隔离，停止可以取消请求 | 端到端、[侧聊测试](../../packages/workflow-agent/test/gui-sidechat.test.ts) |
| GUI-10 | 确认轨迹默认关闭；打开后提交两条不同消息，查看列表、详情并对比 | 默认没有记录，列表不显示请求正文，详情显示对应请求，比较结果能指出两次请求的差异；认证信息脱敏、超长内容截断 | 端到端、[轨迹面板服务](../../packages/workflow-agent/test/gui-trace.test.ts)、[模型轨迹](../../packages/workflow-agent/test/model-trace.test.ts) |
| GUI-11 | 切换模型、权限和计划模式，尝试切换预设或提交不属于当前会话的操作 | 过期作用域被拒绝。空闲时可在工作台切换预设，启动目标失败或原会话仍忙时保留原会话 | [控制器](../../packages/workflow-agent/test/gui-controller.test.ts)、[跨预设会话](../../packages/workflow-agent/test/gui-worker.test.ts) |
| GUI-12 | 以 1440、1024、768 像素宽度打开工作台并模拟明暗主题 | 页面无横向溢出，切换主题后背景色发生变化；输出截图供查看 | 端到端（浏览器） |
| GUI-13 | 切换项目记忆写入模式，批准旧建议，刷新后下载 `MEMORY.md` | 新建议按当前模式处理，旧建议等人工决定，下载只包含已保存条目，项目之间隔离 | [项目记忆测试](../../packages/workflow-agent/test/project-memory.test.ts) · [macOS Edge 走查](../workflow-agent-memory.md#验证记录) |
| GUI-14 | 保存个人偏好和人设，确认模拟模型服务后发起聊天，再在同一聊天分组撤回授权 | 文件留在本机，授权前和撤回后模型请求不含个人记忆。使用个人记忆时，给工作 Agent 的任务说明仍不带个人记忆 | [工作进程测试](../../packages/workflow-agent/test/gui-worker.test.ts) · [本机模型地址校验](../../packages/workflow-agent/test/personal-memory.test.ts) |
| GUI-15 | 在所选工作区放入 `AGENTS.md` 后启动或恢复工作台 | 工作 Agent 和常规协作成员取得规则，聊天角色和自动权限审核没有这份规则，链接和超限文件会跳过 | [工作区规则测试](../../packages/workflow-agent/test/project-rules.test.ts) |
| GUI-16 | 在两个聊天分组选择不同的说话风格，切回原分组，再发起聊天和后台任务 | 选择按分组恢复。聊天和回执使用当前风格，发给工作 Agent 的任务说明排除聊天风格、带风格的历史回复和个人记忆 | 端到端（浏览器） · [分组恢复](../../packages/workflow-agent/test/gui-sidechat.test.ts) · [工作进程测试](../../packages/workflow-agent/test/gui-worker.test.ts) |
| GUI-17 | 从任务卡开会话，申请修改文件；查看差异并批准，离开后从任务卡继续，再送审和验收 | 开会话时草稿为空。批准前文件不存在，写入内容与差异一致。继续后回到原会话，人工验收依据可回看 | 端到端（浏览器） |
| GUI-18 | 一个进程使用命名预设里的会话，另一个尝试归档、改名和删除；再尝试删除仍被任务引用的会话 | 可以归档；使用中的会话拒绝改名和删除。任务引用保护仍生效，已删除的会话无法再关联到任务 | [双进程与任务引用测试](../../packages/workflow-agent/test/gui-worker.test.ts) |
| GUI-19 | 在对话中连续读取和搜索，再让后台命令失败 | 同批读取和搜索合成一行，展开后仍能查看每次结果；命令保留失败原因、退出码和日志入口 | [工作台测试](../../packages/workflow-agent/test/gui-workbench.test.ts) |

## 运行

快速回归，适合日常开发时运行：

```sh
bun --no-env-file test packages/workflow-web/test packages/workflow-ui-protocol/test \
  packages/workflow-agent/test/gui-*.test.ts \
  packages/workflow-agent/test/project-store.test.ts \
  packages/workflow-agent/test/{project-memory,project-rules,personal-memory}.test.ts \
  packages/workflow-agent/test/temporary-skills.test.ts \
  packages/workflow-agent/test/model-trace*.test.ts
```

完整端到端，先构建界面，再指定本机 Chromium 系浏览器。下面以 macOS 的 Edge 为例。在 Windows 的 Git Bash 中把浏览器路径换为本机的 `msedge.exe` 或 `chrome.exe` 路径：

```sh
(cd packages/workflow-web && bun --no-env-file run build)
MY_AGENT_TEST_BROWSER='/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' \
  bun --no-env-file run gui:e2e --report /tmp/z9t-gui-e2e.json
```

省略 `MY_AGENT_TEST_BROWSER` 时，脚本只验证服务连接和消息接口，报告中的 `browser` 为 `not-configured`。失败时退出码非零，报告记录失败步骤。运行浏览器测试时，截图保存在报告同目录。

## 仍需人工验收

自动化检查了输入法合成事件、不同窗口宽度和聊天分组的风格选择。真实中文输入法的候选窗与焦点、主题对比度的阅读体验、Windows 实机的隔离工具与退出清理，以及真实模型供应商的联网表现待人工验收。聊天说话风格在真实模型下的表现待验证。 [人工验收清单](./local-gui-manual-checklist.md)
