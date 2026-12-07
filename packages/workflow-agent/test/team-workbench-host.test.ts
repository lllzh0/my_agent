import { expect, test } from "bun:test";
import * as path from "node:path";
import { fixture, HOST_TEST_TIMEOUT, type WireRequest } from "./helpers";

type HostRun = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["run"]>>;

function resultTexts(run: HostRun, name: string) {
	const messages = run.result.messages as {
		role: string;
		toolName?: string;
		content: { text?: string }[];
	}[];
	return messages
		.filter(message => message.role === "toolResult" && message.toolName === name)
		.map(message => message.content.map(part => part.text ?? "").join(""));
}

function resultMessages(run: HostRun, name: string) {
	return resultTexts(run, name).map(text => JSON.parse(text));
}

test(
	"the opt-in host dispatches a read-only member and retains its checked report on resume",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.cwd, "source.txt"), "RECOVERY_SOURCE");
			let rootSession: string | null | undefined;
			let childTools: string[] | undefined;
			f.respond((body: WireRequest, sessionId) => {
				rootSession ??= sessionId;
				const results = body.messages.filter(message => message.role === "tool");
				if (sessionId !== rootSession) {
					childTools ??= body.tools?.map(tool => tool.function.name);
					if (!results.length) return { call: { name: "read", arguments: { path: "source.txt" } } };
					const verified = String(results[0].content).includes("RECOVERY_SOURCE");
					return {
						text: JSON.stringify({
							outcome: verified ? "complete" : "blocked",
							summary: verified ? "Recovery source confirmed" : "Could not read recovery source",
							evidence: verified ? [{ reference: "source.txt:1", finding: "RECOVERY_SOURCE" }] : [],
							checks: [],
							remaining: [],
						}),
					};
				}
				if (!body.tools?.some(tool => tool.function.name === "team_spawn")) return { text: "Team unavailable" };
				if (!results.length)
					return {
						call: {
							name: "team_spawn",
							arguments: {
								role: "explorer",
								name: "Recovery reader",
								task: "Inspect source.txt",
								contract: {
									scope: ["source.txt"],
									deliverable: "Recovery evidence",
									stopWhen: "First line checked",
								},
							},
						},
					};
				if (results.length === 1) {
					const { id } = JSON.parse(String(results[0].content));
					return { call: { name: "team_wait", arguments: { ids: [id], includeEvidence: true } } };
				}
				return { text: "Report collected" };
			});
			const run = await f.run({ collaboration: true, approve: true });
			expect(run.code, run.stderr).toBe(0);
			expect(run.result.tools).toContain("team_spawn");
			expect(run.result.tools).toContain("write");
			expect(childTools?.toSorted()).toEqual([
				"find",
				"grep",
				"ls",
				"read",
				"read_document",
				"read_source",
				"search_source",
				"team_case",
				"team_read",
				"team_send",
			]);
			const [wait] = resultMessages(run, "team_wait");
			expect(wait).toMatchObject({
				reason: "completed",
				pendingIds: [],
				members: [
					{
						status: "completed",
						report: {
							status: "valid",
							data: {
								outcome: "complete",
								summary: "Recovery source confirmed",
								evidence: [{ reference: "source.txt:1", finding: "RECOVERY_SOURCE" }],
							},
						},
					},
				],
			});
			const id = wait.members[0].id;
			f.respond(body =>
				body.messages.filter(message => message.role === "tool").length === 2
					? { call: { name: "team_read", arguments: { id, archived: true } } }
					: { text: "Previous report read" },
			);
			const resumed = await f.run({ collaboration: true, resume: run.result.sessionFile });
			expect(resumed.code, resumed.stderr).toBe(0);
			expect(resultMessages(resumed, "team_read")[0]).toMatchObject({
				id,
				report: { status: "valid", data: { summary: "Recovery source confirmed" } },
			});
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"new workbench sessions stop the previous session's live members and cannot read its reports",
	async () => {
		const f = await fixture();
		try {
			f.stallChild();
			let id: string | undefined;
			f.respond(body => {
				const user = JSON.stringify(body.messages.findLast(message => message.role === "user")?.content);
				const result = body.messages.findLast(message => message.role === "tool");
				if (user.includes("Inspect the second session"))
					return result
						? { text: "Already checked the second session" }
						: { call: { name: "team_read", arguments: { id, archived: true } } };
				if (result) {
					id = (JSON.parse(String(result.content)) as { id: string }).id;
					// Give the child time to enter its intentionally stalled provider request.
					return { text: "First session submitted", delayMs: 1200 };
				}
				return {
					call: {
						name: "team_spawn",
						arguments: { role: "reviewer", name: "Pending reviewer", task: "STALL_CHILD" },
					},
				};
			});
			const switched = await f.run({
				collaboration: true,
				action: "product-new",
				promptsBefore: ["Dispatch one reviewer"],
				promptAfterCommands: "Inspect the second session",
			});
			expect(switched.code, switched.stderr).toBe(0);
			expect(switched.result.actionResult.error).toBe("");
			expect(await Bun.file(path.join(f.home, "child-request-received")).exists()).toBe(true);
			expect(switched.result.stateSessionId).not.toBe(switched.result.actionResult.source.id);
			expect(resultTexts(switched, "team_read")[0]).toContain("找不到协作实例");
			const oldFile = switched.result.actionResult.source.file;
			f.respond(body =>
				body.messages.filter(message => message.role === "tool").length === 1
					? { call: { name: "team_read", arguments: { id, archived: true } } }
					: { text: "Previous member inspected" },
			);
			const resumed = await f.run({ collaboration: true, resume: oldFile });
			expect(resumed.code, resumed.stderr).toBe(0);
			expect(resultMessages(resumed, "team_read")[0]).toMatchObject({ id, status: "cancelled", partial: true });
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"default and light hosts keep the existing tool catalog",
	async () => {
		const f = await fixture();
		try {
			const ordinary = await f.run();
			expect(ordinary.code, ordinary.stderr).toBe(0);
			expect(ordinary.result.tools).toContain("read");
			expect(ordinary.result.tools.filter((tool: string) => tool.startsWith("team_"))).toEqual([]);
			const light = await f.run({ light: true, collaboration: true });
			expect(light.code, light.stderr).toBe(0);
			expect(light.result.tools).toEqual([]);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
