# Windows 锁文件与工作目录修复验收

日期：2026-10-30。基线 `08e90726d8`，Windows x64 / Bun 1.3.14 / OMP 18.10.3，原生沙箱依赖仍为 0.0.81。用户已授权修复并测试；本轮没有读取真实密钥、发起模型调用、提交或推送。

## 根因与最小修复

`E:\myagent` 上存在可继承的 Low Mandatory Level 标签，产品依赖中的 `srt-win.exe` 因而继承 Low。原生子进程虽然持有管理员身份，完整性仍为 `S-1-16-4096`；初始化锁文件未显式降低标签，按 Medium 保护。强制完整性检查先于普通 DACL，Low 进程不能向 Medium 文件写入，因此管理员终端也会得到错误 5。

对照实验使用字节一致、未继承 Low 的二进制：进程为 High，完全相同的 `CreateFileW` 参数成功，`NtCreateFile` 从 `0xC0000022` 变为 0，正常恢复退出 0。根目录 Low 标签最初由谁设置尚未追溯，不据此归因于产品。参见 [Microsoft MIC 说明](https://learn.microsoft.com/en-us/windows/win32/secauthz/mandatory-integrity-control)。

授权后仅执行单文件修正：

```powershell
icacls 'E:\myagent\my_agent\node_modules\@my-agent\windows-sandbox\vendor\srt-win\x64\srt-win.exe' /setintegritylevel M
```

查询显示该文件为显式 Medium，原路径 `acl recover` 成功退出 0，报告回收 0 个死 broker / 0 个孤立 ACE。产品路径通过现有依赖链接指向 `.verification-tools/node_modules` 中的同一文件；没有修改二进制字节、锁文件或状态库的保护，没有递归修改目录权限、强制恢复、重装沙箱或选择 full。

## PowerShell 工作目录

锁文件恢复后，原路径真实测试复现第二个问题：进程实际目录是工作区，PowerShell 的位置却为 `C:\`，从它启动的原生程序也转到 `C:\`。工作区位于私有祖先目录下时，PowerShell 5.1 的 `NormalizeRelativePath` 读取祖先信息会失败；普通及 provider-qualified `Set-Location` 均复现 `UnauthorizedAccessException`。

共享 `commandScript` 的 Windows 分支现在先把位置对齐到进程目录；仅遇到该权限异常时，创建根为当前工作区的进程内 `MyAgentWorkspace` PowerShell 盘符并进入它。没有持久映射盘符或增加祖先目录读取权限。原生程序仍收到真实文件系统目录；`Get-Location` 在回退时可能显示虚拟盘符，真实路径可从 `(Get-Location).ProviderPath` 取得。macOS 分支未改，本轮未做 Mac 实机复验。

## 验证

新增普通宿主回归先检查位置再允许写入，明确制造 PowerShell 位置与进程目录不同的条件，覆盖中文、空格、单引号及方括号目录。修复前以 `WORKSPACE_MISMATCH` 失败，修复后通过。真实隔离测试增加落盘位置和原生程序 cwd 断言；夹具显式使用 UTF-8，避免把 PowerShell 5.1 默认 ANSI 文件按 UTF-8 读取误判为隔离失败。

| 检查 | 结果 |
| --- | --- |
| 新工作目录回归 | 修复前 0 pass / 1 fail，修复后 1 pass / 0 fail，4 断言 |
| Windows 进程、隔离初始化取消、共享命令结果 | 11 pass / 0 fail，75 断言，3 文件，54.11 秒 |
| 原路径真实 Windows 隔离专项 | 1 pass / 0 fail / 3 filtered，30 断言，127.86 秒 |
| Windows 本地 MCP 隔离拒绝 / 显式 full MCP 兼容清理 | 2 pass / 0 fail / 2 filtered，8 断言，5.81 秒；full 用例不计为隔离成功 |
| 产品 oxlint / oxfmt / tsgo | 全部通过，退出 0 |

新回归包含在 11 项分组中，不重复累加。真实隔离通过工作区相对写入及宿主落盘检查、原生程序工作目录、`.env` / `env.local` 及产品/宿主私有文件拒读、工作区外写入拒绝、Git 元数据不变、原生 TCP 被拒绝及 HTTP 代理返回 403。网络检查使用受控服务，没有模型请求。

从 `packages/workflow-agent/test` 运行：

```powershell
bun test --no-env-file ./windows-processes.test.ts ./windows-sandbox-lifecycle.test.ts ./command-result.test.ts
$env:MY_AGENT_WINDOWS_SANDBOX_TEST = '1'
bun test --no-env-file ./windows-sandbox.test.ts --test-name-pattern 'real Windows isolation'
bun test --no-env-file ./windows-sandbox.test.ts --test-name-pattern 'Windows local MCP|explicit full-access Windows MCP'
Remove-Item Env:\MY_AGENT_WINDOWS_SANDBOX_TEST
```

从仓库根目录运行静态检查：

```powershell
bun --no-env-file run --cwd packages/workflow-agent check
```

真实隔离专项没有使用诊断 preload、替代二进制或 full；独立 full MCP 兼容用例只验证其显式权限路径。日志位于本机 `E:/myagent/.verification-tools/windows-acl-2026-10-30/`：`product-baseline-isolation.log`、`cwd-regression-before.log`、`cwd-regression-after.log`、`windows-focused.log`、`product-isolation-final.log`、`windows-mcp-boundaries.log`、`product-check.log`。此前对照实验及探针也保留在该目录，不能与本轮原路径验收混算。

## 剩余边界

这是当前机器的单文件环境修复，标签不由 Git 保存；在继承 Low 的目录重新安装依赖，可能再次得到 Low helper，需重新检查，prepare 不会自动改系统权限。完整 Windows 产品回归、新临时资源功能的 Windows 实机验收、arm64、隔离 stdio MCP、长期运行及人工整体接受仍未完成。上游 alpha 的匿名令牌 loopback 等既有安全边界没有因本次通过而消失。

本轮生产变更为 1 个文件，回归为 2 个文件；相关文档更新独立计数。既有未跟踪 GUI demo/design 文件未修改，不纳入本轮实现结论。

范围检查按默认 live 模式包含全部已跟踪差异和未跟踪文件；默认 local-fix（2 文件 / 80 行）检查退出 2，包含既有 GUI 草稿的大量内容及一份无法判定 UTF-8 行数的 README，本轮相关文档数量也超出该默认文件预算。不将其声称为门禁通过。实际实现清单为上述 1 个生产文件、2 个回归文件（合计 55 行增删）及相关说明；未重写、删除或格式化 GUI 草稿。
