export const CHAT_SOULS = ["default", "radio", "dry-humor", "direct", "light-metaphor"] as const;
export type ChatSoul = (typeof CHAT_SOULS)[number];

export function isChatSoul(value: unknown): value is ChatSoul {
	return CHAT_SOULS.some(soul => soul === value);
}
