import type { Api } from "@oh-my-pi/pi-ai";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";

export type Role = "coordinator" | "explorer" | "researcher" | "reviewer";
export type ModelRole = Role | "decider";
export interface TeamModelChoice {
	model?: string;
	effort?: ConfiguredThinkingLevel;
}
/** Connection identity only: credential values never enter team records. */
export interface TeamModelSelection {
	model: string;
	provider: string;
	id: string;
	api: Api;
	baseUrl: string;
	apiKeyEnv: string;
	effort?: ConfiguredThinkingLevel;
	modelSource: "instance" | "role" | "root" | "legacy-root";
	effortSource: "instance" | "role" | "root" | "selected-model-default";
}
export interface SpawnSpec extends TeamModelChoice {
	role: string;
	name: string;
	task: string;
	contract?: AssignmentContract;
}
export interface AssignmentContract {
	scope: string[];
	deliverable: string;
	stopWhen: string;
}
/** Model claims only. Schema validation does not check evidence or execute checks. */
export interface WorkReport {
	outcome: "complete" | "partial" | "blocked";
	summary: string;
	evidence: { reference: string; finding: string }[];
	checks: { description: string; result: "passed" | "failed" | "not_run"; reference?: string }[];
	remaining: string[];
}
export interface MemberReport {
	turn: number;
	status: "valid" | "invalid";
	data?: WorkReport;
	error?: string;
}
export interface ReportPreview extends Omit<MemberReport, "data"> {
	summary?: string;
	outcome?: WorkReport["outcome"];
	dataOmitted: boolean;
	data?: WorkReport;
}
export interface MemberPreview extends Omit<Member, "report"> {
	outputOmitted?: boolean;
	report?: ReportPreview;
}
export type MemberStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted";
export type MemberPhase = "starting" | "working" | "cleaning";
export interface MemberEvent {
	seq: number;
	memberId: string;
	groupId: string;
	at: number;
	status: MemberStatus;
	phase?: MemberPhase;
	turns: number;
}
export interface MemberEventPage {
	events: MemberEvent[];
	nextCursor: number;
	hasMore: boolean;
	truncatedEarlier: boolean;
}
export interface TeamSettings {
	enabled: boolean;
	maxParallel: number;
	maxMembers: number;
	maxDepth: number;
	maxTurns: number;
	maxRequests: number;
	maxRuntimeMs: number;
	models?: Partial<Record<ModelRole, TeamModelChoice>>;
	groupBudget?: GroupBudget;
}
export interface GroupBudget {
	maxCalls: number;
	maxTokens: number;
	maxRuntimeMs: number;
	countCachedTokens?: boolean;
}
export type BudgetActor = "root" | "member" | "decision";
export interface GroupCall {
	actor: BudgetActor;
	runId: string;
	tokens?: number;
	uncachedTokens?: number;
	cost?: number;
	/** One response observation, even when token evidence is unavailable. */
	usageObserved?: boolean;
	model?: string;
	effort?: string;
}
export interface GroupLedger {
	id: string;
	objective: string;
	limits: GroupBudget;
	status: "ready" | "running" | "stopped" | "interrupted" | "exhausted";
	elapsedMs: number;
	startedAt?: number;
	reason?: string;
	calls: Record<string, GroupCall>;
}
export interface Member {
	id: string;
	groupId: string;
	parentId: string;
	role: Role;
	name: string;
	task: string;
	contract?: AssignmentContract;
	objective: string;
	rootTurn: string;
	depth: number;
	status: MemberStatus;
	phase?: MemberPhase;
	createdAt: string;
	turns: number;
	requests: number;
	tokens: number;
	cost: number;
	cursor: number;
	output: string;
	/** Original character count before storage/preview limits; absent in older records. */
	outputChars?: number;
	outputTruncated?: boolean;
	report?: MemberReport;
	/** A self-reported finding sent to this member's parent, not a verified final report. */
	checkpoint?: string;
	partial?: boolean;
	elapsedMs?: number;
	error?: string;
	currentTool?: string;
	modelSelection?: TeamModelSelection;
	/** Receipt for the latest terminal turn/status notification, not the text inbox cursor. */
	lastNotified?: string;
}
export interface TeamMessage {
	seq: number;
	from: string;
	to: string;
	text: string;
}
export interface TeamWaitOptions {
	ids?: string[];
	mode?: "any" | "all";
	/** Opaque snapshot cursor; distinct from team_read's numeric inbox cursor. */
	cursor?: string;
	timeoutMs?: number;
	includeEvidence?: boolean;
}
export interface TeamWaitResult {
	groupId: string;
	mode: "any" | "all";
	reason: "completed" | "timeout" | "group_changed" | "closed";
	members: MemberPreview[];
	pendingIds: string[];
	nextCursor: string;
}
export interface MemberStopResult {
	groupId: string;
	targetId: string;
	cancelledIds: string[];
}
export interface EvidenceInput {
	path?: string;
	sourceId?: string;
	offset?: number;
	limit?: number;
}
export interface Evidence {
	id: string;
	location: string;
	hash: string;
	text: string;
	version: string;
	ref: EvidenceInput;
}
export interface Position {
	claim: string;
	basis: string;
	counterexample: string;
	changeIf: string;
	evidence: Evidence[];
}
export type Verdict = "A" | "B" | "alternative" | "needs_evidence" | "needs_user";
export interface Decision {
	by: "model" | "user";
	verdict: Verdict;
	reason: string;
	evidenceIds: string[];
	verification: string;
}
export interface Dispute {
	id: string;
	groupId: string;
	question: string;
	objective: string;
	parties: [string, string];
	labels: [string, string];
	scope: string[];
	positions: Record<string, Position>;
	status: "open" | "deciding" | "needs_evidence" | "needs_user" | "decided";
	attempts: number;
	packetHashes: string[];
	decision?: Decision;
	error?: string;
	createdAt: string;
}
export interface AgentResult {
	output: string;
	/** Includes upstream native truncation; a parseable tail is still incomplete. */
	outputTruncated?: boolean;
	/** Original size when the runner observed it; unknown after truncation without metadata. */
	outputChars?: number;
	partial?: boolean;
	requests: number;
	tokens: number;
	cost: number;
	error?: string;
	cancelled?: boolean;
}
export interface TeamUsage {
	requests: number;
	tokens: number;
	cost: number;
}
export interface AgentRun {
	id: string;
	groupId: string;
	role: ModelRole;
	name: string;
	task: string;
	member?: Member;
	modelSelection?: TeamModelSelection;
	signal: AbortSignal;
	maxRequests: number;
	onProgress: (requests: number, tokens: number, currentTool?: string) => void;
	onPhase?: (phase: MemberPhase) => void;
}
export type AgentRunner = (run: AgentRun) => Promise<AgentResult>;
