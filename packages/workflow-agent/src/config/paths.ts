import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export async function resolveProductHome(
	explicit?: string,
	env: NodeJS.ProcessEnv = process.env,
	userHome = os.homedir(),
): Promise<string> {
	const override = [explicit, env.Z9T_HOME, env.MY_AGENT_HOME].find(value => value?.trim());
	if (override) return path.resolve(override);
	const legacy = path.resolve(userHome, ".my-agent-omp");
	const oldDirectory = await fs.stat(legacy).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	return oldDirectory?.isDirectory() ? legacy : path.resolve(userHome, ".z9t");
}

export function resolveProductCwd(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
	return path.resolve([explicit, env.Z9T_CWD, env.MY_AGENT_CWD].find(value => value?.trim()) ?? process.cwd());
}

export function productPathEnv(home: string, cwd: string): Record<string, string> {
	return { Z9T_HOME: home, Z9T_CWD: cwd, MY_AGENT_HOME: home, MY_AGENT_CWD: cwd };
}

/** Native login and its model catalog are shared by all presets in a product home. */
export function productAgentDir(home: string): string {
	return path.join(home, "omp", "agent");
}

export function productAuthDbPath(home: string): string {
	return path.join(productAgentDir(home), "agent.db");
}
