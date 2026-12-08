import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProductHome } from "../src/config/paths";

test("z9t starts fresh under its own name and an existing installation keeps its data home", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-product-paths-"));
	try {
		const current = path.join(home, ".z9t");
		const legacy = path.join(home, ".my-agent-omp");
		expect(await resolveProductHome(undefined, {}, home)).toBe(current);
		await fs.mkdir(legacy);
		await Bun.write(path.join(legacy, "config.json"), "{}");
		await fs.mkdir(current);
		expect(await resolveProductHome(undefined, {}, home)).toBe(legacy);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("explicit and renamed home overrides coexist with existing launch scripts", async () => {
	const paths = { MY_AGENT_HOME: "/legacy-launch", Z9T_HOME: "/new-launch" };
	expect(await resolveProductHome("/explicit", paths)).toBe(path.resolve("/explicit"));
	expect(await resolveProductHome(undefined, paths)).toBe(path.resolve("/new-launch"));
	expect(await resolveProductHome(undefined, { MY_AGENT_HOME: paths.MY_AGENT_HOME })).toBe(
		path.resolve(paths.MY_AGENT_HOME),
	);
});
