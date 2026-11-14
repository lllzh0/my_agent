# 单成员停止与运行时间线

状态：本批实现和离线验证完成，真实服务及人工终端验收单列。沿用用户批准的协作优化路线，当前指令为“提交，然后继续”。第一批已提交 `dbb98b9f38`；仍在 `codex/team-scheduler-wait`，main 不变，无推送。

## 范围

这批只补第二批开头的单成员停止、轻量时间线。任务合同、结构化结果、隔离写入和阶段二预设不在本批范围。复用现有 AbortController、OMP Semaphore、原生 runner 清理、SQLite 和现有 TUI 数据面板，不引入依赖或另一套团队运行时。回退点为 `dbb98b9f38`，不得通过 reset/clean 丢弃工作。

## 行为合同

- `cancelMember(actor, id)` 停止所选成员及其后代。root 可选当前组任一成员；coordinator 只可选自己的严格后代；其他角色拒绝。身份仍由宿主绑定，不新增权限字段。显式 ID，不做有歧义的前缀匹配。
- 先标记取消并阻止后代再分派，再撤销选中成员的 Semaphore 候票/在途请求，等选中运行清理完成后返回。兄弟成员、根会话、独立案件操作及组预算不取消、不重置。已完成报告、阶段发现、用量和未决案件保留；停止不意味着已解决争议。
- 取消幂等；重叠的父子取消不重复通知、不死锁。存活父任务收到后代取消结果并可继续；整组停止、关闭、旧目标替换、默认/指定等待也必须看见正在清理的单成员停止，不提前关闭数据库或跨组唤醒。
- 人命令 `/team stop <ID>`；无 ID 保持整组停止。模型工具 `team_cancel({id})` 只给 root/coordinator；关闭协作隐藏此委派工具，子角色不因全局工具恢复获得它。
- 时间线由 `putMember` 同步事务保存状态转换，表 `member_events` 与成员记录同一个 SQLite；不保存正文/凭据。已有版本使用 CREATE IF NOT EXISTS 补表；旧记录不虚构历史，重开后不自动重放。
- 当前运行 phase 为 starting/working/cleaning；以原生 beforeModelCall 和 finally 的实际观察点标记，不承诺精确 provider/网络时间。停止中的成员仍显示清理/运行状态；完整执行时间含清理。
- `timeline(actor, id?, eventCursor?)` 返回当前组成员简况、最近 50 条事件和事件游标；显式游标则向后分页。省略游标时只展示最新事件；输出说明更早事件被截断。单成员 ID 和组均需验证。模型复用 `team_read({timeline:true,id?,eventCursor?})`，不混用 inbox 数字游标；人使用 `/team timeline [ID]`。查询不调用模型。

## 实施步骤

- [x] 1. 在真实 SQLite/受控 runner 中先写停止回归，观察缺失 API 导致失败；实现每成员候票取消、停止合并、父任务通知和默认/指定等待兼容。验证不等慢兄弟、后代封口、重叠停止、关闭清理与预算保留。
- [x] 2. 先写时间线持久化/分页/旧库兼容和清理阶段回归；在现有 store、controller、nativeRunner 增加有界状态事件，保留旧回调兼容。
- [x] 3. 接工具、TUI、帮助和静态提示，验证真实宿主的单成员取消/角色范围/关闭隐藏、只读查询不增加模型请求；已有争议门禁持续生效。
- [x] 4. 独立审查并修复，运行产品完整测试和 check；更新说明、handoff 与验证记录。本次提交请求用于保存第一批成果，本批完工先保留工作区，不自动推送。

最终结果：378 pass、6 skip、0 fail，2077 断言、45 个文件；包内 check 与独立规格/质量审查通过。3 项审查发现已修复并复查：预算先取消后仍需等待清理、最终通知附近再次停止导致重复通知、取消后的迟到门禁错误预留预算。通知与收据用同一 SQLite 事务保存。完整结果及源码 SHA256 见 [验证记录](../../verification/team-cancel-timeline-2026-10-19.json)。本批留在未提交工作区。

## 检查命令

```sh
bun test test/collaboration-cancel.test.ts test/collaboration-timeline.test.ts
bun test test/collaboration-scheduling.test.ts test/collaboration-wait.test.ts test/collaboration.test.ts
bun run check
bun test test
```

命令在 `packages/workflow-agent` 执行，模型/原生测试使用临时 PI 配置和 localhost。取消用门闩控制清理先后，不以运行速度断言代替正确性；没有真实服务效率验收或人工 TUI 验收。
