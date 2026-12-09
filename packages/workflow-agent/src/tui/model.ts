import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { CLI_THINKING_LEVELS } from "@oh-my-pi/pi-tui/thinking";
import type { RunState } from "../runtime/state";
import { updateProductStatus } from "./permissions";

export async function selectModel(state: RunState, ctx: ExtensionContext, args: string): Promise<void> {
	const models = state.models;
	if (!models) throw new Error("模型连接尚未初始化");
	const [key, effort, ...extra] = args.trim().split(/\s+/);
	if (!key) {
		// No arguments opens a picker instead of dumping a JSON document: the
		// terminal UI is where a human expects to select a model, and native OMP
		// login can expose dozens of authenticated models.
		const choices = models.list();
		if (!choices.length) throw new Error("没有可用模型。请用 /login 登录供应商后重试。");
		const labels = choices.map(choice =>
			choice.label === choice.key
				? `${choice.key}${choice.configured ? "" : "（缺少密钥）"}`
				: `${choice.label} [${choice.key}]${choice.configured ? "" : "（缺少密钥）"}`,
		);
		const kind = models.mode === "native" ? "选择模型（本会话）" : "选择模型连接（本会话）";
		const picked = await ctx.ui.select(`${kind} · 当前 ${models.current().key}`, labels, { signal: ctx.signal });
		if (!picked) return;
		const choice = choices[labels.indexOf(picked)];
		if (!choice) return;
		ctx.signal?.throwIfAborted();
		if (choice.key === models.current().key) {
			ctx.ui.notify(`当前模型：${choice.key}`, "info");
			return;
		}
		await models.select(choice.key);
		updateProductStatus(state, ctx);
		ctx.ui.notify(`本会话模型已切换：${models.current().key}；旧会话授权已清除。`, "info");
		return;
	}
	const level = effort === undefined ? undefined : CLI_THINKING_LEVELS.find(value => value === effort);
	if (extra.length || (effort !== undefined && level === undefined))
		throw new Error("用法：/model [key] [思考强度]；不带参数打开模型选择器");
	ctx.signal?.throwIfAborted();
	await models.select(key, level);
	updateProductStatus(state, ctx);
	ctx.ui.notify(`本会话模型已切换：${models.current().key}；旧会话授权已清除。`, "info");
}
