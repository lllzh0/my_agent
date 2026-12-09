import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	installCliShims,
	isOnPath,
	launcherPath,
	renderCmdShim,
	renderPosixShim,
	SHIM_MARKER,
	shimFiles,
	uninstallCliShims,
} from "../src/distribution/cli-shim";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-link-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { force: true, recursive: true })));
});

// The POSIX contract is exercised for real when a POSIX shell is available
// (macOS/Linux CI, and Git Bash on Windows); the batch shim is covered below.
const sh = await findPosixShell();

describe("z9t:link shims", () => {
	test("renderPosixShim starts the checked-out launcher with the caller's arguments", async () => {
		const repoRoot = path.join(await makeTempDir(), "z9t repo");
		const shim = renderPosixShim(repoRoot);
		expect(shim).toContain(SHIM_MARKER);
		// Spaces in the checkout path must stay inside one shell word.
		expect(shim).toContain(`exec bun '${launcherPath(repoRoot).split(path.sep).join("/")}' "$@"`);
		expect(shim).not.toContain("\\");
	});

	test("renderCmdShim forwards arguments through PATHEXT discovery", async () => {
		const repoRoot = path.join(await makeTempDir(), "z9t cmd repo");
		const shim = renderCmdShim(repoRoot);
		expect(shim).toContain(SHIM_MARKER);
		expect(shim).toContain(`bun "${launcherPath(repoRoot)}" %*`);
		// cmd.exe parses CRLF line endings; a bare LF would merge lines into the command.
		expect(shim.split("\r\n").length).toBeGreaterThan(5);
		expect(shim.replaceAll("\r\n", "")).not.toContain("\n");
	});

	test("shimFiles installs the cmd shim only on Windows", async () => {
		const binDir = await makeTempDir();
		const repoRoot = await makeTempDir();
		expect(shimFiles({ binDir, platform: "linux", repoRoot }).map(file => path.basename(file.path))).toEqual(["z9t"]);
		expect(shimFiles({ binDir, platform: "darwin", repoRoot }).map(file => path.basename(file.path))).toEqual([
			"z9t",
		]);
		expect(shimFiles({ binDir, platform: "win32", repoRoot }).map(file => path.basename(file.path))).toEqual([
			"z9t",
			"z9t.cmd",
		]);
	});

	test("installCliShims is idempotent and keeps files it does not own", async () => {
		const binDir = await makeTempDir();
		const repoRoot = await makeTempDir();
		const first = await installCliShims({ binDir, platform: "linux", repoRoot });
		expect(first.map(result => result.status)).toEqual(["created"]);
		const second = await installCliShims({ binDir, platform: "linux", repoRoot });
		expect(second.map(result => result.status)).toEqual(["unchanged"]);

		// A z9t installed by another package manager must not be clobbered silently.
		await Bun.write(path.join(binDir, "z9t"), "foreign z9t\n");
		await expect(installCliShims({ binDir, platform: "linux", repoRoot })).rejects.toThrow(/--force/);
		expect(await Bun.file(path.join(binDir, "z9t")).text()).toBe("foreign z9t\n");

		const forced = await installCliShims({ binDir, force: true, platform: "linux", repoRoot });
		expect(forced.map(result => result.status)).toEqual(["updated"]);
		expect(await Bun.file(path.join(binDir, "z9t")).text()).toBe(renderPosixShim(repoRoot));
	});

	test("uninstallCliShims removes only generated shims", async () => {
		const binDir = await makeTempDir();
		const repoRoot = await makeTempDir();
		await installCliShims({ binDir, platform: "win32", repoRoot });
		const result = await uninstallCliShims({ binDir, platform: "win32", repoRoot });
		expect(result.removed.map(file => path.basename(file))).toEqual(["z9t", "z9t.cmd"]);
		expect(result.skipped).toEqual([]);
		expect(await Bun.file(path.join(binDir, "z9t")).exists()).toBe(false);

		// A foreign shim stays on disk and is reported instead of deleted.
		await Bun.write(path.join(binDir, "z9t"), "foreign z9t\n");
		const second = await uninstallCliShims({ binDir, platform: "win32", repoRoot });
		expect(second.removed).toEqual([]);
		expect(second.skipped.map(file => path.basename(file))).toEqual(["z9t"]);
		expect(await Bun.file(path.join(binDir, "z9t")).text()).toBe("foreign z9t\n");
	});

	test("isOnPath understands platform-specific separators and quoting", () => {
		expect(isOnPath("C:\\Users\\a\\.bun\\bin", "C:\\Windows;C:\\USERS\\A\\.BUN\\BIN\\;", "win32")).toBe(true);
		expect(isOnPath("C:\\Users\\a\\bin", '"C:\\Program Files\\Bun";C:\\Users\\a\\bin', "win32")).toBe(true);
		expect(isOnPath("C:\\Users\\a\\bin", "C:\\Windows;C:\\Users\\b\\bin", "win32")).toBe(false);
		expect(isOnPath("/usr/local/bin", "/usr/bin:/usr/local/bin:/bin", "linux")).toBe(true);
		expect(isOnPath("/usr/local/bin/", "/usr/bin:/usr/local/bin/", "darwin")).toBe(true);
		expect(isOnPath("/usr/local/bin", "/usr/bin:/bin", "linux")).toBe(false);
		expect(isOnPath("/usr/local/bin", undefined, "linux")).toBe(false);
	});

	// The POSIX shim must pass the resolved launcher path and the caller's
	// arguments through to bun without re-splitting them on spaces, and the
	// checkout path may contain a single quote that the shim has to escape.
	test.skipIf(sh === null)("posix shim execs bun with the launcher and the caller's arguments", async () => {
		const repoRoot = path.join(await makeTempDir(), "z9t repo's dir");
		await fs.mkdir(path.join(repoRoot, "node_modules"), { recursive: true });
		const binDir = await makeTempDir();
		const stubBun = path.join(binDir, "bun");
		await Bun.write(stubBun, '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done\n');
		await fs.chmod(stubBun, 0o755);
		const shimPath = path.join(binDir, "z9t");
		await Bun.write(shimPath, renderPosixShim(repoRoot));
		await fs.chmod(shimPath, 0o755);

		const child = Bun.spawn([sh!, posixPath(shimPath), "hello world", "--flag"], {
			env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout as ReadableStream<Uint8Array>).text(),
			new Response(child.stderr as ReadableStream<Uint8Array>).text(),
			child.exited,
		]);
		expect(code).toBe(0);
		expect(stderr).toBe("");
		expect(stdout.split("\n").filter(Boolean)).toEqual([posixPath(launcherPath(repoRoot)), "hello world", "--flag"]);
	});

	test.skipIf(sh === null)("posix shim points at z9t:prepare when dependencies are missing", async () => {
		const repoRoot = await makeTempDir();
		const binDir = await makeTempDir();
		const shimPath = path.join(binDir, "z9t");
		await Bun.write(shimPath, renderPosixShim(repoRoot));
		await fs.chmod(shimPath, 0o755);
		const child = Bun.spawn([sh!, posixPath(shimPath), "--help"], { stdout: "pipe", stderr: "pipe" });
		const [stderr, code] = await Promise.all([
			new Response(child.stderr as ReadableStream<Uint8Array>).text(),
			child.exited,
		]);
		expect(code).toBe(1);
		expect(stderr).toContain("bun run z9t:prepare");
	});
});

/** MSYS shells accept drive-letter paths with forward slashes; backslashes would be escapes. */
function posixPath(value: string): string {
	return value.split(path.sep).join("/");
}

/** Find a POSIX shell: `sh` on PATH, or Git Bash where Windows only ships it unlinked. */
async function findPosixShell(): Promise<string | null> {
	const onPath = Bun.which("sh");
	if (onPath) return onPath;
	const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
	for (const candidate of [
		path.join(programFiles, "Git", "usr", "bin", "sh.exe"),
		path.join(programFiles, "Git", "bin", "bash.exe"),
	]) {
		try {
			if ((await fs.stat(candidate)).isFile()) return candidate;
		} catch {
			// Try the next candidate.
		}
	}
	return null;
}
