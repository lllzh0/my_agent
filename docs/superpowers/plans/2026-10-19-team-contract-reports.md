# 协作任务约定与结构化结果

状态：本批实现、独立审查和离线验证完成，真实模型及人工验收单列。延续用户已批准的协作优化路线；协作分支 `codex/team-scheduler-wait`，main 不变。本批不提交、不推送，保留上一批停止/时间线的未提交改动。

## 目标与边界

让独立成员明确范围、交付物和停止条件；让主会话区分成员自报的结论、证据、检查和未完成项。复用 OMP `buildOutputValidator`，不增加依赖，不接入原生 yield 的补格式重试。成员 ID 继续作为这次分派的唯一 ID；根 todo 是整体计划，不因成员报告自动完成。不实现共享抢单、任务依赖、并行写入或阶段二预设。

## 行为约定

- `team_spawn` 可选 `contract:{scope:string[],deliverable:string,stopWhen:string}`。三项同时提供，严格限制长度、数量、空白与额外字段；入队前验证并保存独立快照。没有 contract 的旧调用继续返回自由文本。
- 有 contract 的成员在原有会话中返回一个 JSON 对象：outcome（complete/partial/blocked）、summary、evidence（reference/finding）、checks（description/result/reference?）、remaining。所有内容仍是模型自报；格式有效不表示内容已验证。
- 只在成员返回时本地校验一次。格式失败、未完成项、失败/未执行检查、成员预算不足、失败/取消、后代未结束均不能被当作完整交付。保留有限原文与诊断，不额外发请求修复格式。决策者保持现有案件协议。
- 元数据中的最新报告含轮次；重新入队和下一轮开始均清掉上轮报告/输出，待交付为 partial，防止把旧结论当本轮交付。包括手动跟进、未读消息和后代唤醒；组/成员预算与既有清理保证不变。原始成员对话仍由 OMP JSONL 保留，本批没有增加历轮报告分页。
- 保存原文最多 32000 字符，列表/等待/自动通知最多 4000；透传原生执行器先行截断和已知原长度，无长度证据则留空。已截断的尾段即使可解析也不能当作完整报告。报告摘要只给格式状态、outcome 和 summary，并标明省略 data；`team_read(id)` 或人命令 `/team report <ID>` 获取有界完整报告。查询和恢复不调用模型。
- 复用 SQLite JSON 记录，兼容无 contract/report 的旧记录；恢复不自动重放。

## 步骤和验收

- [x] 写控制器回归并观察失败：入队拒绝、独立范围快照、结果校验/部分结果、轮次切换、截断透明、重开保留、协调者自动通知。
- [x] 实现独立 reports 模块，接类型、控制器、工具与静态提示；不改原生执行策略。
- [x] 原生 localhost 宿主回归：工具 contract 到达成员，结构化结果可读取；缺格式不产生重试/额外请求；决策者/旧调用不受影响。
- [x] 独立审查、修复、包内 check 和完整测试；更新说明与验证记录。

最终结果：392 pass、6 skip、0 fail，2155 断言、47 个文件、227.39 秒；包内 check 与独立审查通过。两类 P2 已复现、修复并复查：入队后启动前仍携带旧轮报告；原生层截断被误当完整原文。追加回归覆盖三个重新入队入口、排队整组取消，以及截断后仍可解析的原生尾段。最终测试期间 150 个产品文件哈希不变；完整记录见 [验证记录](../../verification/team-contract-reports-2026-10-19.json)。格式验证和 localhost 执行链不代替真实模型质量、成本和人工终端验收。

检查在 `packages/workflow-agent` 运行：`bun test test/collaboration-reports.test.ts`、相关协作回归、`bun run check`、`bun test test`。用临时 PI 配置和 localhost；真实服务质量、效率与人工 TUI 体验单列未验证。上一批工作快照位于仓库外 artifacts/team-contract-baseline；回退只针对本批文件差异，不 reset/clean。
