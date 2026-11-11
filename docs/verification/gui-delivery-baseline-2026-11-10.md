# GUI 源码交付与 Windows 回归基线（2026-11-10）

后续状态：本批已提交为 `67e87d2ea3`。下文保留修复前的 PDF/搜索失败与当时待办；随后这两项已定向修复，当前结果与剩余边界见 [PDF 与搜索验收](windows-pdf-search-2026-11-10.md)。

基线 `76c897b722`，Windows x64 / Bun 1.3.14 / OMP 18.10.3。用户批准的范围为锁文件与准备流程、Windows 回归基线和相关文档同步；不包含新的 GUI 功能、Git 提交/推送、系统 ACL 修改或付费模型请求。全程未读取真实 env.local。

## 本批改动

- `bun.lock` 补齐 `workflow-web`、`workflow-ui-protocol` workspace 及产品的协议包依赖。除两个 workspace 外没有新增或升级第三方包；原 Windows 沙箱与 node-forge 锁记录仅重新排序。
- `agent:prepare` 在冻结安装时包括工作台，工具视图生成后构建 HTML/JS/CSS；构建失败向上传播，不返回“准备完成”。Win/Mac 共用代码，仍安装同版本官方 native，不编译 Rust。
- `nativeTar()` 在 Windows 固定发现 `%SystemRoot%/System32/tar.exe`，Mac 保持 `/usr/bin/tar`。旧代码 `Bun.which('tar.exe')` 在 Git Bash 的 PATH 下选中 GNU tar，Windows 盘符被当成远程地址，报 `Cannot connect to E: resolve failed`。这属于产品准备缺陷，不是可忽略的测试环境问题。
- SQLite 测试在删除临时目录前关闭 `ChangeJournal`；权限取消在 reviewer 真正开始后显式 abort；MCP 取消在服务端实际收到调用后 abort，保留不重放/连接关闭断言。没有放宽产品策略、超时或断言，没有新增平台 skip。

## 干净源码交付验收

使用 `git archive 76c897b722` 导出独立源码目录，覆盖本批锁文件及两个准备实现文件；起初没有自己的 `node_modules`、GUI `dist` 或原生组件，没有复制主目录依赖或手动补 workspace junction：

`E:\myagent\.verification-tools\gui-delivery-2026-11-10\clean-source`

| 检查 | 实际结果 |
| --- | --- |
| 修复前冻结安装 | `lockfile had changes, but lockfile is frozen`，退出 1 |
| 同步锁文件后的独立安装 | 冻结安装成功，191 packages installed；无需手动链接 GUI workspace |
| 完整 `agent:prepare` | 退出 0；检查 625 个锁定包，工具视图生成、GUI 构建、官方 native 18.10.3 安装和加载均成功 |
| 构建失败传播 | 在独立夹具的 HTML 引入不存在的模块，prepare 在 GUI 构建阶段退出 1，未打印“源码准备完成”、未继续 native 阶段；已恢复原 HTML 并重建工作台 |
| 构建产物 | `index.html` 487 bytes、JS 27.50 KB、CSS 8.27 KB，准备前无 dist，准备后由工作台构建生成 |
| 从该目录启动真实 worker + 离线 demo + headless Edge | E2E **23 pass / 1 skip / 0 fail**，63.575 秒，`ok: true` |
| WebSocket 协议覆盖 | 会话、新建/切换、主回答/停止、重连/去重、项目与草稿、侧聊、控制租约 |
| 浏览器覆盖 | 票据认证、发送消息并收到回复、1440/1024/768 无横向溢出、明暗切换及截图；不把协议腿等同于浏览器逐项点击验收 |

第一次安装报 `Fail extracting tarball for "onnxruntime-web"` 后未正常结束，已终止本次安装进程树；原锁文件原版本重试，85.46 秒安装成功，再运行完整 prepare 成功。没有清缓存、删包、略过 optional 依赖或把初次失败隐去；本次未证明提取失败的根因，不能据此保证所有网络/缓存状态下首次安装都成功。

