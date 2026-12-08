import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readPersonalMemory, savePersonalMemory } from "../src/gui/personal-memory";
import {
	authorizedPersonalMemory,
	personalMemoryView,
	setPersonalMemoryAccess,
} from "../src/gui/personal-memory-access";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

test("USER.md is shared but each preset has its own SOUL.md and edits use the current disk revision", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "personal-memory-"));
	try {
		const empty = await readPersonalMemory(home, "work");
		await savePersonalMemory(home, "work", "user", "Reply in Chinese.", empty.user.revision);
		await savePersonalMemory(home, "work", "soul", "You are a practical project companion.", empty.soul.revision);
		expect(await fs.readFile(path.join(home, "memory", "USER.md"), "utf8")).toBe("Reply in Chinese.\n");
		expect(await fs.readFile(path.join(home, "memory", "personas", "work", "SOUL.md"), "utf8")).toBe(
			"You are a practical project companion.\n",
		);
		const other = await readPersonalMemory(home, "another");
		expect(other.user.text).toBe("Reply in Chinese.");
		expect(other.soul.text).toBe("");
		await expect(
			savePersonalMemory(home, "another", "user", "Stale draft.", empty.user.revision),
		).rejects.toMatchObject({
			code: "conflict",
		});
		await savePersonalMemory(home, "another", "user", "", other.user.revision);
		expect((await readPersonalMemory(home, "work")).user.text).toBe("");
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("personal files are supplied only to the expressly approved model and origin, and revoke takes effect", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "personal-destination-"));
	let otherRequests = 0;
	const other = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			otherRequests++;
			return new Response("unexpected");
		},
	});
	const approved = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect(other.url.href, 307) });
	try {
		const base = getBundledModel("openai", "gpt-4o-mini")!;
		const binding = {
			choice: { key: "fixture", label: "Fixture", id: base.id, provider: base.provider, configured: true },
			model: { ...base, baseUrl: new URL("v1", approved.url).href },
		};
		const initial = await personalMemoryView(home, "work", binding);
		const id = initial.destination!.id;
		await savePersonalMemory(home, "work", "user", "Synthetic preference.", initial.user.revision);
		expect(await authorizedPersonalMemory(home, "work", binding)).toBeUndefined();
		await setPersonalMemoryAccess(home, binding, id, true);
		const active = (await authorizedPersonalMemory(home, "work", binding))!;
		expect(active.profile.user.text).toBe("Synthetic preference.");
		const changed = { ...binding, model: { ...binding.model, baseUrl: other.url.href } };
		await expect(setPersonalMemoryAccess(home, changed, id, true)).rejects.toMatchObject({ code: "conflict" });
		expect(await authorizedPersonalMemory(home, "work", changed)).toBeUndefined();
		await expect(active.fetch(other.url)).rejects.toThrow(/不一致/);
		await expect(active.fetch(new URL("other-backend", approved.url))).rejects.toThrow(/不一致/);
		await expect(
			active.fetch(new URL("v1/chat", approved.url), { method: "POST", body: "synthetic" }),
		).rejects.toThrow();
		expect(otherRequests).toBe(0);
		await setPersonalMemoryAccess(home, binding, id, false);
		expect(await authorizedPersonalMemory(home, "work", binding)).toBeUndefined();
		await expect(active.fetch(new URL("v1/chat", approved.url))).rejects.toThrow(/不一致/);
	} finally {
		approved.stop(true);
		other.stop(true);
		await fs.rm(home, { recursive: true, force: true });
	}
});
