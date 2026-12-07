import type { RunState } from "../runtime/state";

/** This entry point belongs to authenticated human input. It is never registered as a model tool. */
export function runTeamHumanCommand(state: RunState, args: string): string {
	const team = state.team;
	const cases = team?.cases;
	if (!team || !cases) throw new Error("当前会话没有开启团队协作。");
	const command = args.trim();
	if (command === "" || command === "list") {
		const items = team.store.unresolved();
		return items.length ? items.map(({ id, question }) => `${id}  ${question}`).join("\n") : "当前会话没有未决案件。";
	}
	const read = /^read\s+(\S+)$/.exec(command);
	if (read) return JSON.stringify(cases.read("root", read[1]), null, 2);
	const resolve = /^resolve\s+(\S+)\s+(A|B|alternative)\s+([\s\S]+)$/.exec(command);
	if (resolve) {
		const [, id, verdict, reason] = resolve;
		cases.resolveByHuman(id, verdict as "A" | "B" | "alternative", reason.trim());
		return `已记录用户对案件 ${id} 的决定。后续操作仍按会话权限处理。`;
	}
	throw new Error("用法为 /team list、/team read <案件ID> 或 /team resolve <案件ID> <A|B|alternative> <原因>。");
}
