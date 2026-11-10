import { expect, test } from "bun:test";
import "./fixture.js";
import "./model.js";

const data = globalThis.HistoryDemoData;
const model = globalThis.HistoryPreview;
const numbers = rounds => rounds.map(round => round.number);

test("non-contiguous A and B previews preserve original round numbers", () => {
	expect(numbers(model.roundsFor(data, "a"))).toEqual([1, 5]);
	expect(numbers(model.roundsFor(data, "b"))).toEqual([2, 3, 4]);
});
test("resolved bug is separate and included only on explicit request", () => {
	expect(numbers(model.roundsFor(data, "a-bug"))).toEqual([8, 9, 10]);
	expect(numbers(model.roundsFor(data, "a", true))).toEqual([1, 5, 8, 9, 10]);
	expect(data.tasks.find(task => task.id === "a").status).toBe("in_progress");
});
test("one round can be C's primary and B's related reference without duplication", () => {
	expect(numbers(model.roundsFor(data, "c"))).toEqual([7]);
	expect(numbers(model.roundsFor(data, "b", false, "related"))).toEqual([7]);
	expect(model.primaryTask(data, "u07").id).toBe("c");
});
test("unconfirmed suggestion does not silently classify round 6", () => {
	expect(numbers(model.unassigned(data))).toEqual([6]);
	expect(model.primaryTask(data, "u06")).toBeUndefined();
});
test("task D remains available with zero associated rounds", () => {
	expect(model.roundsFor(data, "d")).toEqual([]);
	expect(data.tasks.find(task => task.id === "d").status).toBe("pending");
});
test("previewing never removes or reorders any original round or changes task state", () => {
	const original = JSON.stringify(data);
	for (const task of data.tasks) {
		model.roundsFor(data, task.id, true);
		model.roundsFor(data, task.id, false, "related");
	}
	expect(numbers(data.rounds)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	expect(JSON.stringify(data)).toBe(original);
});
