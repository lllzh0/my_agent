import type { CodeModeControl } from "../code-mode/control";
import type { Config } from "../config/config";
import type { Resources } from "./resources";
import type { Policy } from "../policy/policy";
import type { ChangeJournal } from "../changes/journal";
import type { Workflow } from "../workflow/workflow";
import type { Research } from "../research/research";
import type { Supervisor } from "../processes/supervisor";
import type { Sandbox } from "../processes/sandbox";
import type { ManagedMcp } from "../mcp/manager";
import type { ProductSessions } from "./sessions";

import type { ProductReview } from "../review/runner";
import type { ProductModels } from "../models/controller";
import type { LiveResources } from "./live-resources";
import type { ModelTraces } from "../diagnostics/model-trace";
import type { PresetIdentity } from "../presets/presets";
import type { PresetHandoff } from "../presets/handoff-client";
import type { TemporaryTools } from "./temporary-tools";
import type { TemporaryAccess } from "./temporary-access";
import type { TemporarySkills } from "../skills/temporary";
import type { TemporaryMcp } from "../mcp/temporary";
import type { ProductUI } from "../control/interactions";
import type { Collaboration } from "../collaboration/controller";

export interface RunState {
	home: string;
	cwd: string;
	stateDir: string;
	sessionId: string;
	light: boolean;
	preset?: PresetIdentity;
	sessionDirectory?: string;
	config: Config;
	resources: Resources;
	policy: Policy;
	journal: ChangeJournal;
	workflow: Workflow;
	research: Research;
	jobs: Supervisor;
	sandbox: Sandbox;
	mcp: ManagedMcp;
	team?: Collaboration;
	turn: string;
	sessions?: ProductSessions;
	models?: ProductModels;
	review?: ProductReview;
	liveResources?: LiveResources;
	toolAccess?: TemporaryTools;
	access?: TemporaryAccess;
	skillAccess?: TemporarySkills;
	mcpAccess?: TemporaryMcp;
	traces?: ModelTraces;
	codeMode?: CodeModeControl;
	/** Non-terminal interaction surface; absent keeps the original terminal behavior. */
	ui?: ProductUI;
	handoff?: PresetHandoff;
	snapshotWritable?: boolean;
}