E2E 的工具审批/拒绝 **skip**：离线模型不产生工具调用。它不证明真实模型工具审批、系统隔离、人工 IME/焦点接受或 Mac 实机通过。此前真实模型审批证据仍见 [GUI 原记录](local-gui-2026-11-09.md)。

## 本轮自动检查

| 命令/范围 | 结果 |
| --- | --- |
| `distribution.test.ts --timeout 30000` 修复前 → 修复后 | **0 pass / 5 fail → 5 pass / 0 fail**，14 断言；均使用实际归档，未 mock tar |
| `permissions` + `core` + `temporary-mcp`，`--timeout 30000` | **30 pass / 0 fail**，84 断言；权限取消文件可以完整结束 |
| GUI/控制/项目 15 文件，`--timeout 30000` | **112 pass / 0 fail**，384 断言 |
| 协议包 | **17 pass / 0 fail**，54 断言 |
| 前端包 | **15 pass / 0 fail**，51 断言；以上三组共 144 pass，无重叠 |
| `windows-processes` + `windows-sandbox`，`--timeout 360000` | **7 pass / 2 skip / 0 fail**，28 断言；skip 是真实隔离开关/未 provisioning 分支，本轮没有修改 skip 条件 |
| `workflow-agent`、协议、前端三包 check | 退出 0；产品 check 保留既有 `mcp.test.ts:231` 的模板字符串 lint warning，没有宣称零 warning |
| 独立源码工作台 build / E2E | 随上述完整准备和浏览器验收通过 |

全量历史、定向、E2E 的单位与覆盖不同，不累加成一个“总通过数”。本轮没有重新运行需数小时的完整 80 文件产品套件，也没有宣称完整 Windows 全量转绿。

## Windows 剩余问题的重新分类

旧 GUI 全量记录约 602 pass、23 个失败、1 个挂起。基线 A/B 相同只说明不是 GUI 新引入，不能证明产品可用或全为环境问题。本轮原日志与复现分别如下：

| 范围 | 证据与结论 | 本批处理 |
| --- | --- | --- |
| 原生准备 5 fail | PATH 中 GNU tar 将 `E:` 当远程主机 | 产品缺陷已修，5 项转绿；干净目录实际准备通过 |
| core 2 fail | 最后清理目录 EBUSY；SQLite journal 未关闭 | 夹具生命周期修正，core 7 pass，断言保留 |
| permissions 挂起 | 原取消用例限时复现仍不能结束；原依赖 20ms timer 的异步断言存在问题 | 等 reviewer 开始后直接取消，整文件通过；未修改通用 untilAborted，未声称修复 Bun 引擎 |
| temporary-mcp 1 fail | 30ms 截止可能早于真正的外部调用，原断言却要求已调用三次 | 改为服务端收到慢调用后取消，12 项全过，仍检查调用次数与连接关闭 |
| model-trace-store / source-import / source-reading 的 5s 超时 | 使用 360s 测试预算后，大量落盘/持久化用例通过；retention 8.69s、1000 次 capture 18.08s | 记录有限的基线命令；没有把产品超时一并增加 |
| research / source-reading PDF 各 1 fail | `standardFontDataUrl` 使用 Windows 反斜杠结尾，pdfjs 报 `must include trailing slash`；本轮相关 5 文件为 28 pass / 4 fail，其中另两项是已修的 core 清理 | **仍存在的产品缺陷**，另列修复；不是“无须处理的环境差异” |
| processes 的 POSIX 用例 | PowerShell 下执行 printf、POSIX 后台/setsid/负进程组 PID 的断言不适配；本轮 search+processes 为 24 pass / 6 fail | 后续补跨平台夹具；已有 Windows 原生生命周期专项本轮通过，不能代替所有 POSIX 用例 |
| search | Windows 上 chmod(0) 不等价于 POSIX 拒绝读取；620 文件搜索空闲单跑 **1 pass / 0 fail，38.871s**（测试预算 90s） | 权限夹具与搜索性能分别待处理，不能仅加测试超时便宣称性能合格 |
| commands 2 fail | 旧全量日志的 chmod mode 和 20ms handler 预算问题 | 本轮未修改此文件，未重新运行其长时 host 套件；保留待办，不标为已修 |
| p0-integration grep | 本轮同样 620 文件的本地受控 host 探针，进程退出 0，但 grep 结果 `isError: true`，正文为 `Aborted: The operation timed out.`；总耗时 72.441s 含 SDK 冷启动 | **真实产品工具链仍会超时**，不能用直接 Search 的较长测试预算通过代替产品可用性；与 PDF 一起列为下批优先修复 |

