# FinanceBench 真实研究验收

2026-11-14，macOS，My Agent `1c24a0c8ce`。通过产品 `--gui` 的本地消息接口发起任务，使用 OpenCode Go 的 DeepSeek V4.1 Flash（high）和 Exa 搜索。每轮使用独立的配置、会话和工作区。测试执行者提供题目、PDF、取证要求和预设的备用网页，未提供题库答案。Exa 搜索与报告写入按手动权限逐项批准，报告均由模型生成。题号为 `financebench_id_00438` 和 `financebench_id_00552`。[题库固定版本](https://github.com/patronus-ai/financebench/blob/cc39aeb4afdf33909ee1412188bf89035950c2eb/data/financebench_open_source.jsonl)

## 微软 FY2023 债务对照题

通过独立复核。My Agent 使用 Exa 找到微软投资者关系站的资产负债表，实际读取 HTML 正文，在本地 PDF 第 2 页交叉核对两年的四个数值，并用第 3 页债务附注确认合计。按流动与非流动长期借款合计，FY2023 年末为 47,237 百万美元，FY2022 年末为 49,781 百万美元，减少 2,544 百万美元。书面报告标明了两份来源的编号、页码或表内位置以及未读范围。底层记录显示本地摘录提取 3/3 页，网页提取 2,291 字符，两者均未触发截断。该轮约 44 秒，7 次真实模型请求均返回 HTTP 200，一次写入生成报告。[微软资产负债表](https://www.microsoft.com/en-us/investor/earnings/fy-2023-q4/balance-sheets)

题库原始 PDF 链接返回 403，首个下载的镜像副本实际为 FY2014 年报，My Agent 从封面识别出年份不符，仅用已读的官方 HTML 回答。改用微软官方下载中心的 FY2023 10-K Word 文件后，转换所得完整 PDF 为 7,660,299 字节，`read_document` 按产品的 5 MB 上限拒绝。测试执行者核对年份与表格后，抽取转换版第 1、57、79 页作为对照题输入（封面、资产负债表、债务附注），保存为 289,974 字节的 PDF。摘录 SHA-256 为 `a05172e5408b2a2eff62a6af5c5caf0907510cf447c7baaff9f20839356ebd53`。[微软官方下载中心](https://www.microsoft.com/investor/reports/ar23/download-center/)

## Adobe FY2022 营业利润率题

核心答案正确。My Agent 读取本地 10-K 的 99/99 页，未截断。第 54 页合并利润表列示 FY2022 营业利润/总营收为 6,098/17,606 百万美元（34.64%），FY2021 为 5,802/15,785 百万美元（36.76%）。按原始金额计算，降幅约 2.12 个百分点。FinanceBench 列出的 2.2 个百分点与先将两个比例各自舍入到一位小数再相减的结果一致，其计算说明还误用了订阅营收。本次以原表总营收复核。[Adobe 10-K](https://www.adobe.com/content/dam/cc/en/investor-relations/pdfs/ADBE-10K-FY22-FINAL.pdf) · [SEC 原始申报](https://www.sec.gov/Archives/edgar/data/796343/000079634323000007/adbe-20221202.htm)

首轮用 Adobe 官方在线公告 PDF 交叉核对，报告补齐页码后仍留有一处将 `17,606 百万美元` 写成 `17.61 亿美元` 的错误。普通写入和编辑请求被拒绝后，模型在聊天回复里纠正为约 176.1 亿美元。第二轮报告修正了金额写法并记录缺失来源。SEC 公告和 10-K 的 HTML 抓取返回 403，Adobe 新闻 HTML 含日期和 PDF 入口。模型改用 SEC 的公开财报数据接口核对了四个金额，并在报告中明确说明 HTML 仅用于日期核对。本题的 HTML 金额交叉核对仍未通过。[Adobe 新闻页](https://news.adobe.com/news/news-details/2022/adobe-reports-record-q4-and-fiscal-2022-revenue) · [SEC 营业利润](https://data.sec.gov/api/xbrl/companyconcept/CIK0000796343/us-gaap/OperatingIncomeLoss.json) · [SEC 营收](https://data.sec.gov/api/xbrl/companyconcept/CIK0000796343/us-gaap/Revenues.json)

Adobe 前两轮分别耗时约 186 秒、348 秒。两轮均收到运行完成事件并生成报告，但 `chat.submit` 的命令回执为失败，当时的记录只保留了成功标记。后续以持续输出的本地模型复现，确认旧版回执等待完整模型回合，可能超过工作进程的 120 秒等待上限。修复后回执在准备完成、回合启动时返回，回复和失败继续通过运行事件报告。

修复后短化重复网页尝试，再用真实模型运行同一 Adobe 题。发送后约 0.08 秒收到成功回执，约 137.21 秒收到完成事件并生成报告，11 次模型请求均为 HTTP 200；报告仍如实列出 SEC HTML 的 403。macOS Edge 端到端回归也确认，长回答仍在输出时已清除发送草稿，停止与刷新后仍能看到已输出正文。修复后的真实运行证据在 `/tmp/my-agent-research-run-g5irlr`。

## 本地复查

模型原始报告与运行记录在 `/tmp/my-agent-research-run-T8r1RT`（Adobe 首轮）、`/tmp/my-agent-research-run-t8ODEK`（Adobe 复测）和 `/tmp/my-agent-research-run-fxmKYY`（微软摘录对照）。各目录下的 `workspace/research-report.md` 与 `run.json` 分别为报告和执行摘要，`home/state` 保留实际获取来源的记录。临时目录可能由系统清理。本轮覆盖真实模型、Exa 搜索、HTML/PDF 取证、引用和权限，用户接受及 Windows 上的同一流程仍待验证。
