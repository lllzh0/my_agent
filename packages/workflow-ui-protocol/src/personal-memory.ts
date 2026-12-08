export const PERSONAL_MEMORY_KINDS = ["user", "soul"] as const;
export const MAX_PERSONAL_MEMORY_CHARS = 4000;
export type PersonalMemoryKind = (typeof PERSONAL_MEMORY_KINDS)[number];

export interface PersonalMemoryDocument {
	text: string;
	revision: string;
}

export interface PersonalMemoryProfile {
	user: PersonalMemoryDocument;
	soul: PersonalMemoryDocument;
}

export interface PersonalMemoryDestination {
	id: string;
	label: string;
	modelId: string;
	endpoint: string;
	allowed: boolean;
}

export interface PersonalMemoryView extends PersonalMemoryProfile {
	destination?: PersonalMemoryDestination;
}
