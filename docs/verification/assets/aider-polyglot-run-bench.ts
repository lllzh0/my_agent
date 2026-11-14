#!/usr/bin/env bun
/**
 * Aider polyglot benchmark runner driven by the My Agent harness (print mode).
 *
 * Mirrors aider's benchmark/benchmark.py semantics:
 * - per-exercise workdir copied from the pristine dataset, solution files restored each run
 * - prompt = .docs/{introduction,instructions,instructions.append}.md + aider's instructions addendum
 * - up to --tries attempts; after a failed attempt the pristine test files are restored,
 *   tests rerun, and the failure output feeds the next attempt (aider's test_failures prompt)
 * - grading: pass@1 = first attempt outcome, pass = last attempt outcome
 *
 * Usage:
 *   bun run-bench.ts --languages python --limit 5 --workers 2
 *   bun run-bench.ts --languages python,javascript --limit 20 --workers 4 --stamp smoke2
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

const REPO = "D:/my_agent";
const BENCH = "D:/bench-aider";
const DATASET = path.join(BENCH, "dataset/polyglot-benchmark");
const RUNS = path.join(BENCH, "runs");
const JS_DEPS_NODE_MODULES = path.join(BENCH, "js-deps/node_modules");
const LAUNCHER = path.join(REPO, "packages/workflow-agent/src/launcher.ts");
const HOME = path.join(BENCH, "home");
const AGENT_TIMEOUT_MS = 900_000;
const TEST_TIMEOUT_MS = 180_000;
const FEEDBACK_CAP = 8_000;

const ADDENDUM = (fileList: string) => `

####

Use the above instructions to modify the supplied files: ${fileList}
Don't change the names of existing functions or classes, as they may be referenced from other code like unit tests, etc.
Only use standard libraries, don't suggest installing any packages.
`;

const TEST_FAILURES = (fileList: string) => `

####

See the testing errors above.
The tests are correct, don't try and change them.
Fix the code in ${fileList} to resolve the errors.
`;

interface Args {
	languages: string[];
	limit: number;
	workers: number;
	tries: number;
	stamp: string;
}

function parseArgs(): Args {
	const argv = process.argv.slice(2);
	const get = (name: string): string | undefined => {
		const index = argv.indexOf(`--${name}`);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	const languages = (get("languages") ?? "python").split(",").map(item => item.trim().toLowerCase());
	const limit = Number(get("limit") ?? "0");
	const workers = Number(get("workers") ?? "2");
	const tries = Number(get("tries") ?? "2");
	const stamp = get("stamp") ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	return { languages, limit, workers, tries, stamp };
}

async function loadApiKey(): Promise<string> {
	const raw = await fsp.readFile(path.join(REPO, "env.local"), "utf8");
	const key = raw.trim().split(/[=\n]/).find(part => part.startsWith("oc_")) ?? raw.trim();
	if (!key) throw new Error("env.local 里没有可用的 OPENCODE_API_KEY");
	return key;
}

interface Exercise {
	lang: string;
	name: string;
	pristine: string;
}

async function collectExercises(languages: string[], limit: number): Promise<Exercise[]> {
	const exercises: Exercise[] = [];
	for (const lang of languages) {
		const practice = path.join(DATASET, lang, "exercises/practice");
		for (const name of fs.readdirSync(practice).sort()) {
			const dir = path.join(practice, name);
			if (fs.statSync(dir).isDirectory()) exercises.push({ lang, name, pristine: dir });
		}
	}
	// Deterministic round-robin across languages so a --limit subset covers each one.
	exercises.sort((a, b) => a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name));
	if (limit > 0 && limit < exercises.length) {
		const byLang = new Map<string, Exercise[]>();
		for (const exercise of exercises) {
			const bucket = byLang.get(exercise.lang) ?? [];
			bucket.push(exercise);
			byLang.set(exercise.lang, bucket);
		}
		const interleaved: Exercise[] = [];
		for (let index = 0; ; index++) {
			let added = false;
			for (const bucket of byLang.values()) {
				if (index < bucket.length) {
					interleaved.push(bucket[index]!);
					added = true;
				}
			}
			if (!added || interleaved.length >= limit) break;
		}
		return interleaved.slice(0, limit);
	}
	return exercises;
}

async function prepareWorkdir(exercise: Exercise, workdir: string, solutionFiles: string[]): Promise<void> {
	await fsp.rm(workdir, { recursive: true, force: true });
	await fsp.mkdir(path.dirname(workdir), { recursive: true });
	await fsp.cp(exercise.pristine, workdir, { recursive: true });
	for (const file of solutionFiles) {
		const source = path.join(exercise.pristine, file);
		const target = path.join(workdir, file);
		if (fs.existsSync(source)) {
			await fsp.mkdir(path.dirname(target), { recursive: true });
			await fsp.copyFile(source, target);
		}
	}
	const config = JSON.parse(await fsp.readFile(path.join(workdir, ".meta/config.json"), "utf8")) as {
		files: { test: string[] };
	};
	if (exercise.lang === "javascript") {
		const target = path.join(workdir, "node_modules");
		if (!fs.existsSync(target)) await fsp.symlink(JS_DEPS_NODE_MODULES, target, "junction");
		void config;
	}
}

async function runAgent(workdir: string, prompt: string, apiKey: string, logPath: string): Promise<{ code: number; durationMs: number; timedOut: boolean }> {
	const started = Date.now();
	const child = Bun.spawn(
		[
			process.execPath,
			LAUNCHER,
			"--home",
			HOME,
			"--cwd",
			workdir,
			"--permissions",
			"full",
			"--print",
			"--prompt",
			prompt,
		],
		{
			cwd: workdir,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, OPENCODE_API_KEY: apiKey },
		},
	);
	const timer = setTimeout(() => child.kill("SIGTERM"), AGENT_TIMEOUT_MS);
	let timedOut = false;
	timer.unref?.();
	const stdout = await new Response(child.stdout as ReadableStream<Uint8Array>).text();
	const stderr = await new Response(child.stderr as ReadableStream<Uint8Array>).text();
	const code = await child.exited;
	clearTimeout(timer);
	if (Date.now() - started >= AGENT_TIMEOUT_MS - 5_000) timedOut = true;
	await fsp.writeFile(logPath, `--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n--- exit ${code} ---\n`);
	void timedOut;
	return { code, durationMs: Date.now() - started, timedOut };
}

async function runTests(workdir: string, lang: string, testFiles: string[]): Promise<{ ok: boolean; output: string }> {
	// Restore pristine test files so the agent cannot weaken them.
	for (const file of testFiles) {
		// Not used; pristine copies are handled by the caller via dataset path.
		void file;
	}
	if (lang === "javascript") {
		for (const file of testFiles) {
			const target = path.join(workdir, file);
			if (fs.existsSync(target)) {
				const content = await fsp.readFile(target, "utf8");
				await fsp.writeFile(target, content.replace(/\bxtest\(/g, "test("));
			}
		}
	}
	const command =
		lang === "python"
			? ["python", "-m", "pytest", "-q"]
			: lang === "javascript"
				? ["npm", "run", "test"]
				: (() => {
						throw new Error(`本机不支持的语言：${lang}`);
					})();
	const child = Bun.spawn(command, {
		cwd: workdir,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		shell: lang === "javascript",
	});
	const timer = setTimeout(() => child.kill("SIGTERM"), TEST_TIMEOUT_MS);
	timer.unref?.();
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout as ReadableStream<Uint8Array>).text(),
		new Response(child.stderr as ReadableStream<Uint8Array>).text(),
	]);
	const code = await child.exited;
	clearTimeout(timer);
	const output = `${stdout}\n${stderr}`.replace(/\bin \d+\.\d+s\b/g, "").slice(-FEEDBACK_CAP);
	return { ok: code === 0, output };
}

async function runExercise(exercise: Exercise, runsDir: string, apiKey: string, tries: number) {
	const workdir = path.join(runsDir, exercise.lang, exercise.name);
	const config = JSON.parse(
		await fsp.readFile(path.join(exercise.pristine, ".meta/config.json"), "utf8"),
	) as { files: { solution: string[]; test: string[]; example: string[] } };
	const solutionFiles = config.files.solution;
	const testFiles = config.files.test;
	await prepareWorkdir(exercise, workdir, solutionFiles);

	const readDocs = async (name: string): Promise<string> => {
		try {
			return await fsp.readFile(path.join(workdir, ".docs", name), "utf8");
		} catch {
			return "";
		}
	};
	const fileList = solutionFiles.map(file => path.basename(file)).join(", ");
	const instructions =
		(await readDocs("introduction.md")) +
		(await readDocs("instructions.md")) +
		(await readDocs("instructions.append.md")) +
		ADDENDUM(fileList);

	const results = {
		testcase: exercise.name,
		lang: exercise.lang,
		model: "opencode-go/deepseek-v4.1-flash",
		thinking: "settings defaultThinkingLevel=max",
		tests_outcomes: [] as boolean[],
		durations: [] as number[],
		timed_out: false,
	};
	let prompt = instructions;
	for (let attempt = 1; attempt <= tries; attempt++) {
		const logPath = path.join(workdir, `agent-attempt-${attempt}.log`);
		const run = await runAgent(workdir, prompt, apiKey, logPath);
		results.durations.push(run.durationMs);
		if (run.timedOut) results.timed_out = true;
		// Restore pristine tests, enable disabled JS tests, then grade.
		for (const file of testFiles) {
			const source = path.join(exercise.pristine, file);
			const target = path.join(workdir, file);
			if (fs.existsSync(source)) {
				await fsp.mkdir(path.dirname(target), { recursive: true });
				await fsp.copyFile(source, target);
			}
		}
		const grading = await runTests(workdir, exercise.lang, testFiles);
		results.tests_outcomes.push(grading.ok);
		await fsp.writeFile(path.join(workdir, `tests-attempt-${attempt}.log`), grading.output);
		if (grading.ok) break;
		if (attempt < tries) {
			prompt = `${instructions}\n\n---\n\n上一轮实现的测试输出如下：\n\n\`\`\`\n${grading.output}\n\`\`\`\n${TEST_FAILURES(fileList)}`;
		}
	}
	await fsp.writeFile(path.join(workdir, ".results.json"), JSON.stringify(results, null, 2));
	return results;
}

async function main() {
	const args = parseArgs();
	const apiKey = await loadApiKey();
	const exercises = await collectExercises(args.languages, args.limit);
	const runsDir = path.join(RUNS, args.stamp);
	await fsp.mkdir(runsDir, { recursive: true });
	console.error(`stamp=${args.stamp} exercises=${exercises.length} workers=${args.workers} tries=${args.tries}`);

	const queue = [...exercises];
	const outcomes: { name: string; lang: string; results: unknown }[] = [];
	let done = 0;
	async function worker() {
		for (;;) {
			const exercise = queue.shift();
			if (!exercise) return;
			try {
				const results = await runExercise(exercise, runsDir, apiKey, args.tries);
				outcomes.push({ name: exercise.name, lang: exercise.lang, results });
			} catch (error) {
				console.error(`[${exercise.lang}/${exercise.name}] 失败：${error instanceof Error ? error.message : String(error)}`);
				outcomes.push({
					name: exercise.name,
					lang: exercise.lang,
					results: { testcase: exercise.name, lang: exercise.lang, tests_outcomes: [], error: String(error) },
				});
			}
			done += 1;
			const current = outcomes.at(-1);
			const last = (current?.results as { tests_outcomes?: boolean[] } | undefined)?.tests_outcomes?.at(-1);
			console.error(`[${done}/${exercises.length}] ${exercise.lang}/${exercise.name}: ${last === undefined ? "error" : last ? "pass" : "fail"}`);
		}
	}
	await Promise.all(Array.from({ length: Math.max(1, args.workers) }, worker));

	const attempted = outcomes.filter(entry => {
		const list = (entry.results as { tests_outcomes?: boolean[] }).tests_outcomes ?? [];
		return list.length > 0;
	});
	const passFirst = attempted.filter(entry => {
		const list = (entry.results as { tests_outcomes?: boolean[] }).tests_outcomes!;
		return list[0] === true;
	}).length;
	const passFinal = attempted.filter(entry => {
		const list = (entry.results as { tests_outcomes?: boolean[] }).tests_outcomes!;
		return list.at(-1) === true;
	}).length;
	const byLang = new Map<string, { total: number; passFirst: number; passFinal: number }>();
	for (const entry of attempted) {
		const bucket = byLang.get(entry.lang) ?? { total: 0, passFirst: 0, passFinal: 0 };
		bucket.total += 1;
		const list = (entry.results as { tests_outcomes?: boolean[] }).tests_outcomes!;
		if (list[0] === true) bucket.passFirst += 1;
		if (list.at(-1) === true) bucket.passFinal += 1;
		byLang.set(entry.lang, bucket);
	}
	const summary = {
		stamp: args.stamp,
		model: "opencode-go/deepseek-v4.1-flash",
		thinking: "max",
		tries: args.tries,
		total: exercises.length,
		attempted: attempted.length,
		pass_first_attempt: passFirst,
		pass_final: passFinal,
		pass_rate_first: attempted.length ? ((passFirst / attempted.length) * 100).toFixed(1) : "0.0",
		pass_rate_final: attempted.length ? ((passFinal / attempted.length) * 100).toFixed(1) : "0.0",
		by_language: Object.fromEntries([...byLang.entries()]),
	};
	await fsp.writeFile(path.join(runsDir, "summary.json"), JSON.stringify(summary, null, 2));
	console.log(JSON.stringify(summary, null, 2));
	await fsp.writeFile(path.join(RUNS, `${args.stamp}-summary.json`), JSON.stringify(summary, null, 2));
}

await main();
