import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import type { WorkbenchSettingsValues, WorkbenchSettingsWire } from "@z9t/workflow-ui-protocol";
import { loadConfig, saveConfig, type Config } from "../config/config";
import { digest } from "../storage";

function settingsOf(config: Config): WorkbenchSettingsWire {
	const values = { approval: config.permissions.approval ?? "manual", searchLimit: config.search.maxResults } as const;
	return { ...values, revision: digest(JSON.stringify(values)) };
}

export async function readWorkbenchSettings(home: string): Promise<WorkbenchSettingsWire> {
	return settingsOf(await loadConfig(home));
}

export async function saveWorkbenchSettings(
	home: string,
	revision: string,
	values: WorkbenchSettingsValues,
): Promise<WorkbenchSettingsWire> {
	await fs.mkdir(home, { recursive: true });
	return withFileLock(path.join(home, "config.json"), async () => {
		const config = await loadConfig(home);
		if (settingsOf(config).revision !== revision)
			throw Object.assign(new Error("设置已在其他窗口更新。请重新读取后再保存。"), { code: "conflict" });
		config.permissions.approval = values.approval;
		config.search.maxResults = values.searchLimit;
		await saveConfig(home, config);
		return settingsOf(config);
	});
}
