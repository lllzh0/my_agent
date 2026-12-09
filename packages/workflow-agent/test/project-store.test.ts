import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectStore, projectSummary } from "../src/project/store";
import type { ProjectCommand, ProjectSnapshot } from "../src/project/types";

async function fixture(): Promise<{ home: string; workspace: string; store: ProjectStore; root: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-store-"));
	const home = path.join(root, "home");
	const workspace = path.join(root, "workspace");
	await fs.mkdir(workspace, { recursive: true });
	return { root, home, workspace, store: await ProjectStore.open(home, workspace) };
}

async function created(store: ProjectStore, title: string): Promise<ProjectSnapshot> {
	return store.apply({ type: "create", title }, (await store.read()).revision);
}

test("a missing project file reads as an empty versioned snapshot", async () => {
	const { root, store } = await fixture();
	try {
		const snapshot = await store.read();
		expect(snapshot).toMatchObject({ schemaVersion: 1, revision: 0, tasks: [] });
		expect(snapshot.projectId).toMatch(/^[0-9a-f]{64}$/);
		expect(store.dir).toBe(path.join(root, "home", "projects", snapshot.projectId));
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("accepting a focused task frees a slot for another unfinished task", async () => {
	const { root, store } = await fixture();
	try {
		const first = await created(store, "第一项");
		const taskId = first.tasks[0]!.id;
		let next = await store.apply({ type: "focus", taskId, focus: true }, first.revision);
		for (const title of ["第二项", "第三项"]) {
			next = await created(store, title);
			next = await store.apply({ type: "focus", taskId: next.tasks.at(-1)!.id, focus: true }, next.revision);
		}
		next = await store.apply({ type: "accept", taskId, evidence: { kind: "user", summary: "通过" } }, next.revision);
		expect(next.tasks[0]).toMatchObject({ stage: "done", focus: false });
		next = await created(store, "第四项");
		const fourth = next.tasks.at(-1)!.id;
		const updated = await store.apply({ type: "focus", taskId: fourth, focus: true }, next.revision);
		expect(updated.tasks.filter(task => task.focus).map(task => task.title)).toEqual(["第二项", "第三项", "第四项"]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("tasks get a stable id and only a human acceptance with evidence marks them done", async () => {
	const { root, store } = await fixture();
	try {
		const create = await created(store, " 接入登录 ");
		const taskId = create.tasks[0]!.id;
		expect(create.tasks[0]).toMatchObject({ title: "接入登录", stage: "queued", focus: false, revision: 1 });

		const active = await store.apply({ type: "stage", taskId, stage: "active" }, create.revision);
		expect(active.tasks[0]?.stage).toBe("active");
		expect(active.tasks[0]?.id).toBe(taskId);

		await expect(
			store.apply({ type: "accept", taskId, evidence: { kind: "user", summary: "  " } }, active.revision),
		).rejects.toMatchObject({ code: "invalid" });
		await expect(
			store.apply(
				{
					type: "accept",
					taskId,
					evidence: { kind: "agent", summary: "模型说完成了" },
				} as unknown as ProjectCommand,
				active.revision,
			),
		).rejects.toMatchObject({ code: "invalid" });

		const accepted = await store.apply(
			{ type: "accept", taskId, evidence: { kind: "user", summary: "用户确认通过" } },
			active.revision,
		);
		expect(accepted.tasks[0]?.stage).toBe("done");
		expect(accepted.tasks[0]?.evidence).toEqual([{ kind: "user", summary: "用户确认通过", at: expect.any(Number) }]);
		expect(projectSummary(accepted)).toMatchObject({ total: 1, done: 1 });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a fourth focus entry is rejected and leaves the stored snapshot unchanged", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await store.read();
		for (let index = 0; index < 4; index++) snapshot = await created(store, `任务 ${index}`);
		for (let index = 0; index < 3; index++)
			snapshot = await store.apply(
				{ type: "focus", taskId: snapshot.tasks[index]!.id, focus: true },
				snapshot.revision,
			);
		const before = snapshot.revision;
		await expect(
			store.apply({ type: "focus", taskId: snapshot.tasks[3]!.id, focus: true }, snapshot.revision),
		).rejects.toMatchObject({ code: "invalid" });
		const reread = await store.read();
		expect(reread.revision).toBe(before);
		expect(reread.tasks.filter(task => task.focus)).toHaveLength(3);
		expect(projectSummary(reread).focused).toBe(3);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session links keep the task id, deduplicate and allow other presets", async () => {
	const { root, store } = await fixture();
	try {
		const create = await created(store, "跨会话任务");
		const taskId = create.tasks[0]!.id;
		const linked = await store.apply(
			{
				type: "linkSession",
				taskId,
				session: { presetId: "default", sessionId: "session-1" },
			},
			create.revision,
		);
		const again = await store.apply(
			{
				type: "linkSession",
				taskId,
				session: { presetId: "default", sessionId: "session-1" },
			},
			linked.revision,
		);
		expect(again.tasks[0]?.sessions).toHaveLength(1);
		const otherPreset = await store.apply(
			{ type: "linkSession", taskId, session: { presetId: "coding", sessionId: "session-2" } },
			again.revision,
		);
		expect(otherPreset.tasks[0]?.id).toBe(taskId);
		expect(otherPreset.tasks[0]?.sessions.map(link => link.presetId)).toEqual(["default", "coding"]);
		const unlinked = await store.apply(
			{ type: "unlinkSession", taskId, session: { presetId: "default", sessionId: "session-1" } },
			otherPreset.revision,
		);
		expect(unlinked.tasks[0]?.sessions.map(link => link.sessionId)).toEqual(["session-2"]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a stale expectedRevision conflicts without overwriting the newer snapshot", async () => {
	const { root, workspace, store } = await fixture();
	try {
		const first = await created(store, "任务 A");
		const second = await ProjectStore.open(path.join(root, "home"), workspace);
		await expect(second.apply({ type: "create", title: "任务 B" }, first.revision - 1)).rejects.toMatchObject({
			code: "conflict",
			current: { revision: 1 },
		});
		const reread = await store.read();
		expect(reread.tasks.map(task => task.title)).toEqual(["任务 A"]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a corrupt project file is preserved and blocks writes instead of being cleared", async () => {
	const { root, store } = await fixture();
	try {
		const file = path.join(store.dir, "project.json");
		await Bun.write(file, "{not json");
		await expect(store.read()).rejects.toMatchObject({ code: "corrupt", preservedPath: expect.any(String) });
		await expect(store.apply({ type: "create", title: "x" }, 0)).rejects.toMatchObject({ code: "corrupt" });
		expect(await Bun.file(file).text()).toBe("{not json");
		expect(await Bun.file(`${file}`).text()).toBe("{not json");
		const preserved = (await fs.readdir(store.dir)).filter(name => name.includes(".corrupt-"));
		expect(preserved).toHaveLength(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("canonical workspace paths share one project directory", async () => {
	const { root, store } = await fixture();
	try {
		const messy = path.join(root, "workspace", "..", "workspace") + path.sep;
		const other = await ProjectStore.open(path.join(root, "home"), messy);
		expect(other.projectId).toBe(store.projectId);
		expect(other.dir).toBe(store.dir);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("legacy task records get stable numbers and new tasks continue that sequence", async () => {
	const { root, store, workspace } = await fixture();
	try {
		await fs.mkdir(store.dir, { recursive: true });
		await fs.writeFile(
			path.join(store.dir, "project.json"),
			JSON.stringify({
				schemaVersion: 1,
				projectId: store.projectId,
				workspace,
				revision: 1,
				updatedAt: 1,
				tasks: [
					{
						id: "legacy-id",
						title: "旧任务",
						stage: "queued",
						focus: false,
						acceptance: [],
						evidence: [],
						sessions: [],
						createdAt: 1,
						updatedAt: 1,
						revision: 1,
					},
				],
			}),
		);
		expect((await store.read()).tasks[0]).toMatchObject({ id: "legacy-id", number: 1 });
		await created(store, "新任务");
		expect((await store.read()).tasks.map(task => task.number)).toEqual([1, 2]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a task persists nonconsecutive fragments once and removing one preserves the rest", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await created(store, "回看需求和测试");
		const taskId = snapshot.tasks[0]!.id;
		const session = { presetId: "default", sessionId: "session" };
		const later = { session, sourceId: "c", at: 30, role: "assistant" as const, snippet: "测试通过" };
		const earlier = { session, sourceId: "a", at: 10, role: "user" as const, snippet: "需求" };
		for (const fragment of [later, earlier, earlier]) {
			snapshot = await store.apply({ type: "attachFragment", taskId, fragment }, snapshot.revision);
		}
		expect((await store.read()).tasks[0]?.fragments).toEqual([earlier, later]);
		snapshot = await store.apply({ type: "detachFragment", taskId, fragment: earlier }, snapshot.revision);
		expect((await store.read()).tasks[0]?.fragments).toEqual([later]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a task next step survives reopening, remains on unrelated edits, and can be cleared", async () => {
	const { root, home, workspace, store } = await fixture();
	try {
		const legacy = await created(store, "旧任务");
		const legacyId = legacy.tasks[0]!.id;
		expect(legacy.tasks[0]).not.toHaveProperty("nextStep");
		const withNextStep = await store.apply(
			{ type: "create", title: "XY 标注", nextStep: "  先人工标注边界题  " },
			legacy.revision,
		);
		const taskId = withNextStep.tasks[1]!.id;
		const reopened = await ProjectStore.open(home, workspace);
		expect((await reopened.read()).tasks[0]).not.toHaveProperty("nextStep");
		expect((await reopened.read()).tasks[1]?.nextStep).toBe("先人工标注边界题");
		const edited = await reopened.apply(
			{ type: "update", taskId, description: "留出集不混训" },
			withNextStep.revision,
		);
		expect(edited.tasks[1]?.nextStep).toBe("先人工标注边界题");
		const cleared = await reopened.apply({ type: "update", taskId, nextStep: "" }, edited.revision);
		expect(cleared.tasks[1]).not.toHaveProperty("nextStep");
		expect((await reopened.read()).tasks[1]).not.toHaveProperty("nextStep");
		await expect(
			reopened.apply({ type: "update", taskId: legacyId, nextStep: "长".repeat(241) }, cleared.revision),
		).rejects.toMatchObject({ code: "invalid" });
		expect((await reopened.read()).revision).toBe(cleared.revision);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("starting a pending task links and activates it in one revision without duplicates", async () => {
	const { root, store } = await fixture();
	try {
		const before = await created(store, "SCP 核对实际请求");
		const taskId = before.tasks[0]!.id;
		const session = { presetId: "research", sessionId: "test-session" };
		const command = { type: "startSession", taskId, session } as const;
		const started = await store.apply(command, before.revision);
		expect(started.revision).toBe(before.revision + 1);
		expect(started.tasks[0]).toMatchObject({
			stage: "active",
			revision: 2,
			sessions: [{ ...session, linkedAt: expect.any(Number) }],
		});
		await expect(store.apply(command, started.revision)).rejects.toMatchObject({ code: "invalid" });
		expect((await store.read()).tasks[0]?.sessions).toHaveLength(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("start session preserves waiting, review and completed tasks without linking them", async () => {
	const { root, store } = await fixture();
	try {
		const initial = await created(store, "等人工标注");
		const taskId = initial.tasks[0]!.id;
		const cmd = {
			type: "startSession",
			taskId,
			session: { presetId: "research", sessionId: "test-session" },
		} as const;
		const waiting = await store.apply(
			{ type: "waiting", taskId, waiting: { kind: "user", reason: "等评分" } },
			initial.revision,
		);
		await expect(store.apply(cmd, waiting.revision)).rejects.toMatchObject({ code: "invalid" });
		const unblocked = await store.apply({ type: "waiting", taskId }, waiting.revision);
		const review = await store.apply({ type: "stage", taskId, stage: "review" }, unblocked.revision);
		await expect(store.apply(cmd, review.revision)).rejects.toMatchObject({ code: "invalid" });
		const done = await store.apply(
			{ type: "accept", taskId, evidence: { kind: "user", summary: "验收通过" } },
			review.revision,
		);
		await expect(store.apply(cmd, done.revision)).rejects.toMatchObject({ code: "invalid" });
		expect(await store.read()).toEqual(done);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
