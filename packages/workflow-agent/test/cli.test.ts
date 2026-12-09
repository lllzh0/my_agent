import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { HOST_TEST_TIMEOUT } from "./helpers";

const launcher = path.resolve(import.meta.dir, "../src/launcher.ts");

test(
	"the launcher honors MY_AGENT_CWD and gives an explicit cwd flag precedence",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-launcher-cwd-"));
		const environmentWorkspace = path.join(root, "environment-workspace");
		const explicitWorkspace = path.join(root, "explicit-workspace");
		await Promise.all([fs.mkdir(environmentWorkspace), fs.mkdir(explicitWorkspace)]);
		try {
			for (const entry of [
				{ args: [], expected: environmentWorkspace },
				{ args: ["--cwd", explicitWorkspace], expected: explicitWorkspace },
			]) {
				const child = Bun.spawn([process.execPath, launcher, "doctor", ...entry.args], {
					cwd: root,
					env: {
						PATH: process.env.PATH,
						HOME: os.homedir(),
						TERM: "dumb",
						MY_AGENT_HOME: path.join(root, "home"),
						MY_AGENT_CWD: environmentWorkspace,
					},
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect(code, stderr).toBe(0);
				const report = JSON.parse(stdout);
				expect(report.cwd).toBe(entry.expected);
				expect(report.runtime.cwd).toBe(await fs.realpath(entry.expected));
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"fresh CLI keeps its configuration separate and answers without real model credentials",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-product-cli-"));
		const home = path.join(root, "home");
		const cwd = path.join(root, "workspace");
		const xdgData = path.join(root, "xdg-data");
		await fs.mkdir(cwd);
		let connections = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				connections++;
				return new Response("unexpected");
			},
		});
		const run = async (args: string[]) => {
			const child = Bun.spawn([process.execPath, launcher, ...args, "--home", home, "--cwd", cwd], {
				// Do not load the developer's repository .env files before --cwd takes effect.
				cwd: root,
				env: {
					PATH: process.env.PATH,
					HOME: os.homedir(),
					TERM: "dumb",
					DEEPSEEK_API_KEY: "ambient-fixture-key",
					XDG_DATA_HOME: xdgData,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { stdout, stderr, code };
		};
		try {
			const otherStore = await SqliteAuthCredentialStore.open(path.join(xdgData, "omp", "agent.db"));
			try {
				await otherStore.upsertAuthCredential("deepseek", {
					type: "api_key",
					key: "separate-omp-fixture-key",
					source: "login",
				});
			} finally {
				otherStore.close();
			}
			const setup = await run(["setup", "--defaults"]);
			expect(setup.code, setup.stderr).toBe(0);
			const config = await Bun.file(path.join(home, "config.json")).json();
			expect(config.model).toBeUndefined();
			expect(JSON.stringify(config)).not.toContain('"apiKey":');
			config.mcpServers = {
				selected: { url: `http://127.0.0.1:${server.port}/mcp` },
				disabled: { enabled: false, command: "not-installed" },
				invalid: { type: "sse", url: "https://example.invalid/" },
			};
			await Bun.write(path.join(home, "config.json"), JSON.stringify(config));
			const doctor = await run(["doctor"]);
			expect(doctor.code, doctor.stderr).toBe(0);
			expect(JSON.parse(doctor.stdout).runtime.engine).toBe("bun");
			expect(JSON.parse(doctor.stdout).runtime.cwd).toBe(await fs.realpath(cwd));
			expect(JSON.parse(doctor.stdout).model.source).toBe("omp-native");
			expect(JSON.parse(doctor.stdout).model.localCredentialAvailable).toBe(false);
			expect(JSON.parse(doctor.stdout).mcp.map((entry: { status: string }) => entry.status)).toEqual([
				"configured",
				"disabled",
				"invalid",
			]);
			expect(connections).toBe(0);
			const firstRun = await run(["--print", "--prompt", "first launch"]);
			expect(firstRun.code).not.toBe(0);
			expect(firstRun.stderr).toContain("z9t login");
			expect(firstRun.stderr).not.toContain("DEEPSEEK_API_KEY");
			const store = await SqliteAuthCredentialStore.open(path.join(home, "omp", "agent", "agent.db"));
			try {
				await store.upsertAuthCredential("deepseek", {
					type: "api_key",
					key: "saved-fixture-key",
					source: "login",
				});
			} finally {
				store.close();
			}
			const signedIn = await run(["doctor"]);
			expect(signedIn.code, signedIn.stderr).toBe(0);
			expect(JSON.parse(signedIn.stdout).model.localCredentialAvailable).toBe(true);
			expect(signedIn.stdout).not.toContain("saved-fixture-key");
			const demo = await run(["--demo", "--print", "--prompt", "hello"]);
			expect(demo.code, demo.stderr).toBe(0);
			expect(demo.stdout).toContain("离线演示已运行");
			config.model = { provider: "deepseek", id: "deepseek-v4-flash", apiKeyEnv: "DEEPSEEK_API_KEY" };
			await Bun.write(path.join(home, "config.json"), JSON.stringify(config));
			const login = await run(["login", "unused-fixture-provider"]);
			expect(login.code).not.toBe(0);
			expect(login.stderr).toContain("config.json");
			expect(login.stderr).toContain("model");
			expect(await Bun.file(path.join(home, "config.json")).json()).toEqual(config);
		} finally {
			server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);
