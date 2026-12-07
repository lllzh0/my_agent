import { canonicalPath, contained, type Policy, type Request } from "../policy/policy";
import * as path from "node:path";

/** Retain live parent authorization, but never expose host transcripts to members. */
export function memberPolicy(parent: Policy, home: string): Policy {
	const resolvePath = async (input: string, kind: "read" | "write", workspaceOnly = false): Promise<string> => {
		if (kind !== "read") throw new Error("子实例只能读取资料");
		const target = await canonicalPath(path.resolve(parent.workspace, input));
		if (contained(await canonicalPath(home), target)) throw new Error("子实例不能读取受保护的应用状态和会话目录");
		return parent.resolvePath(target, kind, workspaceOnly || parent.approvalMode === "full");
	};
	return new Proxy(parent, {
		get(target, key) {
			if (key === "resolvePath") return resolvePath;
			if (key === "authorize")
				return async (request: Request, signal?: AbortSignal) => {
					signal?.throwIfAborted();
					if (request.kind === "network") {
						if (!target.settings.allowNetwork) throw new Error("联网读取已禁用");
						if (target.approvalMode === "auto") throw new Error("需由主会话发起联网操作并处理自动审核");
					} else if (request.kind === "read") {
						await resolvePath(request.target, request.kind);
					} else {
						throw new Error("子实例只能读取资料");
					}
					return target.authorize(request, signal);
				};
			// Bind methods/getters to the branded parent rather than the proxy;
			// permissions and cancellation revisions stay live, never copied.
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
