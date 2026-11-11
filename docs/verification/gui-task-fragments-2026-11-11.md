# GUI 任务片段验收（2026-11-11）

在聊天区打开「历史消息」，从一条已保存的用户或助手消息上选择「添加到任务」，再选任务并保存。同一任务可以收录不同轮次或不同会话的消息。任务卡按原文时间排列摘要。点击片段打开只读预览，点击「返回任务」恢复任务卡的滚动位置和焦点。移除片段只会删除关联。

每个任务最多收录 100 条片段，每条摘要最多 240 字符。历史追加或压缩后仍可按持久消息 ID 定位。原文已删除或离开当前分支时，任务卡保留摘要并提示无法定位。旧项目记录可以直接读取，早期没有持久消息 ID 的会话可以预览，迁移并保存后可添加片段。

| 验收 | 结果 |
| --- | --- |
| 定向回归 | 214 项通过，0 项失败。覆盖历史读取、压缩前定位、早期会话兼容、多段回复、项目存储、前端与协议。 |
| Mac 上的 Edge 离线端到端 | 30 项通过，1 项跳过，0 项失败。覆盖两条不连续消息的添加和排序、跨会话跳转并保留当前执行会话、返回焦点、移除，以及关闭面板后迟到的读取结果。 |
| 静态检查和构建 | 产品、浏览器前端及 GUI 协议检查通过，coding-agent 类型检查和浏览器构建通过。 |

离线用例跳过远端模型发起的工具审批。Windows 实机、中文输入法和真实项目会话仍待人工验收。

在仓库根目录可运行定向回归。

```sh
bun --no-env-file test packages/workflow-web/test packages/workflow-ui-protocol/test \
  packages/workflow-agent/test/gui-*.test.ts \
  packages/workflow-agent/test/{project-store,temporary-skills}.test.ts \
  packages/coding-agent/test/session-read-only-hydration.test.ts \
  packages/coding-agent/test/session/session-context.test.ts \
  packages/coding-agent/test/session-manager/{build-context,migration}.test.ts
```

使用本机 Edge 复跑离线浏览器验收。

```sh
bun --no-env-file run --cwd packages/workflow-web build
MY_AGENT_TEST_BROWSER='/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' \
  bun --no-env-file packages/workflow-agent/scripts/gui-e2e.ts --report /tmp/myagent-gui-task-fragments.json
```
