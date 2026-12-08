export const PROJECT_MEMORY_MODES = ["manual", "review", "auto"] as const;
export const MAX_PROJECT_MEMORY_CHARS = 1200;

export type ProjectMemoryMode = (typeof PROJECT_MEMORY_MODES)[number];

export interface ProjectMemorySource {
	sessionId: string;
	presetId: string;
}

export interface ProjectMemoryEntry {
	id: string;
	text: string;
	createdAt: number;
	source?: ProjectMemorySource;
}

export interface ProjectMemorySnapshot {
	mode: ProjectMemoryMode;
	revision: number;
	entries: ProjectMemoryEntry[];
	pending: ProjectMemoryEntry[];
}

export type ProjectMemoryCommand =
	| { type: "setMode"; mode: ProjectMemoryMode }
	| { type: "save"; text: string }
	| { type: "edit"; id: string; text: string }
	| { type: "approve" | "reject" | "forget"; id: string };
