import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { MAX_TIMER_DELAY_MS, sleepLong, sleepUntil } from "@oh-my-pi/pi-utils/async";

function mockMonotonicScheduler(elapsedForWait: (delayMs: number) => number = delayMs => delayMs) {
	const startedAt = 10_000;
	let now = startedAt;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	const wait = vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
		options?.signal?.throwIfAborted();
		now += elapsedForWait(delayMs);
		options?.signal?.throwIfAborted();
	});
	return { elapsed: () => now - startedAt, wait };
}

describe("sleepLong", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	it("waits until the requested monotonic deadline", async () => {
		const clock = mockMonotonicScheduler();

		await sleepLong(60_000);

		expect(clock.elapsed()).toBe(60_000);
	});

	it("waits across the native timer boundary without overflowing a timer", async () => {
		const clock = mockMonotonicScheduler(delayMs => {
			if (delayMs > MAX_TIMER_DELAY_MS) throw new RangeError("timer overflow");
			return delayMs;
		});
		const delayMs = MAX_TIMER_DELAY_MS + 1_000;

		await sleepLong(delayMs);

		expect(clock.elapsed()).toBe(delayMs);
	});

	it("re-arms after early wakes until the full delay has elapsed", async () => {
		const clock = mockMonotonicScheduler(delayMs => Math.max(1, delayMs / 2));

		await sleepLong(60_000);

		expect(clock.elapsed()).toBeGreaterThanOrEqual(60_000);
	});

	it("propagates an abort during a wait", async () => {
		const controller = new AbortController();
		mockMonotonicScheduler(delayMs => {
			controller.abort(new Error("cancelled"));
			return delayMs;
		});

		await expect(sleepLong(MAX_TIMER_DELAY_MS + 1_000, controller.signal)).rejects.toThrow("cancelled");
	});

	it("rejects a pre-aborted zero-length sleep without arming a timer", async () => {
		const clock = mockMonotonicScheduler();
		const controller = new AbortController();
		controller.abort();

		await expect(sleepLong(0, controller.signal)).rejects.toThrow("The operation was aborted");
		expect(clock.wait).not.toHaveBeenCalled();
	});
});

describe("sleepUntil", () => {
	it("finishes a quota deadline after suspend within one second of active runtime", async () => {
		let wall = 10_000;
		let activeMs = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
		const wait = vi.spyOn(scheduler, "wait").mockImplementation(async delayMs => {
			activeMs += delayMs;
			wall += 220 * 60_000;
		});

		try {
			await sleepUntil(10_000 + 120 * 60_000);

			expect(activeMs).toBeLessThanOrEqual(1_000);
			expect(Date.now()).toBeGreaterThanOrEqual(7_210_000);
		} finally {
			wait.mockRestore();
			clock.mockRestore();
		}
	});

	it("waits through early wakes and backward clock corrections until the deadline", async () => {
		let wall = 10_000;
		let firstWake = true;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
		const wait = vi.spyOn(scheduler, "wait").mockImplementation(async delayMs => {
			wall += firstWake ? -2_000 : Math.max(1, delayMs / 2);
			firstWake = false;
		});

		try {
			await sleepUntil(12_000);

			expect(wall).toBeGreaterThanOrEqual(12_000);
			expect(wall).toBeLessThan(12_001);
		} finally {
			wait.mockRestore();
			clock.mockRestore();
		}
	});

	it("keeps cancellation when the deadline expires during an active wait", async () => {
		let wall = 10_000;
		const controller = new AbortController();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
		const wait = vi.spyOn(scheduler, "wait").mockImplementation(async () => {
			wall = 20_000;
			controller.abort(new Error("cancelled at reset"));
		});

		try {
			await expect(sleepUntil(12_000, controller.signal)).rejects.toThrow("cancelled at reset");
		} finally {
			wait.mockRestore();
			clock.mockRestore();
		}
	});

	it("rejects a pre-aborted expired deadline without starting a timer", async () => {
		const controller = new AbortController();
		controller.abort(new Error("cancelled before reset"));
		const wait = vi.spyOn(scheduler, "wait");

		try {
			await expect(sleepUntil(Date.now() - 1, controller.signal)).rejects.toThrow("cancelled before reset");
			expect(wait).not.toHaveBeenCalled();
		} finally {
			wait.mockRestore();
		}
	});
});
