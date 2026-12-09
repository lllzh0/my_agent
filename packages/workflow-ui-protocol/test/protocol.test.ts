import { expect, test } from "bun:test";
import {
	GUI_PROTOCOL_VERSION,
	GuiProtocolError,
	isGuiEventPayload,
	parseGuiCommand,
	parseGuiTicket,
	parseProjectApplyCommand,
	parseUiStateUpdate,
	type GuiCommand,
	type WorkspaceScope,
	type RuntimeScope,
} from "../src";

const workspace: WorkspaceScope = { kind: "workspace", projectId: "project-1" };
const runtime: RuntimeScope = {
	kind: "runtime",
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 1,
};

type OmitMeta<T> = T extends GuiCommand ? Omit<T, "v" | "commandId" | "controllerId"> : never;
type CommandBody = OmitMeta<GuiCommand>;

function command(value: CommandBody): GuiCommand {
	return {
		v: GUI_PROTOCOL_VERSION,
		commandId: `command-${Math.random().toString(36).slice(2)}`,
		controllerId: "controller-1",
		...value,
	} as GuiCommand;
}

function expectProtocolError(run: () => unknown, code?: GuiProtocolError["code"]): void {
	try {
		run();
		throw new Error("expected a GuiProtocolError");
	} catch (error) {
		expect(error).toBeInstanceOf(GuiProtocolError);
		if (code) expect((error as GuiProtocolError).code).toBe(code);
	}
}

test("accepts workspace and runtime commands after validation", () => {
	const read = parseGuiCommand(
		command({ type: "sessions.read", target: workspace, session: { presetId: "default", sessionId: "s1" } }),
	);
	expect(read.type).toBe("sessions.read");
	const submit = parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "你好" }));
	expect(submit.type).toBe("chat.submit");
	expect(submit.target.kind).toBe("runtime");
});

test("covers every payload-free command type", () => {
	const workspaceTypes = [
		"sessions.list",
		"sessions.new",
		"resources.read",
		"traces.list",
		"project.read",
		"jobs.list",
	] as const;
	for (const type of workspaceTypes) parseGuiCommand(command({ type, target: workspace }));
	const runtimeTypes = ["chat.stop", "goal.read", "goal.pause", "goal.drop"] as const;
	for (const type of runtimeTypes) parseGuiCommand(command({ type, target: runtime }));
	expect(workspaceTypes).toHaveLength(6);
});

test("rejects the wrong protocol version", () => {
	expectProtocolError(
		() => parseGuiCommand({ ...command({ type: "sessions.list", target: workspace }), v: 2 }),
		"bad_version",
	);
});

test("only known project memory modes can be submitted against a workspace revision", () => {
	const change = {
		...command({ type: "project.read", target: workspace }),
		type: "memory.apply",
		expectedRevision: 3,
		command: { type: "setMode", mode: "review" },
	};
	expect(parseGuiCommand(change).type).toBe("memory.apply");
	expectProtocolError(() => parseGuiCommand({ ...change, command: { type: "setMode", mode: "random" } }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...change, target: runtime }), "bad_target");
	expectProtocolError(() =>
		parseGuiCommand({ ...change, command: { type: "approve", id: "candidate", text: "other" } }),
	);
});

test("rejects missing or blank command identity", () => {
	expectProtocolError(() =>
		parseGuiCommand({ ...command({ type: "sessions.list", target: workspace }), commandId: "" }),
	);
	expectProtocolError(() =>
		parseGuiCommand({ ...command({ type: "sessions.list", target: workspace }), controllerId: "  " }),
	);
});

test("personal memory accepts clearing a file and requires a server-issued destination identity to authorize", () => {
	const digest = "c".repeat(64);
	const clear = command({ type: "personal.save", target: runtime, document: "soul", text: "", revision: digest });
	expect(parseGuiCommand(clear)).toMatchObject({ type: "personal.save", text: "" });
	const consent = command({ type: "personal.access", target: runtime, destinationId: digest, allow: true });
	expect(parseGuiCommand(consent)).toMatchObject({ destinationId: digest, allow: true });
	expectProtocolError(() => parseGuiCommand({ ...consent, destinationId: "https://model.example" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...consent, target: workspace }), "bad_target");
});

test("rejects unknown commands instead of guessing", () => {
	expectProtocolError(
		() => parseGuiCommand(command({ type: "files.delete" as never, target: workspace })),
		"unknown_command",
	);
});

