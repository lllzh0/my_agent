import type { ProjectFragmentRef, ProjectFragmentWire, SessionKey } from "@z9t/workflow-ui-protocol";

export const PROJECT_SCHEMA_VERSION = 1;
export const UI_STATE_SCHEMA_VERSION = 1;
export const MAX_FOCUSED_TASKS = 3;

export type ProjectStage = "queued" | "active" | "review" | "done";
export type ProjectEvidenceKind = "agent" | "check" | "user";
export type ProjectWaitingKind = "user" | "approval" | "answer" | "dependency";

export interface SessionLink extends SessionKey {
	linkedAt: number;
}

export interface ProjectEvidence {
	kind: ProjectEvidenceKind;
	summary: string;
	at: number;
	/** Optional session that produced the evidence. */
	session?: SessionKey;
}

export interface ProjectWaiting {
	kind: ProjectWaitingKind;
	reason: string;
}

export interface ProjectTask {
	number?: number;
	/** Stable across stage/links/updates; never derived from array position. */
	id: string;
	title: string;
	description?: string;
	nextStep?: string;
	stage: ProjectStage;
	focus: boolean;
	acceptance: string[];
	evidence: ProjectEvidence[];
	sessions: SessionLink[];
	fragments?: ProjectFragmentWire[];
	waiting?: ProjectWaiting;
	createdAt: number;
	updatedAt: number;
	revision: number;
}

export interface ProjectSnapshot {
	schemaVersion: typeof PROJECT_SCHEMA_VERSION;
	projectId: string;
	workspace: string;
	revision: number;
	tasks: ProjectTask[];
	updatedAt: number;
}

export interface ProjectSummary {
	total: number;
	done: number;
	focused: number;
	waiting: number;
	/** Waiting entries deduplicated by (kind, reason) — it never counts agents or models. */
	waitingKinds: ProjectWaitingKind[];
}

export type ProjectCommand =
	| { type: "create"; title: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "update"; taskId: string; title?: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "stage"; taskId: string; stage: Exclude<ProjectStage, "done"> }
	| { type: "focus"; taskId: string; focus: boolean }
	| { type: "waiting"; taskId: string; waiting?: ProjectWaiting }
	| { type: "startSession"; taskId: string; session: SessionKey }
	| { type: "linkSession"; taskId: string; session: SessionKey }
	| { type: "unlinkSession"; taskId: string; session: SessionKey }
	| { type: "attachFragment"; taskId: string; fragment: ProjectFragmentWire }
	| { type: "detachFragment"; taskId: string; fragment: ProjectFragmentRef }
	| { type: "accept"; taskId: string; evidence: { kind: "user"; summary: string } };

export interface DraftKey extends SessionKey {
	/** Main chat or a side conversation; drafts are never shared between channels. */
	channelId: string;
}

export interface UiViewState {
	session?: SessionKey;
	panel?: "project" | "sidechat" | "trace" | "runtime";
	taskId?: string;
	scrollAnchors?: Record<string, number>;
}

export interface DraftEntry {
	key: DraftKey;
	text: string;
	updatedAt: number;
}

export interface WorkspaceUiState {
	schemaVersion: typeof UI_STATE_SCHEMA_VERSION;
	revision: number;
	view: UiViewState;
	drafts: DraftEntry[];
	updatedAt: number;
}

/** A patch, never a whole-file replacement: omitted fields stay untouched. */
export interface UiStateUpdate {
	view?: UiViewState;
	/** `null` deletes the draft for that key. */
	drafts?: { key: DraftKey; text: string | null }[];
}

export class ProjectStorageError extends Error {
	readonly code: "corrupt" | "conflict" | "invalid";
	readonly preservedPath?: string;
	readonly current?: ProjectSnapshot | WorkspaceUiState;

	constructor(
		code: ProjectStorageError["code"],
		message: string,
		details: { preservedPath?: string; current?: ProjectSnapshot | WorkspaceUiState } = {},
	) {
		super(message);
		this.name = "ProjectStorageError";
		this.code = code;
		this.preservedPath = details.preservedPath;
		this.current = details.current;
	}
}
