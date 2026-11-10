import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { draftOf, MAX_DRAFT_CHARS, UiStateStore } from "../src/project/ui-state";
import type { DraftKey } from "../src/project/types";

const BLOCKED_KEY: DraftKey = { presetId: "default", sessionId: "session-b", channelId: "main" };

async function fixture(): Promise<{ root: string; home: string; workspace: string; store: UiStateStore }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-drafts-"));
	const home = path.join(root, "home");
	const workspace = path.join(root, "workspace");
	await fs.mkdir(workspace, { recursive: true });
	return { root, home, workspace, store: await UiStateStore.open(home, workspace) };
}

test("a draft for a never-activated session survives a restart and stays keyed by preset/session/channel", async () => {
	const { root, home, workspace, store } = await fixture();
	try {
		const initial = await store.read();
		const saved = await store.save({ drafts: [{ key: BLOCKED_KEY, text: "还没发送的内容" }] }, initial.revision);
		expect(saved.revision).toBe(1);
		const restarted = await UiStateStore.open(home, workspace);
		const reloaded = await restarted.read();
		expect(draftOf(reloaded, BLOCKED_KEY)?.text).toBe("还没发送的内容");
		expect(draftOf(reloaded, { ...BLOCKED_KEY, channelId: "sidechat" })).toBeUndefined();
		expect(draftOf(reloaded, { ...BLOCKED_KEY, presetId: "coding" })).toBeUndefined();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("drafts are isolated by channel and can be deleted without touching siblings", async () => {
	const { root, store } = await fixture();
	try {
		let state = await store.read();
		state = await store.save(
			{
				drafts: [
					{ key: BLOCKED_KEY, text: "main" },
					{ key: { ...BLOCKED_KEY, channelId: "sidechat" }, text: "side" },
				],
			},
			state.revision,
		);
		expect(draftOf(state, BLOCKED_KEY)?.text).toBe("main");
		expect(draftOf(state, { ...BLOCKED_KEY, channelId: "sidechat" })?.text).toBe("side");
		state = await store.save({ drafts: [{ key: BLOCKED_KEY, text: null }] }, state.revision);
		expect(draftOf(state, BLOCKED_KEY)).toBeUndefined();
		expect(draftOf(state, { ...BLOCKED_KEY, channelId: "sidechat" })?.text).toBe("side");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a stale save conflicts and leaves the confirmed server draft intact", async () => {
	const { root, workspace, store } = await fixture();
	try {
		const initial = await store.read();
		await store.save({ drafts: [{ key: BLOCKED_KEY, text: "页面 A 已确认" }] }, initial.revision);
		const pageB = await UiStateStore.open(path.join(root, "home"), workspace);
		await expect(
			pageB.save({ drafts: [{ key: BLOCKED_KEY, text: "页面 B 离线" }] }, initial.revision),
		).rejects.toMatchObject({ code: "conflict", current: { revision: 1 } });
		expect(draftOf(await store.read(), BLOCKED_KEY)?.text).toBe("页面 A 已确认");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("view patches merge and keep the previous location fields", async () => {
	const { root, store } = await fixture();
	try {
		let state = await store.read();
		state = await store.save(
			{
				view: {
					session: { presetId: "default", sessionId: "session-a" },
					panel: "project",
					taskId: "task-1",
				},
			},
			state.revision,
		);
		state = await store.save({ view: { scrollAnchors: { transcript: 120 } } }, state.revision);
		expect(state.view).toMatchObject({
			panel: "project",
			taskId: "task-1",
			scrollAnchors: { transcript: 120 },
		});
		state = await store.save({ view: { panel: "trace" } }, state.revision);
		expect(state.view).toMatchObject({ panel: "trace", taskId: "task-1", scrollAnchors: { transcript: 120 } });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("invalid draft keys and oversized drafts are rejected without writing", async () => {
	const { root, store } = await fixture();
	try {
		const state = await store.read();
		await expect(
			store.save({ drafts: [{ key: { ...BLOCKED_KEY, channelId: " " }, text: "x" }] }, state.revision),
		).rejects.toMatchObject({ code: "invalid" });
		await expect(
			store.save({ drafts: [{ key: BLOCKED_KEY, text: "x".repeat(MAX_DRAFT_CHARS + 1) }] }, state.revision),
		).rejects.toMatchObject({ code: "invalid" });
		expect((await store.read()).revision).toBe(0);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a corrupt ui.json is preserved and reported instead of being replaced", async () => {
	const { root, store } = await fixture();
	try {
		const file = path.join(store.dir, "ui.json");
		await Bun.write(file, "garbage");
		await expect(store.read()).rejects.toMatchObject({ code: "corrupt", preservedPath: expect.any(String) });
		expect(await Bun.file(file).text()).toBe("garbage");
		const preserved = (await fs.readdir(store.dir)).filter(name => name.includes(".corrupt-"));
		expect(preserved).toHaveLength(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
