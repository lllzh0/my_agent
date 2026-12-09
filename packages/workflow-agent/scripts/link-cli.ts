#!/usr/bin/env bun
/**
 * `bun run z9t:link` — install the `z9t` command into Bun's global bin so it
 * runs like any other agent CLI (`z9t --help`, `z9t --demo`, `z9t --gui`).
 *
 * Installs generated shims rather than a symlink: the shims start the
 * checked-out source launcher and keep the caller's working directory, so
 * `z9t` uses the directory it was run from. Re-run this script after moving the
 * checkout; `--uninstall` removes the shims again.
 *
 * Usage:
 *   bun run z9t:link                 install or refresh the shims
 *   bun run z9t:link --uninstall     remove shims created by this script
 *   bun run z9t:link --force         overwrite files not created by z9t:link
 *   bun run z9t:link --dir <path>    install into <path> instead of Bun's global bin
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installCliShims, isOnPath, launcherPath, uninstallCliShims } from "../src/distribution/cli-shim";

const repoRoot = path.resolve(import.meta.dir, "../../..");

const USAGE = `z9t:link — 把 z9t 安装为全局命令

用法：
  bun run z9t:link                 安装或刷新 bash / PowerShell 命令
  bun run z9t:link --uninstall     移除本脚本生成的命令
  bun run z9t:link --force         覆盖不是本脚本生成的重名文件
  bun run z9t:link --dir <目录>    安装到指定目录（默认 Bun 全局 bin）
`;

function resolveGlobalBinDir(): string {
	try {
		const proc = Bun.spawnSync(["bun", "pm", "-g", "bin"], { stdout: "pipe", stderr: "ignore" });
		if (proc.exitCode === 0) {
			const output = Buffer.from(proc.stdout).toString().trim();
			if (output) return output;
		}
	} catch {
		// Fall through to the default location below.
	}
	return path.join(process.env.BUN_INSTALL ?? path.join(os.homedir(), ".bun"), "bin");
}

function fail(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(USAGE);
		return;
	}
	const known = new Set(["--uninstall", "--force", "--dir"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--dir") {
			index += 1;
			continue;
		}
		if (!known.has(arg)) fail(`未知参数：${arg}\n\n${USAGE}`);
	}
	const dirIndex = argv.indexOf("--dir");
	const explicitDir = dirIndex >= 0 ? argv[dirIndex + 1] : undefined;
	if (dirIndex >= 0 && (!explicitDir || explicitDir.startsWith("--"))) fail(`--dir 需要一个目录参数\n\n${USAGE}`);

	const binDir = explicitDir ? path.resolve(explicitDir) : path.resolve(resolveGlobalBinDir());
	const uninstall = argv.includes("--uninstall");
	const force = argv.includes("--force");

	if (!fs.existsSync(launcherPath(repoRoot))) fail(`找不到 launcher：${launcherPath(repoRoot)}`);

	if (uninstall) {
		const result = await uninstallCliShims({ repoRoot, binDir });
		for (const file of result.removed) process.stdout.write(`已移除 ${file}\n`);
		for (const file of result.skipped) process.stdout.write(`跳过 ${file}（不是 z9t:link 生成的文件）\n`);
		if (result.removed.length === 0) process.stdout.write(`没有需要移除的 z9t 命令（${binDir}）。\n`);
		return;
	}

	if (!fs.existsSync(path.join(repoRoot, "node_modules"))) {
		process.stdout.write(
			`警告：${repoRoot} 尚未准备（缺 node_modules）。先运行 bun run z9t:prepare，否则 z9t 启动时会提示依赖缺失。\n`,
		);
	}

	for (const file of await installCliShims({ repoRoot, binDir, force })) {
		const label = file.status === "created" ? "已创建" : file.status === "updated" ? "已更新" : "未变化";
		process.stdout.write(`${label} ${file.path}\n`);
	}

	if (isOnPath(binDir, process.env.PATH)) {
		process.stdout.write(
			`\n安装完成。在任意目录运行：\n  z9t --help\n  z9t --demo          终端离线试用\n  z9t --gui --demo    浏览器工作台离线试用\n`,
		);
		return;
	}
	process.stdout.write(`\n安装完成，但 ${binDir} 不在 PATH 中。把该目录加入 PATH 后即可在任意目录运行 z9t。\n`);
}

main().catch(error => {
	fail(error instanceof Error ? error.message : String(error));
});