test("session organization requires a workspace, a session key and a bounded action", () => {
	const change = {
		...command({ type: "sessions.list", target: workspace }),
		type: "sessions.organize",
		session: { presetId: "default", sessionId: "s1" },
		action: { kind: "rename", title: "调查结果" },
	};
	expect(parseGuiCommand(change)).toMatchObject({ type: "sessions.organize", action: change.action });
	expectProtocolError(() => parseGuiCommand({ ...change, target: runtime }), "bad_target");
	expectProtocolError(() => parseGuiCommand({ ...change, action: { kind: "rename", title: "   " } }), "bad_field");
	expectProtocolError(
		() => parseGuiCommand({ ...change, action: { kind: "archive", archived: "false" } }),
		"bad_field",
	);
	expectProtocolError(() => parseGuiCommand({ ...change, action: { kind: "delete" } }), "bad_field");
	expect(parseGuiCommand({ ...change, action: { kind: "delete", confirmed: true } })).toMatchObject({
		action: { kind: "delete", confirmed: true },
	});
	expectProtocolError(
		() => parseGuiCommand({ ...change, session: { ...change.session, path: "E:/foreign/session.jsonl" } }),
		"bad_field",
	);
});

test("rejects a runtime command carrying a workspace target and vice versa", () => {
	expectProtocolError(
		() => parseGuiCommand(command({ type: "chat.submit", target: workspace, text: "hi" } as never)),
		"bad_target",
	);
	expectProtocolError(
		() => parseGuiCommand(command({ type: "sessions.list", target: runtime } as never)),
		"bad_target",
	);
});

test("rejects malformed runtime scope generations", () => {
	for (const generation of [undefined, -1, 1.5, "1"]) {
		expectProtocolError(() =>
			parseGuiCommand(command({ type: "chat.stop", target: { ...runtime, generation } as never } as never)),
		);
	}
});

test("rejects empty and oversized chat text", () => {
	expectProtocolError(() => parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "   " })));
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "x".repeat(100_001) })),
	);
});

test("validates session references", () => {
	expectProtocolError(() =>
		parseGuiCommand(
			command({ type: "sessions.read", target: workspace, session: { presetId: "", sessionId: "s1" } }),
		),
	);
	expectProtocolError(() =>
		parseGuiCommand(
			command({
				type: "sessions.read",
				target: workspace,
				session: { presetId: "default", sessionId: "s1", path: "/etc/passwd" },
			} as never),
		),
	);
});

test("accepts only whitelisted interaction answers", () => {
	const approval = parseGuiCommand(
		command({
			type: "interaction.answer",
			target: runtime,
			requestId: "request-1",
			answer: { kind: "approval", decision: "once" },
		}),
	);
	expect(approval.type).toBe("interaction.answer");
	const cancelled = parseGuiCommand(
		command({
			type: "interaction.answer",
			target: runtime,
			requestId: "request-2",
			answer: { kind: "question", status: "cancelled" },
		}),
	);
	expect(cancelled.type).toBe("interaction.answer");
	expectProtocolError(() =>
		parseGuiCommand(
			command({
				type: "interaction.answer",
				target: runtime,
				requestId: "request-3",
				answer: { kind: "approval", decision: "always" } as never,
			}),
		),
	);
	expectProtocolError(() =>
		parseGuiCommand(
			command({
				type: "interaction.answer",
				target: runtime,
				requestId: "request-4",
				answer: { kind: "question", status: "answered", value: 1 } as never,
			}),
		),
	);
});

test("validates model selection and permissions", () => {
	parseGuiCommand(
		command({ type: "model.select", target: runtime, model: { provider: "opencode-go", id: "deepseek-v4.1-flash" } }),
	);
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "model.select", target: runtime, model: { provider: "opencode-go", id: "" } })),
	);
	parseGuiCommand(command({ type: "permissions.set", target: runtime, mode: "manual" }));
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "permissions.set", target: runtime, mode: "root" as never })),
	);
});

test("never accepts credential-shaped payload fields", () => {
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "model.select",
					target: runtime,
					model: { provider: "opencode-go", id: "m", apiKey: "secret" },
				} as never),
			),
		"forbidden_payload",
	);
	expectProtocolError(() =>
		parseGuiCommand({
			...(command({ type: "sessions.list", target: workspace }) as unknown as Record<string, unknown>),
			env: { KEY: "value" },
		}),
	);
});

test("rejects non-object input", () => {
	expectProtocolError(() => parseGuiCommand("sessions.list"), "not_object");
	expectProtocolError(() => parseGuiCommand(null), "not_object");
	expectProtocolError(() => parseGuiCommand([]), "not_object");
});

test("validates ticket payloads", () => {
	expect(parseGuiTicket({ ticket: "abc_DEF-123" })).toBe("abc_DEF-123");
	expectProtocolError(() => parseGuiTicket({ ticket: "bad ticket!" }));
	expectProtocolError(() => parseGuiTicket({}));
});

test("event payload guard rejects other versions", () => {
	expect(isGuiEventPayload({ v: GUI_PROTOCOL_VERSION, type: "snapshot" })).toBe(true);
	expect(isGuiEventPayload({ v: 2, type: "snapshot" })).toBe(false);
	expect(isGuiEventPayload({ type: "snapshot" })).toBe(false);
});

