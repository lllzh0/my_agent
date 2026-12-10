import { expect, test } from "bun:test";
import type { ModelSummaryWire } from "@z9t/workflow-ui-protocol";
import { findSelectableModels, shortModelName } from "../src/model-picker";

const models: ModelSummaryWire[] = [
	{ key: "daily", provider: "provider-a", id: "reason", label: "日常连接", configured: true },
	{ key: "review", provider: "provider-a", id: "reason", label: "审稿连接", configured: true },
	{ key: "unused", provider: "provider-a", id: "reason", label: "待配置", configured: false },
	{ key: "other", provider: "provider-b", id: "fast", label: "快速连接", configured: true },
];

test("model search can distinguish two connections for the same model and skips unusable entries", () => {
	expect(findSelectableModels(models, "  PROVIDER-A  review  ", "daily").map(model => model.key)).toEqual(["review"]);
	expect(findSelectableModels(models, "reason", "review").map(model => model.key)).toEqual(["review", "daily"]);
	expect(findSelectableModels(models, "待配置", "daily")).toEqual([]);
});

test("catalog identities are displayed once while custom model names are preserved", () => {
	expect(shortModelName({ ...models[0]!, label: "推理模型 (provider-a/reason)" })).toBe("推理模型");
	expect(shortModelName({ ...models[0]!, label: "provider-a/reason" })).toBe("reason");
	expect(shortModelName({ ...models[0]!, label: "日常连接 (实验)" })).toBe("日常连接 (实验)");
});