## 复现入口与本地证据

日志、E2E JSON/截图及受控探针位于 `E:\myagent\.verification-tools\gui-delivery-2026-11-10\`，均留在本机验证目录，不包含真实模型凭据。主要文件：`lock-update.log`、`distribution-red.log`、`distribution-green.log`、`fixtures-green-2.log`、`remaining-red.log`、`search-processes-baseline.log`、`search-idle.log`、`p0-search-probe.json`、`clean-prepare.log`、`clean-install-retry.log`、`clean-prepare-green.log`、`clean-gui-e2e.{log,json}`、`build-failure.log`、`build-restored.log`、`gui-fast.log`、`protocol.log`、`web.log`、`windows-targeted.log`。

## 差异复核

独立只读复核：Critical 0 / Important 0 / Minor 1。唯一 Minor 为将 WebSocket 协议覆盖写成浏览器覆盖，已在上表拆开，更正证据口径；没有因此修改产品行为。

改动范围为两处准备实现、三处测试夹具、锁文件和对应文档。通用 staged-refactor 的 5 文件/200 行预算会因本批跨文档同步报警，不能称其通过；按已授权三项交付范围重新限定为总计 18 文件/450 行（产品+测试最多 80 行、锁文件最多 50 行），包含未跟踪文档完整检查。没有修改 PDF、Search、命令执行或系统隔离实现。

最终范围工具对本页有一项误报：它只按前 8192 bytes 判断 UTF-8，恰好截断一个中文字符而判为 binary。完整 UTF-8 解码与 Git `--no-index --numstat` 均确认本页是文本，已按 Git 行数补齐范围核对；没有修改本页编码、删除/排除未跟踪文件或宣称该自动警告消失。产品+测试实际 50 行、锁文件 37 行，16 个文件总量低于本批 450 行预算。`git diff --check` 通过。

从仓库根准备并离线体验：

```sh
bun --no-env-file run agent:prepare
bun --no-env-file packages/workflow-agent/src/launcher.ts --gui --demo
```

测试从 `packages/workflow-agent` 执行，示例：

```sh
bun --no-env-file test --timeout 30000 ./test/distribution.test.ts
bun --no-env-file test --timeout 30000 ./test/permissions.test.ts ./test/core.test.ts ./test/temporary-mcp.test.ts
bun --no-env-file test --timeout 90000 ./test/search.test.ts --test-name-pattern unique
bun --no-env-file test --timeout 360000 ./test/windows-processes.test.ts ./test/windows-sandbox.test.ts
```

浏览器 E2E 从仓库根执行，可通过 `MY_AGENT_TEST_BROWSER` 指向本机 Edge/Chromium，并使用 `--report` 保存 JSON。该脚本固定离线模型，不需要 API key：

```sh
bun --no-env-file packages/workflow-agent/scripts/gui-e2e.ts --report /绝对路径/gui-e2e.json
```

## 未覆盖与后续

- 目前仍有上述 Windows 产品缺陷和夹具问题；先处理 PDF 路径与搜索，再完成统一跨平台命令/权限测试。
- Mac 本批准备/GUI 实机、Windows GUI 隔离全流程、人工 IME/焦点/草稿竞态、DOM 与快照并发压力尚未验收。
- 本轮独立目录安装不修复主目录既有 helper 标签。依赖重装后 Low 继承风险、隔离 stdio MCP、长期/断网/限流另列；没有自动关闭隔离或修改系统权限。
- 本批完成时，任务只能关联整个会话。11-11 已加入手动收录不连续消息的功能，Windows 实机待复验。预设 GUI 交接、worker 自动恢复及桌面封装仍待开发。 [任务片段验收](gui-task-fragments-2026-11-11.md)
