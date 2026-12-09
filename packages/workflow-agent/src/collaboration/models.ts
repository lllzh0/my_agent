import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { ModelConfig } from "../config/config";
import type { ModelBinding, ProductModels } from "../models/controller";
import { validateTeamModelChoice } from "./roles";
import type { TeamModelChoice, TeamModelSelection } from "./types";

export interface CollaborationModelResolver {
	resolve(roleChoice?: TeamModelChoice, instanceChoice?: TeamModelChoice, legacy?: boolean): TeamModelSelection;
	bind(selection: TeamModelSelection): ModelBinding;
}

/** All live credentials and model capability checks remain with ProductModels. */
export function collaborationModelResolver(
	models: ProductModels,
	getConfiguredEffort: () => ConfiguredThinkingLevel | undefined,
	getConfigs: () => readonly ModelConfig[],
): CollaborationModelResolver {
	const identity = (
		binding: ModelBinding,
	): Pick<TeamModelSelection, "model" | "provider" | "id" | "api" | "baseUrl" | "apiKeyEnv"> => {
		const config = getConfigs().find(
			config => (config.key ?? `${config.provider}/${config.id}`) === binding.choice.key,
		);
		return {
			model: binding.choice.key,
			provider: binding.model.provider,
			id: binding.model.id,
			api: binding.model.api,
			baseUrl: binding.model.baseUrl,
			// Native OMP login mode has no explicit connection record; the frozen
			// identity is the model itself, and the shared registry resolves the key.
			apiKeyEnv: config?.apiKeyEnv ?? "",
		};
	};
	return {
		resolve(roleChoice = {}, instanceChoice = {}, legacy = false) {
			validateTeamModelChoice(roleChoice, "角色模型选择");
			validateTeamModelChoice(instanceChoice, "实例模型选择");
			const model = instanceChoice.model ?? roleChoice.model ?? models.current().key;
			const selected = instanceChoice.model !== undefined || roleChoice.model !== undefined;
			let effort = instanceChoice.effort ?? roleChoice.effort ?? (selected ? undefined : getConfiguredEffort());
			const binding = models.bind({ model, effort });
			try {
				// Freeze a declared model default too, so a continuation does not
				// pick up a different effort after configuration metadata changes.
				if (effort === undefined && binding.model.reasoning && !binding.model.thinking?.unverified)
					effort = binding.model.thinking?.defaultLevel;
				return {
					...identity(binding),
					effort,
					modelSource: legacy
						? "legacy-root"
						: instanceChoice.model !== undefined
							? "instance"
							: roleChoice.model !== undefined
								? "role"
								: "root",
					effortSource:
						instanceChoice.effort !== undefined
							? "instance"
							: roleChoice.effort !== undefined
								? "role"
								: selected
									? "selected-model-default"
									: "root",
				};
			} finally {
				binding.dispose();
			}
		},
		bind(selection) {
			const binding = models.bind({ model: selection.model, effort: selection.effort });
			try {
				const current = identity(binding);
				for (const key of ["model", "provider", "id", "api", "baseUrl", "apiKeyEnv"] as const)
					if (current[key] !== selection[key])
						throw new Error(`模型连接 ${selection.model} 的配置已改变；请重新分派实例。`);
				return binding;
			} catch (error) {
				binding.dispose();
				throw error;
			}
		},
	};
}
