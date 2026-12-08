import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import type { PersonalMemoryDestination, PersonalMemoryView } from "@my-agent/workflow-ui-protocol";
import type { ModelBinding } from "../models/controller";
import { ProjectStorageError } from "../project/types";
import { atomicJson, digest, readJson } from "../storage";
import { documentDirectory, readPersonalMemory } from "./personal-memory";

type DestinationModel = Pick<ModelBinding, "model" | "choice">;

function destinationOf(binding?: DestinationModel): Omit<PersonalMemoryDestination, "allowed"> | undefined {
	if (!binding) return;
	const { model, choice } = binding;
	const url = URL.parse(model.baseUrl);
	if (!url || url.username || url.password || url.search || url.hash) return;
	const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return;
	return {
		id: digest(JSON.stringify([choice.key, model.provider, model.id, model.api, url.href])),
		label: choice.label,
		modelId: model.id,
		endpoint: url.href,
	};
}

async function accessFile(home: string, create: boolean): Promise<string | undefined> {
	const dir = await documentDirectory(home, "legacy", "user", create);
	if (!dir) return;
	const file = path.join(dir, "personal-access.json");
	const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (info && (!info.isFile() || info.nlink !== 1 || info.size > 512)) throw new Error("个人记忆授权文件无效。");
	return file;
}

async function authorizedId(file?: string): Promise<string | undefined> {
	if (!file) return;
	const saved = await readJson(file);
	if (saved === undefined || saved === null) return;
	if (typeof saved !== "string" || !/^[a-f0-9]{64}$/.test(saved)) throw new Error("个人记忆授权记录无效。");
	return saved;
}

export async function personalMemoryView(
	home: string,
	preset: string,
	binding?: DestinationModel,
): Promise<PersonalMemoryView> {
	const documents = await readPersonalMemory(home, preset);
	const destination = destinationOf(binding);
	if (!destination) return documents;
	const allowed = (await authorizedId(await accessFile(home, false))) === destination.id;
	return { ...documents, destination: { ...destination, allowed } };
}

export async function setPersonalMemoryAccess(
	home: string,
	binding: DestinationModel | undefined,
	id: string,
	allow: boolean,
): Promise<void> {
	const destination = destinationOf(binding);
	if (destination?.id !== id) throw new ProjectStorageError("conflict", "当前模型服务已变化，请重新读取后再确认。");
	const file = (await accessFile(home, true))!;
	await withFileLock(file, async () => {
		const current = await authorizedId(await accessFile(home, false));
		if (allow && current !== id) await atomicJson(file, id);
		else if (!allow && current === id) await atomicJson(file, null);
	});
}

export async function authorizedPersonalMemory(
	home: string,
	preset: string,
	binding: DestinationModel,
	includeSoul = true,
) {
	const destination = destinationOf(binding);
	if (!destination || (await authorizedId(await accessFile(home, false))) !== destination.id) return;
	const profile = await readPersonalMemory(home, preset, includeSoul);
	if (!profile.user.text && !profile.soul.text) return;
	const endpoint = new URL(destination.endpoint);
	const basePath = endpoint.pathname.replace(/\/+$/, "");
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (
			url.origin !== endpoint.origin ||
			(url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) ||
			(await authorizedId(await accessFile(home, false))) !== destination.id
		)
			throw new Error("个人记忆请求的模型服务与已确认地址不一致。");
		return globalThis.fetch(input, { ...init, redirect: "error" });
	};
	return { profile, fetch, destinationId: destination.id };
}
