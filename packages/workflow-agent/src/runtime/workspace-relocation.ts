import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseTitleSlotFromContent } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { TeamStore } from "../collaboration/store";
import { type Config, loadConfig } from "../config/config";
import { canonicalPath, contained } from "../policy/policy";
import { resolvePreset, samePreset } from "../presets/presets";
import { atomicJson, digest, record } from "../storage";
import { loadResources, type Resources } from "./resources";
import { sessionStateDirectory } from "./session-state";

export interface WorkspaceSessionRelocationOptions {
	home: string;
	from: string;
	to: string;
	dryRun?: boolean;
	preserveIncompatibleHistory?: boolean;
}

export interface WorkspaceSessionRelocationEntry {
	sessionId: string;
	from: string;
	to: string;
	status: "planned" | "migrated" | "skipped";
	reason?: string;
	backupDirectory?: string;
}

export interface WorkspaceSessionRelocationResult {
	sessions: WorkspaceSessionRelocationEntry[];
}

interface JournalHeader {
	fields: Record<string, unknown>;
	id: string;
	cwd: string;
	preamble: string;
	eol: string;
	bodyOffset: number;
}

interface Journal {
	file: string;
	presetId?: string;
	header: JournalHeader;
}

async function statIfPresent(file: string): Promise<fs.Stats | undefined> {
	try {
		return await fs.promises.lstat(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function mapped(target: string, from: string, to: string): string {
	return path.isAbsolute(target) && contained(from, target) ? path.join(to, path.relative(from, target)) : target;
}

async function readHeader(file: string): Promise<JournalHeader | undefined> {
	// The ownership lease also reads a bounded prefix past the optional title slot.
	const bytes = await Bun.file(file)
		.slice(0, 64 * 1024)
		.bytes();
	const firstNewline = bytes.indexOf(10);
	if (firstNewline < 0) return;
	const firstLine = Buffer.from(bytes.subarray(0, firstNewline + 1)).toString("utf8");
	const headerStart = parseTitleSlotFromContent(firstLine) ? firstNewline + 1 : 0;
	const headerEnd = bytes.indexOf(10, headerStart);
	if (headerEnd < 0) return;
	try {
		const fields = record(JSON.parse(Buffer.from(bytes.subarray(headerStart, headerEnd)).toString("utf8")), "会话头");
		const { id, cwd } = fields;
		if (
			fields.type !== "session" ||
			typeof id !== "string" ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
			typeof cwd !== "string" ||
			!path.isAbsolute(cwd)
		)
			return;
		return {
			fields,
			id,
			cwd,
			preamble: headerStart ? firstLine : "",
			eol: bytes[headerEnd - 1] === 13 ? "\r\n" : "\n",
			bodyOffset: headerEnd + 1,
		};
	} catch {
		return;
	}
}

async function discoverJournals(home: string): Promise<Journal[]> {
	const roots: { dir: string; presetId?: string }[] = [{ dir: path.join(home, "sessions") }];
	const presets = path.join(home, "presets");
	if ((await statIfPresent(presets))?.isDirectory()) {
		for (const entry of await fs.promises.readdir(presets, { withFileTypes: true })) {
			if (entry.isDirectory() && entry.name !== "legacy")
				roots.push({ dir: path.join(presets, entry.name, "sessions"), presetId: entry.name });
		}
	}
	const journals: Journal[] = [];
	for (const { dir, presetId } of roots) {
		if (!(await statIfPresent(dir))?.isDirectory()) continue;
		for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
			if (!entry.isFile() || path.extname(entry.name) !== ".jsonl") continue;
			const file = path.join(dir, entry.name);
			const header = await readHeader(file).catch(error => {
				if (!isEnoent(error)) throw error;
			});
			if (header) journals.push({ file, presetId, header });
		}
	}
	return journals;
}

async function verifiedManifest(
	home: string,
	base: Config,
	presetId: string | undefined,
	manifest: Record<string, unknown>,
	oldCwd: string,
	newCwd: string,
	from: string,
	to: string,
): Promise<Record<string, unknown> | undefined> {
	const preset = presetId ? await resolvePreset(home, newCwd, presetId, base) : undefined;
	const config = preset?.config ?? base;
	if (!samePreset(manifest.preset, preset?.identity) || config.model?.authPath) return;
	const oldConfig = structuredClone(config);
	const oldPath = (target: string) => mapped(target, to, from);
	// Only the preset compiler turns workspace references into absolute config
	// paths. Legacy settings are already the historical raw inputs to the hash.
	if (preset) {
		for (const kind of ["instructions", "skills", "appendSystem"] as const) {
			oldConfig.resources[kind] = config.resources[kind].map((file, index) =>
				preset.definition.resources[kind][index]?.base === "workspace" ? oldPath(file) : file,
			);
		}
	}
	for (const light of preset ? [preset.light] : [false, true]) {
		let resources: Resources;
		try {
			resources = await loadResources(config, newCwd, light);
		} catch {
			continue;
		}
		const entries = resources.entries.map(entry => {
			const file = oldPath(entry.path);
			if (entry.id === `${entry.kind}:${entry.path}`) return { ...entry, path: file, id: `${entry.kind}:${file}` };
			return { ...entry, path: file };
		});
		// The normal signature includes both the complete config and content hashes.
		// Reconstruct the old inputs from current resources and apply the new
		// signature only when the original validates with the path reversal alone.
		if (
			manifest.cwd === oldCwd &&
			manifest.signature === digest(JSON.stringify({ config: oldConfig, light, entries })) &&
			JSON.stringify(manifest.resources) === JSON.stringify(entries)
		) {
			return { ...manifest, cwd: newCwd, resources: resources.entries, signature: resources.signature };
		}
	}
}

async function fileDigest(file: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

async function backupSession(
	backup: string,
	sessionFile: string,
	manifestFile: string,
	manifestText: string,
	headerNeedsUpdate: boolean,
	dryRun: boolean,
): Promise<void> {
	const stat = await statIfPresent(backup);
	if (stat) {
		const savedManifest = path.join(backup, "manifest.json");
		const savedSession = path.join(backup, "session.jsonl");
		if (
			!stat.isDirectory() ||
			!(await statIfPresent(savedManifest))?.isFile() ||
			!(await statIfPresent(savedSession))?.isFile() ||
			(await Bun.file(savedManifest).text()) !== manifestText ||
			(headerNeedsUpdate && (await fileDigest(savedSession)) !== (await fileDigest(sessionFile)))
		)
			throw new Error("workspace relocation backup conflict");
		return;
	}
	if (!headerNeedsUpdate) throw new Error("workspace relocation backup missing");
	if (dryRun) return;
	const staging = await fs.promises.mkdtemp(path.join(path.dirname(backup), ".relocation-"));
	try {
		await fs.promises.copyFile(manifestFile, path.join(staging, "manifest.json"));
		await fs.promises.copyFile(sessionFile, path.join(staging, "session.jsonl"));
		await fs.promises.rename(staging, backup);
	} finally {
		await fs.promises.rm(staging, { recursive: true, force: true });
	}
}

async function rewriteHeader(file: string, header: JournalHeader, cwd: string): Promise<void> {
	const stat = await fs.promises.lstat(file);
	if (!stat.isFile()) throw new Error("session journal changed");
	const staging = await fs.promises.mkdtemp(path.join(path.dirname(file), ".relocation-"));
	const temporary = path.join(staging, "session.jsonl");
	try {
		await Bun.write(temporary, header.preamble + JSON.stringify({ ...header.fields, cwd }) + header.eol);
		if (stat.size > header.bodyOffset) {
			await pipeline(
				fs.createReadStream(file, { start: header.bodyOffset }),
				fs.createWriteStream(temporary, { flags: "a" }),
			);
		}
		await fs.promises.chmod(temporary, stat.mode & 0o777);
		await fs.promises.utimes(temporary, stat.atime, stat.mtime);
		const current = await fs.promises.lstat(file);
		if (current.ino !== stat.ino || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs)
			throw new Error("session journal changed");
		await fs.promises.rename(temporary, file);
	} finally {
		await fs.promises.rm(staging, { recursive: true, force: true });
	}
}

/** Use the same config root as the launcher and GUI worker for this preset. */
export function tryAcquireWorkspaceSessionLease(home: string, presetId: string | undefined, sessionId: string) {
	const configRoot =
		presetId && presetId !== "legacy" ? path.join(home, "omp", "presets", presetId) : path.join(home, "omp");
	return tryAcquireSessionLease(sessionId, path.resolve(configRoot));
}

async function hasAffectedDispute(
	stateDir: string,
	from: string,
	initialCwd: string,
	newCwd: string,
): Promise<boolean> {
	const file = path.join(stateDir, "collaboration.sqlite");
	const stat = await statIfPresent(file);
	if (!stat) return false;
	if (!stat.isFile()) throw new Error("collaboration store is not a regular file");
	const store = new TeamStore(new Database(file, { readonly: true }));
	try {
		return store.unresolved().some(({ scope }) => {
			if (!Array.isArray(scope)) return true;
			return scope.some(
				root =>
					typeof root !== "string" ||
					!path.isAbsolute(root) ||
					contained(from, root) ||
					(contained(root, initialCwd) && !contained(root, newCwd)),
			);
		});
	} finally {
		store.close();
	}
}

async function migrateJournal(
	options: WorkspaceSessionRelocationOptions,
	base: Config,
	journal: Journal,
	manifestFile: string,
	initialCwd: string,
	newCwd: string,
): Promise<WorkspaceSessionRelocationEntry> {
	const { home, from, to, dryRun } = options;
	const { file, presetId, header } = journal;
	const result = { sessionId: header.id, from: initialCwd, to: newCwd };
	const skipped = (reason: string): WorkspaceSessionRelocationEntry => ({ ...result, status: "skipped", reason });
	let lease: { release(): void } | null = null;
	if (!dryRun) {
		try {
			lease = tryAcquireWorkspaceSessionLease(home, presetId, header.id);
		} catch {
			return skipped("session-lock-unavailable");
		}
		if (!lease) return skipped("session-in-use");
	}
	try {
		if (!(await statIfPresent(file))?.isFile() || !(await statIfPresent(manifestFile))?.isFile())
			return skipped("session-metadata-mismatch");
		const current = await readHeader(file);
		const manifestText = await Bun.file(manifestFile).text();
		const manifest = record(JSON.parse(manifestText), "会话记录");
		if (
			!current ||
			current.id !== header.id ||
			manifest.sessionId !== current.id ||
			manifest.cwd !== initialCwd ||
			(current.cwd !== initialCwd && current.cwd !== newCwd)
		)
			return skipped("session-metadata-mismatch");
		if (!(await statIfPresent(newCwd))?.isDirectory() || (await fs.promises.realpath(newCwd)) !== newCwd)
			return skipped("destination-missing");
		try {
			if (await hasAffectedDispute(path.dirname(manifestFile), from, initialCwd, newCwd))
				return skipped("unresolved-dispute");
		} catch {
			return skipped("dispute-state-unavailable");
		}
		const verified = await verifiedManifest(home, base, presetId, manifest, initialCwd, newCwd, from, to).catch(
			() => undefined,
		);
		if (!verified && !options.preserveIncompatibleHistory) return skipped("configuration-mismatch");
		// Keep the archived transcript visible without recalculating an unverified
		// signature. The normal resource check still governs session resume.
		const next = verified ?? { ...manifest, cwd: newCwd };
		const details = verified ? result : { ...result, reason: "configuration-mismatch-preserved" };
		const backupDirectory = path.join(path.dirname(manifestFile), `relocation-${digest(JSON.stringify([from, to]))}`);
		const needsUpdate = current.cwd === initialCwd;
		if (!needsUpdate) {
			// The prior invocation may have published the header and exited
			// before publishing the manifest. Verify the original checkpoint.
			if (!(await statIfPresent(backupDirectory))?.isDirectory()) return skipped("session-metadata-mismatch");
			const savedFile = path.join(backupDirectory, "session.jsonl");
			const saved = (await statIfPresent(savedFile))?.isFile() ? await readHeader(savedFile) : undefined;
			if (
				!saved ||
				saved.cwd !== initialCwd ||
				saved.preamble !== current.preamble ||
				JSON.stringify({ ...saved.fields, cwd: newCwd }) !== JSON.stringify(current.fields)
			)
				return skipped("session-metadata-mismatch");
		}
		await backupSession(backupDirectory, file, manifestFile, manifestText, needsUpdate, dryRun === true);
		if (dryRun) return { ...details, status: "planned" };
		if (needsUpdate) await rewriteHeader(file, current, newCwd);
		// Publish the manifest last. The normal resume guard rejects the
		// intermediate state and this command can finish it on retry.
		await atomicJson(manifestFile, next);
		return { ...details, status: "migrated", backupDirectory };
	} catch {
		return skipped("session-update-failed");
	} finally {
		lease?.release();
	}
}

export async function relocateWorkspaceSessions(
	options: WorkspaceSessionRelocationOptions,
): Promise<WorkspaceSessionRelocationResult> {
	if (!path.isAbsolute(options.from) || !path.isAbsolute(options.to))
		throw new Error("会话迁移需要原目录和新目录的绝对路径");
	if (await statIfPresent(options.from)) throw new Error("原工作目录仍存在，请先完成目录改名并退出旧会话");
	const from = await canonicalPath(path.resolve(options.from));
	const to = await canonicalPath(path.resolve(options.to));
	if (contained(from, to) || contained(to, from) || !(await statIfPresent(to))?.isDirectory())
		throw new Error("新旧工作目录必须是互不重叠的独立目录");
	const sessions: WorkspaceSessionRelocationEntry[] = [];
	if (!(await statIfPresent(options.home))) return { sessions };
	const home = await fs.promises.realpath(options.home);
	const stateRoot = path.join(home, "state");
	if (!(await statIfPresent(stateRoot))?.isDirectory()) return { sessions };
	const journals = await discoverJournals(home);
	const counts = new Map<string, number>();
	for (const { header } of journals) counts.set(header.id, (counts.get(header.id) ?? 0) + 1);
	let base: Config | undefined;
	for (const journal of journals) {
		const { cwd, id } = journal.header;
		if (!contained(from, cwd) && !contained(to, cwd)) continue;
		const stateDir = sessionStateDirectory(home, id);
		const manifestFile = path.join(stateDir, "manifest.json");
		if (!(await statIfPresent(stateDir))?.isDirectory() || !(await statIfPresent(manifestFile))?.isFile()) continue;
		let manifest: Record<string, unknown>;
		try {
			manifest = record(await Bun.file(manifestFile).json(), "会话记录");
		} catch {
			if (contained(from, cwd))
				sessions.push({
					sessionId: id,
					from: cwd,
					to: mapped(cwd, from, to),
					status: "skipped",
					reason: "invalid-manifest",
				});
			continue;
		}
		if (typeof manifest.cwd !== "string" || !path.isAbsolute(manifest.cwd) || !contained(from, manifest.cwd)) {
			if (contained(from, cwd))
				sessions.push({
					sessionId: id,
					from: cwd,
					to: mapped(cwd, from, to),
					status: "skipped",
					reason: "session-metadata-mismatch",
				});
			continue;
		}
		const newCwd = mapped(manifest.cwd, from, to);
		if (counts.get(id) !== 1) {
			sessions.push({
				sessionId: id,
				from: manifest.cwd,
				to: newCwd,
				status: "skipped",
				reason: "duplicate-session",
			});
			continue;
		}
		base ??= await loadConfig(home);
		sessions.push(await migrateJournal({ ...options, from, to }, base, journal, manifestFile, manifest.cwd, newCwd));
	}
	return { sessions };
}
