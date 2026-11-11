# Windows PDF 与搜索验收（2026-11-10）

Windows x64 / Bun 1.3.14 / OMP 18.10.3。上一批 GUI 源码准备已提交为 `67e87d2ea3`；本页 PDF/搜索补丁随后实现，验收完成后用户已另行授权提交并推送 GitHub，补丁与本记录一并提交。全程使用 `--no-env-file`，未读取真实 env.local、调用付费服务或修改系统 ACL。

## 缺陷与处理

- PDF：research/source-reading 的两个 PDF 用例原来均报 `standardFontDataUrl must include trailing slash`。Windows 的 `path.sep` 为反斜杠，不符合 pdfjs 参数要求。现在将本机分隔符转换为 `/` 并以 `/` 结尾，仍向 Node 字体加载器传本地路径、使用包内字体；Mac 共用实现，保留 Unix 文件名中的字面反斜杠。
- 搜索：64 文件纯原生 grep 约 174ms、带文件系统回调 309ms、产品串行搜索 4400ms；207 次路径解析耗时合计 2338ms。串行授权与 IO 是可测瓶颈。改为按路径排序、最多 16 文件并发，不缓存授权，不增加 15 秒产品时限。初版 8 并发的单元测试通过，但真实 Host 仍超时；16 并发后 Host 转绿。
- 每个文件继续经过路径授权、链接/排除检查、大小检查和受控文件系统读取；路径顺序合并结果。每批最多缓存 `16 × (limit + 1)` 行，深 offset 必要时重新按当前权限读取，保留稳定分页及不完整结果提示。等待整批包装任务完成后再返回或抛错，避免未观察的任务拒绝。
- 不可读夹具改为通过 Policy 子类产生 EACCES，并对目标做规范路径比较；保留空结果、不完整与不可读计数断言。Windows 和管理员 Unix 上 chmod(0) 不能可靠拒绝读取，因此不再用其模拟不可读；此项是错误处理契约测试，不是实际系统 ACL 验收。

## 红绿验证

| 检查 | 实际结果 |
| --- | --- |
| 修复前两个 PDF 用例 | 0 pass / 2 fail，均为字体路径错误 |
| 修复前真实 Host 620 文件 grep | 1 fail，工具返回超时错误 |
| 最终 research/source-reading/search 三文件 | **31 pass / 0 fail，144 断言**；含 PDF、分页、凭据/目录排除、授权后内容变更、链接替换及取消 |
| 最终真实 Host 620 文件 grep 用例 | **1 pass / 0 fail，4 断言**；63.46s 用例时间包含 SDK 冷启动，不是工具执行时间 |
| 同一 Host 的 grep/find 探针 | 两项均 `isError: false`、`complete: true`；grep 实际搜索 620 文件并找到唯一匹配，find 返回 620 路径 |
| 产品 check | 退出 0；oxlint、oxfmt、tsgo 通过，保留既有 `test/mcp.test.ts:231` lint warning |
| 独立只读代码审查 | Critical 0 / Important 0 / Minor 0 |
| 补丁范围与空白检查 | 包含已跟踪与未跟踪改动的 10 文件范围检查通过；产品 117 行、测试 83 行，符合预算；`git diff --check` 通过 |

620 文件直接搜索用例从旧基线 38.871s 降至本轮 8.666s（均包含夹具 IO，非纯 grep 内核计时）。同一 Host 探针中，工具结果时间戳减前一条 assistant 工具调用消息时间戳，grep 为 12.551s、find 为 13.552s；该口径含少量分发开销，两项均在现有 15 秒预算内。探针总耗时 77.278s 包含冷启动。Host 使用真实产品/SDK 和本机受控模型服务，没有使用真实付费模型；探针不额外计为测试数。

从 `packages/workflow-agent` 运行：

```sh
bun --no-env-file test --timeout 30000 ./test/research.test.ts ./test/source-reading.test.ts ./test/search.test.ts
bun --no-env-file test --timeout 180000 ./test/p0-integration.test.ts --test-name-pattern 500
bun --no-env-file run check
```

原始日志与受控探针留在本机 `E:\myagent\.verification-tools\pdf-search-2026-11-10\`：`pdf-red.log`、`pdf-green.log`、`host-search-red.log`、`host-search-green.log`（8 并发仍失败）、`host-search-batch16.log`、`affected-batch16.log`、`host-tools-probe.json`、`check-final.log`。

## 边界与剩余工作

- 本批 Win/Mac 共用代码；Mac 最新实机未跑，不以 Windows 通过代替 Mac 验收。未重跑完整 Windows 套件，原有 POSIX 命令/权限夹具与扩展处理器预算仍待处理。
- 620 文件的本机通过只证明该场景；更大目录、不同磁盘与多任务并发的性能/取消尚未单独验收。`find` 实现未改变，只补同一 Host 成功证据。
- 取消包装不会让已经发出的所有底层 fs/路径解析 IO 立即停止；本批只保证观察包装任务的结算。链接替换回归覆盖测试中的替换时机，不是任意目录交换的原子安全证明。
- 依赖重装的 helper Low 标签、隔离 stdio MCP、GUI 隔离全流程、长期/断网/限流与人工接受仍按原计划单列。
- 本批完成时，任务只能关联整个会话。11-11 已加入手动收录不连续消息的功能，Windows 实机待复验。 [GUI 交付基线](gui-delivery-baseline-2026-11-10.md) · [任务片段验收](gui-task-fragments-2026-11-11.md)
