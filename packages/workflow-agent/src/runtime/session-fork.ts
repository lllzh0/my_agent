import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Branches a detached session manager so the live session stays untouched. */
export function forkToCompletedTurn(detached: SessionManager, sourceId?: string): string {
	const boundary = detached
		.getBranchView()
		.findLast(
			entry =>
				(sourceId === undefined || entry.id === sourceId) &&
				entry.type === "message" &&
				isTerminalTextAssistantAnswer(entry.message),
		);
	if (!boundary) throw new Error("只能从当前分支中已完成的助手回复创建会话分支。");
	const file = detached.createBranchedSession(boundary.id);
	if (!file) throw new Error("无法保存会话分支。");
	return file;
}
