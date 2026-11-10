import type { GuiBootstrap } from "@my-agent/workflow-ui-protocol";

export const GUI_TICKET_TTL_MS = 60_000;
export const GUI_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const TICKET_BYTES = 24;
const TOKEN_BYTES = 32;

function randomUrlSafe(bytes: number): string {
	const data = new Uint8Array(bytes);
	crypto.getRandomValues(data);
	return Buffer.from(data).toString("base64url");
}

export interface RedeemedCredential {
	token: string;
	expiresAt: number;
}

interface TicketRecord {
	expiresAt: number;
}

interface SessionRecord {
	expiresAt: number;
}

/**
 * Local-only authentication. The launcher prints a URL carrying a one-shot
 * ticket; the page exchanges it for an in-memory bearer token over loopback.
 * Tickets are single-use and short-lived, tokens are revocable, and every
 * state-changing request also checks the Host and Origin headers so a
 * cross-site page cannot drive the local server.
 */
export class GuiAuth {
	#tickets = new Map<string, TicketRecord>();
	#sessions = new Map<string, SessionRecord>();
	#now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	issueTicket(ttlMs = GUI_TICKET_TTL_MS): string {
		this.prune();
		const ticket = randomUrlSafe(TICKET_BYTES);
		this.#tickets.set(ticket, { expiresAt: this.#now() + ttlMs });
		return ticket;
	}

	/** Single use: the record is removed before validation so a replay cannot race. */
	redeemTicket(ticket: unknown): RedeemedCredential | undefined {
		this.prune();
		if (typeof ticket !== "string" || !ticket) return undefined;
		const record = this.#tickets.get(ticket);
		if (!record) return undefined;
		this.#tickets.delete(ticket);
		if (record.expiresAt <= this.#now()) return undefined;
		const token = randomUrlSafe(TOKEN_BYTES);
		const expiresAt = this.#now() + GUI_SESSION_TTL_MS;
		this.#sessions.set(token, { expiresAt });
		return { token, expiresAt };
	}

	authorize(token: unknown): boolean {
		this.prune();
		if (typeof token !== "string" || !token) return false;
		const record = this.#sessions.get(token);
		if (!record) return false;
		if (record.expiresAt <= this.#now()) {
			this.#sessions.delete(token);
			return false;
		}
		return true;
	}

	revoke(token: string): void {
		this.#sessions.delete(token);
	}

	revokeAll(): void {
		this.#sessions.clear();
		this.#tickets.clear();
	}

	prune(): void {
		const now = this.#now();
		for (const [ticket, record] of this.#tickets) if (record.expiresAt <= now) this.#tickets.delete(ticket);
		for (const [token, record] of this.#sessions) if (record.expiresAt <= now) this.#sessions.delete(token);
	}

	/** Only the loopback literal and localhost may address this server. */
	hostAllowed(host: string | null, port: number): boolean {
		if (!host) return false;
		return acceptedAuthorities(port).includes(host.toLowerCase());
	}

	/** Browsers send Origin on cross-origin and WebSocket requests; it must match loopback exactly. */
	originAllowed(origin: string | null, port: number): boolean {
		if (!origin) return false;
		const value = origin.toLowerCase();
		return acceptedOrigins(port).includes(value);
	}

	bootstrap(ticket: string, port: number): GuiBootstrap {
		return { ticket, url: `http://127.0.0.1:${port}/`, serverEpoch: "" };
	}
}

function acceptedAuthorities(port: number): string[] {
	return [`127.0.0.1:${port}`, `localhost:${port}`];
}

function acceptedOrigins(port: number): string[] {
	return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

/** Extracts the bearer token from the WebSocket subprotocol handshake list. */
export function tokenFromProtocols(protocolHeader: string | null): string | undefined {
	if (!protocolHeader) return undefined;
	const protocols = protocolHeader.split(",").map(part => part.trim());
	const index = protocols.indexOf("gui.v1");
	if (index < 0) return undefined;
	const token = protocols[index + 1];
	return token && /^[A-Za-z0-9_-]{20,}$/.test(token) ? token : undefined;
}

/** Bearer token from the Authorization header for HTTP calls. */
export function tokenFromAuthorization(header: string | null): string | undefined {
	if (!header?.startsWith("Bearer ")) return undefined;
	const token = header.slice("Bearer ".length).trim();
	return /^[A-Za-z0-9_-]{20,}$/.test(token) ? token : undefined;
}
