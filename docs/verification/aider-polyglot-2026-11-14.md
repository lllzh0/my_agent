# Aider Polyglot 外部基准首轮跑分（2026-11-14）

Windows x64 实机 / Bun 1.3.14 / My Agent `win` 分支（`afd01ba70f`）。数据集 [Aider-AI/polyglot-benchmark](https://github.com/Aider-AI/polyglot-benchmark) `7e0611e`（2024-12-22，6 语言 225 题）。模型 OpenCode Go `deepseek-v4.1-flash`，思考强度 `defaultThinkingLevel=max`，权限 `--permissions full`。用户明确授权读取 `env.local` 的真实凭据；key 经环境变量注入、不落盘不写入文档。原始数据集、跑分器与全部结果在 `D:\bench-aider\`（仓库外）。

## 环境与工具

- 本机工具链只具备 Python 3.14.6 + pytest 9.1.1 与 Node 24.18.0：本批覆盖 **python（34 题）+ javascript（49 题）**；go/rust/cpp/java 缺工具链未跑。
- 跑分器 `run-bench.ts`（[副本见 assets](assets/aider-polyglot-run-bench.ts)）复刻 [aider benchmark.py](https://github.com/Aider-AI/aider/blob/main/benchmark/benchmark.py) 语义：每题从原始数据集复制工作目录并恢复 solution 文件；提示词 = `.docs/{introduction,instructions,instructions.append}.md` + aider 原版 instructions addendum；最多 2 次尝试，失败轮恢复原始测试文件后重跑测试并把失败输出按 aider `test_failures` 模板反馈；测试文件防作弊回拷；JS 49 题 devDependencies 完全一致，使用单份 `node_modules` junction；测试命令 python `pytest`、javascript `npm run test`（jest），`xtest(` 替换为 `test(`，测试超时 180s。
- agent 驱动：产品 print 模式（`--print --prompt`，stdout 流式文本），每题独立 `--cwd` 与会话，agent 超时 900s。
- 判分即官方语义：测试进程退出码 0 为该轮通过，`pass@1` = 首轮结果，`pass@2` = 末轮结果。

## 结果

| 指标 | 数值 |
| --- | --- |
| 题量 | 83（python 34 + javascript 49） |
| **pass@1** | **83/83 = 100.0%** |
| pass@2 | 83/83 = 100.0% |
| 重试触发 | 0 |
| 平均 agent 时长 | 97.2 s/题；总计 134 分钟 |
| 墙钟（4 并发） | 约 50 分钟 |
| 模型请求 | 907 次，0 超时 / 0 错误退出 |

[summary.json](assets/aider-polyglot-summary.json) 与每题 `.results.json`、agent 日志、测试输出（`D:\bench-aider\runs\full-py-js\`）留档可复核。

## 过程记录

- 冒烟：`phone-number` 单题端到端，pytest 21/21 通过；agent 自行运行了测试并如实报告了 `python -m unittest` 在该 shell 的退出码异常（非实现缺陷）。
- 管道验证：6 题（全 javascript）6/6 通过，期间修正 runner 的 `--limit` 截断为跨语言轮转交错。
- 全量：83 题 4 并发，约 50 分钟完成。

## 边界与解读

1. **不可与 [aider 官方排行榜](https://aider.chat/docs/leaderboards) 对比**：排行榜跑全部 5 语言 225 题、单轮非 agentic diff 格式，其失分大量来自编辑格式解析；本产品为 agentic 全工具循环，规避了该失败面。两者测量对象不同。
2. **python+js 子集对该模型+harness 已饱和**：0 重试说明无区分度；34+49 题不含 rust/cpp/go/java 的工具链摩擦，也不含足够难度的题（本批最难题亦一次通过）。
3. 成本：产品会话文件无 per-request usage，精确数字以 OpenCode Go 后台为准；按列表价粗估为个位数美元量级。
4. 真实 key 仅经环境变量注入子进程；文档与提交不含任何凭据。

## 下一步（外部基准路线）

1. Terminal-Bench 2.0（89 题）：需先装 Docker Desktop（系统级安装，单独授权）；估算 4 并发 4–7 小时全量出分。
2. SWE-bench Verified 先跑固定随机 100 题子集（4 并发约 3–6 小时），镜像磁盘 30–80GB；站稳后决定是否扩全集（1–1.5 天）。
3. go/rust/cpp/java 需装对应工具链（Mac 具备完整 Rust 工具链）或迁移 Linux 环境跑全集。
4. 补充 per-request token/成本统计（print 模式输出不含 usage；可经会话/trace 层补齐）。
