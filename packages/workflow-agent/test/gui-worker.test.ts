import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import {
	GUI_PROTOCOL_VERSION,
	type GuiCommand,
	type PersonalMemoryView,
	type ProjectSnapshotWire,
	type SessionOrganizationAction,
	type SideChatReplyWire,
	type SideChatWorkWire,
} from "@z9t/workflow-ui-protocol";
import { guiWorkerEnvironment, GuiWorkerClient } from "../src/gui/worker-client";
import { GuiWorkerSupervisor } from "../src/gui/worker-supervisor";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

test("a replacement worker cannot inherit the launcher session from a different preset", () => {
	const previous = process.env.MY_AGENT_GUI_RESUME;
	try {
		const session = path.join("fixture", "old-session.jsonl");
		process.env.MY_AGENT_GUI_RESUME = session;
		const options = { home: os.tmpdir(), cwd: os.tmpdir(), preset: "coding" };
		expect(guiWorkerEnvironment(options, "worker-token").MY_AGENT_GUI_RESUME).toBeUndefined();
		expect(guiWorkerEnvironment({ ...options, resume: session }, "worker-token").MY_AGENT_GUI_RESUME).toBe(session);
	} finally {
		if (previous === undefined) delete process.env.MY_AGENT_GUI_RESUME;
		else process.env.MY_AGENT_GUI_RESUME = previous;
	}
});

