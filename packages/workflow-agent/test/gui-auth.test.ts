import { expect, test } from "bun:test";
import { GuiAuth, tokenFromAuthorization, tokenFromProtocols } from "../src/gui/auth";

const PORT = 47821;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const HOST = `127.0.0.1:${PORT}`;

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
	let value = start;
	return { now: () => value, advance: ms => (value += ms) };
}

test("a ticket is single-use and only redeemable before it expires", () => {
	const time = clock();
	const auth = new GuiAuth(time.now);
	const ticket = auth.issueTicket(1_000);
	expect(ticket.length).toBeGreaterThanOrEqual(24);
	const redeemed = auth.redeemTicket(ticket);
	expect(redeemed?.token.length).toBeGreaterThanOrEqual(32);
	expect(auth.redeemTicket(ticket)).toBeUndefined();
	expect(auth.authorize(redeemed?.token)).toBe(true);

	const expired = auth.issueTicket(500);
	time.advance(600);
	expect(auth.redeemTicket(expired)).toBeUndefined();
});

test("session tokens expire, revoke individually and revoke all", () => {
	const time = clock();
	const auth = new GuiAuth(time.now);
	const first = auth.redeemTicket(auth.issueTicket())!;
	const second = auth.redeemTicket(auth.issueTicket())!;
	expect(auth.authorize(first.token)).toBe(true);
	auth.revoke(first.token);
	expect(auth.authorize(first.token)).toBe(false);
	auth.revokeAll();
	expect(auth.authorize(second.token)).toBe(false);
	const fresh = auth.redeemTicket(auth.issueTicket())!;
	expect(auth.authorize(fresh.token)).toBe(true);
});

test("tokens stop working after their TTL", () => {
	const time = clock();
	const auth = new GuiAuth(time.now);
	const credential = auth.redeemTicket(auth.issueTicket())!;
	time.advance(24 * 60 * 60 * 1000);
	expect(auth.authorize(credential.token)).toBe(false);
});

test("Host and Origin must be loopback and match the actual port", () => {
	const auth = new GuiAuth();
	expect(auth.hostAllowed(HOST, PORT)).toBe(true);
	expect(auth.hostAllowed(`LOCALHOST:${PORT}`, PORT)).toBe(true);
	expect(auth.hostAllowed(`127.0.0.1:${PORT + 1}`, PORT)).toBe(false);
	expect(auth.hostAllowed("evil.example:47821", PORT)).toBe(false);
	expect(auth.hostAllowed(null, PORT)).toBe(false);
	expect(auth.originAllowed(ORIGIN, PORT)).toBe(true);
	expect(auth.originAllowed(`http://localhost:${PORT}`, PORT)).toBe(true);
	expect(auth.originAllowed(`https://127.0.0.1:${PORT}`, PORT)).toBe(false);
	expect(auth.originAllowed("null", PORT)).toBe(false);
	expect(auth.originAllowed(null, PORT)).toBe(false);
});

test("WebSocket subprotocol handshake carries the bearer token", () => {
	const token = "a".repeat(43);
	expect(tokenFromProtocols(`gui.v1, ${token}`)).toBe(token);
	expect(tokenFromProtocols(`gui.v1,${token}`)).toBe(token);
	expect(tokenFromProtocols(token)).toBeUndefined();
	expect(tokenFromProtocols("gui.v1, short")).toBeUndefined();
	expect(tokenFromProtocols(null)).toBeUndefined();
	expect(tokenFromAuthorization(`Bearer ${token}`)).toBe(token);
	expect(tokenFromAuthorization(token)).toBeUndefined();
	expect(tokenFromAuthorization("Bearer ")).toBeUndefined();
});
