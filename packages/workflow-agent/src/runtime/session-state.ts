import * as path from "node:path";
import type { Config } from "../config/config";
import { contained, type Policy } from "../policy/policy";
import { Sandbox } from "../processes/sandbox";
import { Supervisor } from "../processes/supervisor";
import { ManagedMcp } from "../mcp/manager";
import { ChangeJournal } from "../changes/journal";
import { Research } from "../research/research";
import { Workflow } from "../workflow/workflow";
import { Diagnostics } from "../diagnostics/errors";
import { Collaboration } from "../collaboration/controller";
import { previousWorkspaceRoots } from "../workspace-moves";

export interface SessionRuntime {
	sessionId: string;
	stateDir: string;
	sandbox: Sandbox;
	jobs: Supervisor;
	mcp: ManagedMcp;
	journal: ChangeJournal;
	research: Research;
	workflow: Workflow;
	diagnostics: Diagnostics;
	team?: Collaboration;
}

export function sessionStateDirectory(home: string, sessionId: string): string {
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error("会话 ID 格式无效");
	return path.join(home, "state", sessionId);
}

export async function closeSessionRuntime(runtime: SessionRuntime): Promise<void> {
	// Members can be using the team's research cache until their cancellation finishes.
	const [teamClosed] = await Promise.allSettled([runtime.team?.close()]);
	const mcpClosed = runtime.mcp.close();
	// Windows ACLs belong to the sandbox session: release them after stdio exits.
	if (process.platform === "win32") await mcpClosed.catch(() => undefined);
	const results = await Promise.allSettled([
		mcpClosed,
		runtime.jobs.close(),
		runtime.diagnostics.flush(),
		runtime.journal.close(),
		runtime.research.close(),
	]);
	const failed = [teamClosed, ...results].find(result => result.status === "rejected");
	if (failed?.status === "rejected") throw failed.reason;
}

export async function openSessionRuntime(
	home: string,
	cwd: string,
	sessionId: string,
	config: Config,
	light: boolean,
	policy: Policy,
	collaboration = false,
): Promise<SessionRuntime> {
	const stateDir = sessionStateDirectory(home, sessionId);
	const previousRoots = await previousWorkspaceRoots(home, cwd);
	const team = collaboration && !light ? await Collaboration.open(stateDir) : undefined;
	const assertTeamWrite = team ? () => team.cases?.assertWriteAllowed() : undefined;
	const sandbox = new Sandbox(
		cwd,
		stateDir,
		config.permissions.allowNetwork ? config.sandbox.allowedDomains : [],
		policy.settings.readRoots,
		home,
		config.permissions.writeRoots,
		policy.managedSkillReadRoots,
	);
	sandbox.fullAccess = policy.approvalMode === "full";
	const research = new Research(stateDir, config.search);
	const runtime: SessionRuntime = {
		sessionId,
		stateDir,
		sandbox,
		jobs: new Supervisor(stateDir, cwd, policy, sandbox, config.execution?.envNames, assertTeamWrite),
		mcp: new ManagedMcp(config.mcpServers, policy, sandbox, cwd, stateDir, light, research, assertTeamWrite),
		journal: new ChangeJournal(
			stateDir,
			cwd,
			async target => {
				await policy.resolvePath(target, "write");
				team?.cases?.assertWriteAllowed(target);
			},
			target => {
				if (previousRoots.some(root => contained(root, target)))
					throw new Error("这条修改记录仍指向搬移前的目录。请在新工作区查看差异并手动恢复。");
			},
		),
		research,
		workflow: new Workflow(path.join(stateDir, "workflow.json")),
		diagnostics: new Diagnostics(stateDir),
		team,
	};
	const loaded = await Promise.allSettled([
		runtime.jobs.load(),
		runtime.journal.load(),
		runtime.research.load(),
		runtime.workflow.load(),
		runtime.diagnostics.load(),
	]);
	const failed = loaded.find(result => result.status === "rejected");
	if (failed?.status === "rejected") {
		await closeSessionRuntime(runtime);
		throw failed.reason;
	}
	return runtime;
}