test(
	"permission switches acknowledge the issuing command without publishing a workbench banner",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const banners: string[] = [];
		const off = client.onEvent(event => {
			if (event.type === "notice" && event.payload.message.includes("自动授权已启用"))
				banners.push(event.payload.message);
		});
		try {
			const { runtime: target } = await client.waitReady();
			const enableAuto = () =>
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					type: "permissions.set",
					target,
					mode: "auto",
				});
			const changed = await enableAuto();
			const repeated = await enableAuto();
			expect((await client.snapshot()).runtime?.permissions).toBe("auto");
			expect(banners).toEqual([]);
			expect(changed.ok, changed.message).toBe(true);
			expect(changed.data?.approvalModeNotice).toContain("自动授权已启用");
			expect(repeated.ok, repeated.message).toBe(true);
			expect(repeated.data?.approvalModeNotice).toBeUndefined();
		} finally {
			off();
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"GUI history skips unused sessions but retains drafts and task-linked sessions",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const meta = () =>
				({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					target: scope.workspace,
				}) as const;
			const open = async () => {
				const result = await client.execute({ ...meta(), type: "sessions.new" });
				expect(result.ok, result.message).toBe(true);
				const session = (await client.snapshot()).runtime?.session;
				if (!session) throw new Error("新会话缺少运行时");
				return session;
			};
			const draftSession = { presetId: scope.runtime.presetId, sessionId: scope.runtime.sessionId };
			expect((await client.snapshot()).workspace.sessions).toEqual([]);
			const draftKey = { ...draftSession, channelId: "main" };
			const saved = await client.execute({
				...meta(),
				type: "ui.save",
				expectedRevision: 0,
				update: { drafts: [{ key: draftKey, text: "这条草稿还没发" }] },
			});
			expect(saved.ok, saved.message).toBe(true);
			const unopened = await open();
			const linkedSession = await open();
			const created = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 0,
				command: { type: "create", title: "稍后继续的任务" },
			});
			const taskId = (created.data?.project as ProjectSnapshotWire | undefined)?.tasks[0]?.id;
			if (!taskId) throw new Error(created.message ?? "验收任务没有返回 ID");
			const linked = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 1,
				command: { type: "linkSession", taskId, session: linkedSession },
			});
			expect(linked.ok, linked.message).toBe(true);
			const current = await open();
			const snapshot = await client.snapshot();
			expect(snapshot.runtime?.session).toEqual(current);
			expect(new Set(snapshot.workspace.sessions.map(row => row.key.sessionId))).toEqual(
				new Set([draftSession.sessionId, linkedSession.sessionId]),
			);
			const oldStub = await client.execute({ ...meta(), type: "sessions.read", session: unopened });
			expect(oldStub.data?.page).toMatchObject({ entries: [] });
			const resumed = await client.execute({ ...meta(), type: "sessions.activate", session: draftSession });
			expect(resumed.ok, resumed.message).toBe(true);
			const restored = await client.snapshot();
			expect(restored.runtime?.session).toEqual(draftSession);
			expect(restored.ui?.drafts).toContainEqual(expect.objectContaining({ key: draftKey, text: "这条草稿还没发" }));
		} finally {
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"the GUI worker can organize an inactive session and refuses to delete a task-linked original",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const original = { presetId: scope.runtime.presetId, sessionId: scope.runtime.sessionId };
			const meta = () =>
				({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					target: scope.workspace,
				}) as const;
			const organize = (action: SessionOrganizationAction) =>
				client.execute({ ...meta(), type: "sessions.organize", session: original, action });
			const initialTitle = await organize({ kind: "rename", title: "初始会话" });
			expect(initialTitle.ok, initialTitle.message).toBe(true);
			const opened = await client.execute({ ...meta(), type: "sessions.new" });
			expect(opened.ok, opened.message).toBe(true);
			const renamed = await organize({ kind: "rename", title: "历史会话" });
			expect(renamed.ok, renamed.message).toBe(true);
			const pinned = await organize({ kind: "pin", pinned: true });
			expect(pinned.ok, pinned.message).toBe(true);
			const archived = await organize({ kind: "archive", archived: true });
			expect(archived.ok, archived.message).toBe(true);
			const list = (await client.snapshot()).workspace.sessions;
			expect(list.find(session => session.key.sessionId === original.sessionId)).toMatchObject({
				title: "历史会话",
				active: false,
				pinned: true,
				archived: true,
			});
			const project = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 0,
				command: { type: "create", title: "保留关联原文" },
			});
			expect(project.ok, project.message).toBe(true);
			const taskId = (project.data?.project as ProjectSnapshotWire | undefined)?.tasks[0]?.id;
			if (!taskId) throw new Error("验收任务没有返回 ID");
			const linked = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 1,
				command: { type: "linkSession", taskId, session: original },
			});
			expect(linked.ok, linked.message).toBe(true);
			const refused = await organize({ kind: "delete", confirmed: true });
			expect(refused.ok).toBe(false);
			expect(refused.message).toContain("关联");
			const read = await client.execute({ ...meta(), type: "sessions.read", session: original });
			expect(read.ok, read.message).toBe(true);
			const unlinked = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 2,
				command: { type: "unlinkSession", taskId, session: original },
			});
			expect(unlinked.ok, unlinked.message).toBe(true);
			const current = (await client.snapshot()).runtime?.session;
			const deleted = await organize({ kind: "delete", confirmed: true });
			expect(deleted.ok, deleted.message).toBe(true);
			const afterDelete = await client.snapshot();
			expect(afterDelete.runtime?.session).toEqual(current);
			expect(afterDelete.workspace.sessions.some(item => item.key.sessionId === original.sessionId)).toBe(false);
			const missing = await client.execute({ ...meta(), type: "sessions.read", session: original });
			expect(missing.ok).toBe(false);
			const staleLink = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 3,
				command: { type: "linkSession", taskId, session: original },
			});
			expect(staleLink.ok, staleLink.message).toBe(false);
			expect((await client.snapshot()).project?.tasks[0].sessions).toEqual([]);
			if (!current) throw new Error("删除历史会话后缺少当前会话");
			const deletedCurrent = await client.execute({
				...meta(),
				type: "sessions.organize",
				session: current,
				action: { kind: "delete", confirmed: true },
			});
			expect(deletedCurrent.ok, deletedCurrent.message).toBe(true);
			const replacement = await client.snapshot();
			expect(replacement.runtime?.session.sessionId).not.toBe(current.sessionId);
			expect(replacement.workspace.sessions.some(item => item.key.sessionId === current.sessionId)).toBe(false);
		} finally {
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"session management honors a different preset's live claim and leaves its transcript intact",
	async () => {
		const f = await fixture();
		const options = { home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT };
		await fs.mkdir(f.home, { recursive: true });
		const canonicalHome = await fs.realpath(f.home);
		const alias = path.join(f.root, "home-alias");
		await fs.symlink(canonicalHome, alias, process.platform === "win32" ? "junction" : "dir");
		const envKeys = ["PI_TEST_SESSION_OWNERS_DIR", "XDG_STATE_HOME"] as const;
		const [owner, viewer] = (() => {
			const env = envKeys.map(key => process.env[key]);
			try {
				// Separate child processes must use their production lock directories.
				for (const key of envKeys) delete process.env[key];
				return [
					GuiWorkerClient.spawn({ ...options, home: alias, preset: "chat" }),
					GuiWorkerClient.spawn({ ...options, home: canonicalHome }),
				];
			} finally {
				for (const [index, key] of envKeys.entries()) {
					if (env[index] !== undefined) process.env[key] = env[index];
				}
			}
		})();
		try {
			const [owned, viewed] = await Promise.all([owner.waitReady(), viewer.waitReady()]);
			const session = { presetId: owned.runtime.presetId, sessionId: owned.runtime.sessionId };
			const organize = (client: GuiWorkerClient, action: SessionOrganizationAction) =>
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					target: viewed.workspace,
					type: "sessions.organize",
					session,
					action,
				});
			expect((await organize(owner, { kind: "rename", title: "原会话" })).ok).toBe(true);
			expect((await organize(viewer, { kind: "archive", archived: true })).ok).toBe(true);
			const rename = await organize(viewer, { kind: "rename", title: "其他窗口重命名" });
			const deletion = await organize(viewer, { kind: "delete", confirmed: true });
			expect(rename.ok, rename.message).toBe(false);
			expect(rename.message).toMatch(/占用|使用/);
			expect(deletion.ok, deletion.message).toBe(false);
			expect(deletion.message).toMatch(/占用|使用/);
			const kept = (await owner.snapshot()).workspace.sessions.find(
				item => item.key.sessionId === session.sessionId,
			);
			expect(kept).toMatchObject({ title: "原会话", archived: true });
			expect((await viewer.snapshot()).runtime?.session.sessionId).toBe(viewed.runtime.sessionId);
			await owner.close();
			expect((await organize(viewer, { kind: "rename", title: "退出后改名" })).ok).toBe(true);
			expect((await organize(viewer, { kind: "delete", confirmed: true })).ok).toBe(true);
			const missing = await viewer.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "workbench",
				target: viewed.workspace,
				type: "sessions.read",
				session,
			});
			expect(missing.ok).toBe(false);
		} finally {
			await Promise.all([owner.close(), viewer.close()]);
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"worker client performs a real handshake, snapshot and command roundtrip",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-worker-"));
		const home = path.join(root, "home");
		const cwd = path.join(root, "workspace");
		await fs.mkdir(cwd, { recursive: true });
		const client = GuiWorkerClient.spawn({ home, cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			expect(scope.runtime.sessionId.length).toBeGreaterThan(0);
			expect(scope.runtime.generation).toBe(0);
			expect(scope.workspace.projectId).toMatch(/^[0-9a-f]{64}$/);

			const initial = await client.snapshot();
			expect(initial.v).toBe(1);
			expect(initial.workspace.projectId).toBe(scope.workspace.projectId);
			expect(initial.workspace.models?.length).toBeGreaterThanOrEqual(1);
			expect(initial.runtime?.session.sessionId).toBe(scope.runtime.sessionId);
			expect(initial.pending).toEqual([]);

			const command: GuiCommand = {
				v: GUI_PROTOCOL_VERSION,
				commandId: "worker-command-1",
				controllerId: "worker-controller-1",
				type: "sessions.list",
				target: scope.workspace,
			};
			const result = await client.execute(command);
			expect(result.ok).toBe(true);
			expect((result.data as { sessions: unknown[] }).sessions.length).toBeGreaterThanOrEqual(1);

			const stale = await client.execute({
				...command,
				commandId: "worker-command-2",
				type: "chat.stop",
				target: { ...scope.runtime, generation: scope.runtime.generation + 5 },
			} as GuiCommand);
			expect(stale.ok).toBe(false);
			expect(stale.code).toBe("stale_scope");

			const projectRead = await client.execute({
				...command,
				commandId: "worker-project-read",
				type: "project.read",
			} as GuiCommand);
			expect(projectRead.ok, projectRead.message).toBe(true);
			const project = (projectRead.data as { project: { revision: number; tasks: unknown[] } }).project;
			expect(project.revision).toBe(0);

			const applied = await client.execute({
				...command,
				commandId: "worker-project-apply",
				type: "project.apply",
				expectedRevision: project.revision,
				command: { type: "create", title: "GUI 集成任务" },
			} as GuiCommand);
			expect(applied.ok, applied.message).toBe(true);
			const after = (applied.data as { project: { revision: number; tasks: { title: string }[] } }).project;
			expect(after.revision).toBe(1);
			expect(after.tasks[0]?.title).toBe("GUI 集成任务");

			const modeChanged = await client.execute({
				...command,
				commandId: "worker-memory-mode",
				type: "memory.apply",
				expectedRevision: 0,
				command: { type: "setMode", mode: "manual" },
			});
			expect(modeChanged.ok, modeChanged.message).toBe(true);
			const memorySaved = await client.execute({
				...command,
				commandId: "worker-memory-save",
				type: "memory.apply",
				expectedRevision: 1,
				command: { type: "save", text: "本机项目验收经验" },
			});
			expect(memorySaved.ok, memorySaved.message).toBe(true);
			const memory = await client.execute({ ...command, commandId: "worker-memory-read", type: "memory.read" });
			expect(memory.data?.memory).toMatchObject({
				mode: "manual",
				entries: [{ text: "本机项目验收经验" }],
				pending: [],
			});

			const draftKey = {
				presetId: scope.runtime.presetId,
				sessionId: scope.runtime.sessionId,
				channelId: "main",
			};
			const saved = await client.execute({
				...command,
				commandId: "worker-ui-save",
				type: "ui.save",
				expectedRevision: 0,
				update: { drafts: [{ key: draftKey, text: "未发送草稿" }] },
			} as GuiCommand);
			expect(saved.ok, saved.message).toBe(true);
			const ui = await client.execute({
				...command,
				commandId: "worker-ui-read",
				type: "ui.read",
			} as GuiCommand);
			expect(ui.ok).toBe(true);
			const drafts = (ui.data as { ui: { drafts: { key: typeof draftKey; text: string }[] } }).ui.drafts;
			expect(drafts.find(entry => entry.key.channelId === "main")?.text).toBe("未发送草稿");

			const traces = await client.execute({
				...command,
				commandId: "worker-traces-list",
				type: "traces.list",
			} as GuiCommand);
			expect(traces.ok, traces.message).toBe(true);
			expect(Array.isArray((traces.data as { traces: unknown[] }).traces)).toBe(true);
		} finally {
			await client.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a cross-preset continuation only replaces the worker after opening the requested saved session",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-cross-preset-"));
		const options = {
			home: path.join(root, "home"),
			cwd: path.join(root, "workspace"),
			demo: true,
			readyTimeoutMs: HOST_TEST_TIMEOUT,
		};
		await fs.mkdir(options.cwd, { recursive: true });
		const source = GuiWorkerClient.spawn({ ...options, preset: "chat" });
		let supervisor: GuiWorkerSupervisor | undefined;
		try {
			const saved = (await source.waitReady()).runtime;
			await source.close();
			supervisor = new GuiWorkerSupervisor({ spawn: options });
			const active = await supervisor.waitReady();
			const select = (sessionId: string): GuiCommand => ({
				v: GUI_PROTOCOL_VERSION,
				type: "presets.select",
				commandId: sessionId,
				controllerId: "cross-preset",
				target: active.workspace,
				presetId: "chat",
				sessionId,
			});
			await expect(supervisor.execute(select("missing"))).rejects.toThrow();
			expect((await supervisor.snapshot()).runtime?.session).toMatchObject({
				presetId: active.runtime.presetId,
				sessionId: active.runtime.sessionId,
			});
			const result = await supervisor.execute(select(saved.sessionId));
			expect(result.ok).toBe(true);
			expect((await supervisor.snapshot()).runtime?.session).toMatchObject({
				presetId: saved.presetId,
				sessionId: saved.sessionId,
			});
		} finally {
			await supervisor?.close();
			await source.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT * 3,
);

test(
	"worker routes a chat request through main approval and returns only the chat receipt",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		await Bun.write(path.join(f.cwd, "AGENTS.md"), "SYNTHETIC_WORK_RULE");
		f.respond(request => {
			const messages = JSON.stringify(request.messages);
			const latest = JSON.stringify(request.messages.findLast(message => message.role === "user")?.content ?? "");
			if (latest.includes("这是一条已完成的后台任务回执")) return { text: "写好了，文件已经保存。" };
			if (latest.includes("继续闲聊")) return { text: "好，我们接着聊。" };
			if (latest.includes("测试个性化历史")) return { text: "SYNTHETIC_CHAT_USER" };
			if (latest.includes("测试风格前文")) return { text: "SYNTHETIC_STYLED_HISTORY" };
			if (latest.includes("只留在聊天窗的私人开场"))
				return {
					call: {
						name: "dispatch_to_main",
						arguments: {
							task: messages.includes("SYNTHETIC_CHAT_USER")
								? "SYNTHETIC_CHAT_USER"
								: "新建 approved.txt，写入 approved",
						},
					},
				};
			if (messages.includes("来自聊天窗的后台任务")) {
				if (!request.messages.some(message => message.role === "tool"))
					return { call: { name: "write", arguments: { path: "approved.txt", content: "approved" } } };
				return { text: "聊天回执：文件已经保存。\n\n工作详情 WORK_REPORT_ONLY" };
			}
			return { text: "非任务回复" };
		});
		const client = GuiWorkerClient.spawn({
			home: f.home,
			cwd: f.cwd,
			permissions: "manual",
			readyTimeoutMs: HOST_TEST_TIMEOUT,
		});
		try {
			const { runtime } = await client.waitReady();
			const base = { v: GUI_PROTOCOL_VERSION, controllerId: "dual-window", target: runtime } as const;
			const original = await client.execute({ ...base, commandId: "original-profile", type: "personal.read" });
			expect(original.ok, original.message).toBe(true);
			const profile = original.data?.personal as PersonalMemoryView;
			expect(profile.destination?.allowed).toBe(false);
			for (const document of ["user", "soul"] as const) {
				const saved = await client.execute({
					...base,
					commandId: `save-${document}`,
					type: "personal.save",
					document,
					text: `SYNTHETIC_CHAT_${document.toUpperCase()}`,
					revision: profile[document].revision,
				});
				expect(saved.ok, saved.message).toBe(true);
			}
			const neutral = await client.execute({
				...base,
				commandId: "default-reply",
				type: "sidechat.submit",
				channelId: "control",
				prompt: "先测试一条没有个性化的聊天。",
			});
			expect(neutral.ok, neutral.message).toBe(true);
			expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toMatch(/SYNTHETIC_CHAT|SYNTHETIC_WORK_RULE/);
			const style = await client.execute({
				...base,
				commandId: "choose-soul",
				type: "sidechat.soul.set",
				channelId: "personal",
				soul: "dry-humor",
			});
			expect(style).toMatchObject({ ok: true, data: { sidechatSoul: "dry-humor" } });
			const styled = await client.execute({
				...base,
				commandId: "styled-history",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "测试风格前文",
			});
			expect(styled.data?.sidechat).toMatchObject({ replyText: "SYNTHETIC_STYLED_HISTORY" });
			expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("chat_soul");
			expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain("SYNTHETIC_CHAT");
			const permitted = await client.execute({
				...base,
				commandId: "allow-profile",
				type: "personal.access",
				destinationId: profile.destination!.id,
				allow: true,
			});
			expect(permitted.ok, permitted.message).toBe(true);
			const custom = await client.execute({
				...base,
				commandId: "preserve-custom-soul",
				type: "sidechat.submit",
				channelId: "control",
				prompt: "测试默认风格。",
			});
			expect(custom.ok, custom.message).toBe(true);
			expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("SYNTHETIC_CHAT_SOUL");
			expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain("chat_soul");
			const beforeTeam = f.requests.length;
			const team = await client.execute({
				...base,
				commandId: "human-team",
				type: "chat.submit",
				text: "/team list",
			});
			expect(team.ok, team.message).toBe(true);
			expect(f.requests).toHaveLength(beforeTeam);
			const first = await client.execute({
				...base,
				commandId: "first",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "只留在聊天窗的私人开场。请让后台创建文件。",
			});
			expect(first.ok, first.message).toBe(true);
			const dispatchRequests = f.requests
				.slice(beforeTeam)
				.filter(request =>
					JSON.stringify(request.messages.findLast(message => message.role === "user")).includes(
						"只留在聊天窗的私人开场",
					),
				);
			expect(dispatchRequests).toHaveLength(2);
			const [styledDraft, neutralDraft] = dispatchRequests.map(request => JSON.stringify(request.messages));
			expect(styledDraft).toContain("chat_soul");
			expect(styledDraft).toContain("SYNTHETIC_CHAT_USER");
			expect(styledDraft).not.toContain("SYNTHETIC_CHAT_SOUL");
			expect(neutralDraft).not.toMatch(/chat_soul|SYNTHETIC_CHAT|SYNTHETIC_STYLED_HISTORY/);
			const work = (first.data as { sidechat: SideChatReplyWire }).sidechat.work;
			expect(work?.status).toBe("queued");
			let approval = (await client.snapshot()).pending[0];
			for (let attempt = 0; !approval && attempt < 150; attempt++) {
				await Bun.sleep(25);
				approval = (await client.snapshot()).pending[0];
			}
			expect(approval).toMatchObject({ kind: "approval", sideChannelId: "personal" });
			const file = Bun.file(path.join(f.cwd, "approved.txt"));
			expect(await file.exists()).toBe(false);
			const side = await client.execute({
				...base,
				commandId: "continue",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "继续闲聊",
			});
			expect(side.data).toMatchObject({ sidechat: { replyText: "好，我们接着聊。" } });
			client.answerInteraction(approval!.requestId, approval!.scope, { kind: "approval", decision: "once" });
			let result: SideChatWorkWire | undefined;
			for (let attempt = 0; attempt < 150 && result?.status !== "completed"; attempt++) {
				const state = await client.execute({
					...base,
					commandId: `poll-${attempt}`,
					type: "sidechat.work",
					channelId: "personal",
				});
				result = (state.data as { sidechatWork: SideChatWorkWire[] }).sidechatWork[0];
				if (result?.status !== "completed") await Bun.sleep(25);
			}
			expect(result).toMatchObject({ id: work!.id, status: "completed", replyText: "写好了，文件已经保存。" });
			const delivery = f.requests.find(request =>
				JSON.stringify(request.messages.findLast(message => message.role === "user")).includes(
					"这是一条已完成的后台任务回执",
				),
			);
			expect(JSON.stringify(delivery?.messages)).toContain("chat_soul");
			const diskText = await fs.readFile(path.join(f.cwd, "approved.txt"), "utf8");
			const lastTool = f.requests
				.flatMap(request => request.messages.filter(message => message.role === "tool"))
				.at(-1);
			expect(diskText, JSON.stringify(lastTool)).toBe("approved");
			const workRequests = f.requests.filter(request =>
				JSON.stringify(request.messages).includes("来自聊天窗的后台任务"),
			);
			expect(workRequests.length).toBeGreaterThan(0);
			expect(JSON.stringify(workRequests)).toContain("SYNTHETIC_WORK_RULE");
			expect(JSON.stringify(workRequests)).not.toContain("SYNTHETIC_CHAT");
			expect(JSON.stringify(workRequests)).not.toMatch(/chat_soul|SYNTHETIC_STYLED_HISTORY/);
			expect(JSON.stringify(workRequests)).not.toContain("只留在聊天窗的私人开场");
			const personal = f.requests.filter(request => !workRequests.includes(request));
			expect(JSON.stringify(personal)).toContain("SYNTHETIC_CHAT_USER");
			expect(JSON.stringify(personal)).toContain("SYNTHETIC_CHAT_SOUL");
			expect(JSON.stringify(personal)).not.toContain("SYNTHETIC_WORK_RULE");
			expect(JSON.stringify(personal)).not.toContain("WORK_REPORT_ONLY");
			const echo = await client.execute({
				...base,
				commandId: "profile-echo",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "测试个性化历史。",
			});
			expect(echo.data?.sidechat).toMatchObject({ replyText: "SYNTHETIC_CHAT_USER" });
			const revoked = await client.execute({
				...base,
				commandId: "revoke-profile",
				type: "personal.access",
				destinationId: profile.destination!.id,
				allow: false,
			});
			expect(revoked.ok, revoked.message).toBe(true);
			const after = await client.execute({
				...base,
				commandId: "reply-after-revoke",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "测试撤回后的聊天。",
			});
			expect(after.ok, after.message).toBe(true);
			expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain("SYNTHETIC_CHAT");
			expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("chat_soul");
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
