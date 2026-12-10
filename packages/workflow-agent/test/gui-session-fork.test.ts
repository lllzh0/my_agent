import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { GUI_PROTOCOL_VERSION, type TranscriptPage } from "@z9t/workflow-ui-protocol";
import { GuiWorkerClient } from "../src/gui/worker-client";
import { forkToCompletedTurn } from "../src/runtime/session-fork";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

function reply(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "fixture",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

test.each([
	{ mode: "latest completed turn", explicit: false, expected: ["one", "first answer", "two", "second answer"] },
	{ mode: "selected earlier turn", explicit: true, expected: ["one", "first answer"] },
])("forking the $mode keeps only that conversation prefix and preserves the source", async ({ explicit, expected }) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-session-fork-"));
	const source = SessionManager.create(root, root);
	let detached: SessionManager | undefined;
	let fork: SessionManager | undefined;
	try {
		source.appendMessage({ role: "user", content: "one", timestamp: Date.now() });
		const first = source.appendMessage(reply("first answer"));
		source.appendMessage({ role: "user", content: "two", timestamp: Date.now() });
		source.appendMessage(reply("second answer"));
		source.appendMessage({ role: "user", content: "three", timestamp: Date.now() });
		const interrupted = source.appendMessage(reply("partial answer", "aborted"));
		await source.ensureOnDisk();
		const sourceFile = source.getSessionFile()!;
		const before = await Bun.file(sourceFile).text();
		detached = await SessionManager.open(sourceFile, root, undefined, { suppressBreadcrumb: true });
		expect(() => forkToCompletedTurn(detached!, interrupted)).toThrow("已完成");
		const forkFile = forkToCompletedTurn(detached, explicit ? first : undefined);
		await detached.flush();
		fork = await SessionManager.open(forkFile, root, undefined, { suppressBreadcrumb: true });
		expect(fork.getSessionId()).not.toBe(source.getSessionId());
		expect(fork.getHeader()?.parentSession).toBe(sourceFile);
		expect(
			fork
				.buildSessionContext()
				.messages.flatMap(message =>
					!("content" in message)
						? []
						: typeof message.content === "string"
							? [message.content]
							: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
				),
		).toEqual([...expected]);
		expect(await Bun.file(sourceFile).text()).toBe(before);
	} finally {
		await Promise.all([source.close(), detached?.close(), fork?.close()]);
		await fs.rm(root, { recursive: true, force: true });
	}
});

test(
	"the worker activates a fork of the current session and rejects commands for the old generation",
	async () => {
		const f = await fixture();
		let client: GuiWorkerClient | undefined;
		try {
			const prompt = "Carry this conversation into the fork.";
			const seeded = await f.run({ action: "commands", promptsBefore: [prompt], commands: [] });
			expect(seeded.code, seeded.stderr).toBe(0);
			const sourceFile: string = seeded.result.sessionFile;
			const previousKey = process.env.PRODUCT_TEST_KEY;
			try {
				process.env.PRODUCT_TEST_KEY = "local-fixture-key";
				client = GuiWorkerClient.spawn({
					home: f.home,
					cwd: f.cwd,
					resume: sourceFile,
					readyTimeoutMs: HOST_TEST_TIMEOUT,
				});
			} finally {
				if (previousKey === undefined) delete process.env.PRODUCT_TEST_KEY;
				else process.env.PRODUCT_TEST_KEY = previousKey;
			}
			const scope = await client.waitReady().catch(error => {
				throw new Error(client?.stderrTail || "GUI worker startup failed", { cause: error });
			});
			const session = { presetId: scope.runtime.presetId, sessionId: scope.runtime.sessionId };
			const meta = () =>
				({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					target: scope.workspace,
				}) as const;
			const sourcePage = await client.execute({ ...meta(), type: "sessions.read", session });
			expect(sourcePage.ok, sourcePage.message).toBe(true);
			const sourceBefore = await Bun.file(sourceFile).text();
			const providerCalls = f.requests.length;
			const result = await client.execute({ ...meta(), type: "sessions.fork", session });
			expect(result.ok, result.message).toBe(true);
			const active = (await client.snapshot()).runtime;
			if (!active) throw new Error("分支会话未激活");
			expect(active.session.sessionId).not.toBe(session.sessionId);
			const forkPage = await client.execute({ ...meta(), type: "sessions.read", session: active.session });
			expect(forkPage.ok, forkPage.message).toBe(true);
			const original = sourcePage.data?.page as TranscriptPage | undefined;
			const fork = forkPage.data?.page as TranscriptPage | undefined;
			expect(original?.entries).toContainEqual(expect.objectContaining({ role: "user", text: prompt }));
			expect(fork?.entries).toEqual(original?.entries);
			expect(await Bun.file(sourceFile).text()).toBe(sourceBefore);
			const stale = await client.execute({
				...meta(),
				type: "chat.submit",
				target: scope.runtime,
				text: "Stale input",
			});
			expect(stale.ok).toBe(false);
			expect(f.requests).toHaveLength(providerCalls);
		} finally {
			await client?.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