test("project.apply accepts only whitelisted user commands", () => {
	const parsed = parseGuiCommand(
		command({
			type: "project.apply",
			target: workspace,
			expectedRevision: 3,
			command: { type: "create", title: "接入登录" },
		}),
	);
	expect(parsed.type).toBe("project.apply");
	expect(parsed.type === "project.apply" ? parsed.expectedRevision : -1).toBe(3);
	expect(() =>
		parseGuiCommand(
			command({
				type: "project.apply",
				target: workspace,
				expectedRevision: -1,
				command: { type: "create", title: "t" },
			}),
		),
	).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ type: "stage", taskId: "t", stage: "done" })).toThrow(GuiProtocolError);
	expect(() =>
		parseProjectApplyCommand({ type: "accept", taskId: "t", evidence: { kind: "agent", summary: "模型完成" } }),
	).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ type: "create", title: "t", apiKey: "secret" })).toThrow(GuiProtocolError);
});

test("a task update can clear its description while an omitted field leaves it alone", () => {
	const cleared = parseProjectApplyCommand({ type: "update", taskId: "t", description: "" });
	const unchanged = parseProjectApplyCommand({ type: "update", taskId: "t", title: "新标题" });
	expect(cleared).toHaveProperty("description", "");
	expect(unchanged).not.toHaveProperty("description");
});

test("ui.save validates draft keys, deletion and bounds", () => {
	const key = { presetId: "default", sessionId: "session-1", channelId: "main" };
	const parsed = parseGuiCommand(
		command({ type: "ui.save", target: workspace, expectedRevision: 0, update: { drafts: [{ key, text: "草稿" }] } }),
	);
	expect(parsed.type).toBe("ui.save");
	expect(parseUiStateUpdate({ drafts: [{ key, text: null }] }).drafts?.[0]?.text).toBeNull();
	expect(() => parseUiStateUpdate({ drafts: [{ key: { ...key, channelId: " " }, text: "x" }] })).toThrow(
		GuiProtocolError,
	);
	expect(() => parseUiStateUpdate({ drafts: [{ key, text: "x".repeat(100_001) }] })).toThrow(GuiProtocolError);
	expect(() => parseUiStateUpdate({ view: { panel: "unknown" } })).toThrow(GuiProtocolError);
});

test("chat work status is restricted to the requested runtime channel", () => {
	const request = command({ type: "sidechat.work", target: runtime, channelId: "personal" });
	expect(parseGuiCommand(request)).toMatchObject({ type: "sidechat.work", target: runtime, channelId: "personal" });
	expectProtocolError(() => parseGuiCommand({ ...request, target: workspace }));
	expectProtocolError(() => parseGuiCommand({ ...request, channelId: "" }));
});

test("Soul selection accepts only built-in IDs in a runtime chat group", () => {
	const request = command({ type: "sidechat.soul.set", target: runtime, channelId: "personal", soul: "dry-humor" });
	expect(parseGuiCommand(request)).toMatchObject({
		type: "sidechat.soul.set",
		channelId: "personal",
		soul: "dry-humor",
	});
	expectProtocolError(() => parseGuiCommand({ ...request, soul: "Use an arbitrary prompt" }));
	expectProtocolError(() => parseGuiCommand({ ...request, target: workspace }));
	expectProtocolError(() => parseGuiCommand({ ...request, channelId: "" }));
});

test("task next-step input is optional, bounded and explicitly clearable", () => {
	expect(parseProjectApplyCommand({ type: "create", title: "t", nextStep: "核对证据" })).toHaveProperty(
		"nextStep",
		"核对证据",
	);
	expect(parseProjectApplyCommand({ type: "create", title: "t", nextStep: "" })).toHaveProperty("nextStep", "");
	expect(parseProjectApplyCommand({ type: "update", taskId: "t", nextStep: "" })).toHaveProperty("nextStep", "");
	expect(parseProjectApplyCommand({ type: "update", taskId: "t" })).not.toHaveProperty("nextStep");
	expect(() => parseProjectApplyCommand({ type: "update", taskId: "t", nextStep: 23 })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ type: "create", title: "t", nextStep: "长".repeat(241) })).toThrow(
		GuiProtocolError,
	);
});

test("starting a task validates its target and exact preset-qualified session", () => {
	const command = { type: "startSession", taskId: "t", session: { presetId: "p", sessionId: "s" } } as const;
	expect(parseProjectApplyCommand(command)).toEqual(command);
	expect(() => parseProjectApplyCommand({ ...command, taskId: "" })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ ...command, session: { sessionId: "s" } })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ ...command, stage: "done" })).toThrow(GuiProtocolError);
});
