import type { ModelSelection, ModelSummaryWire } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

const THINKING_LABELS = new Map([
	["off", "关闭"],
	["minimal", "极低"],
	["low", "低"],
	["medium", "中"],
	["high", "高"],
	["xhigh", "很高"],
	["max", "最高"],
	["auto", "自动"],
]);

export function thinkingLabel(level: string): string {
	return THINKING_LABELS.get(level) ?? level;
}

export function modelSelectionKey(model: ModelSelection | undefined): string | undefined {
	return model && (model.key ?? `${model.provider}/${model.id}`);
}

export function shortModelName({ label, provider, id }: Pick<ModelSummaryWire, "label" | "provider" | "id">): string {
	const identity = `${provider}/${id}`;
	const title = label.trim();
	const suffix = ` (${identity})`;
	if (title.endsWith(suffix)) return title.slice(0, -suffix.length).trim() || id;
	return title && title !== identity ? title : id;
}

export function findSelectableModels(
	models: readonly ModelSummaryWire[],
	query: string,
	currentKey: string | undefined,
): ModelSummaryWire[] {
	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	const matches = models.filter(model => {
		if (!model.configured) return false;
		const haystack = `${model.label} ${model.provider}/${model.id} ${model.key}`.toLowerCase();
		return terms.every(term => haystack.includes(term));
	});
	return matches.sort((left, right) => Number(right.key === currentKey) - Number(left.key === currentKey));
}

const MAX_MODEL_RESULTS = 60;

export class ModelPicker {
	readonly #dialog = document.createElement("dialog");
	readonly #input: HTMLInputElement;
	readonly #list: HTMLElement;
	readonly #feedback: HTMLElement;
	#models: readonly ModelSummaryWire[] = [];
	#matches: ModelSummaryWire[] = [];
	#currentKey?: string;
	#opener = "choose-model";
	#highlight = 0;

	constructor(select: (model: ModelSummaryWire) => void) {
		this.#dialog.id = "model-picker";
		this.#dialog.setAttribute("aria-labelledby", "model-picker-title");
		this.#dialog.innerHTML = `<header><h2 id="model-picker-title">切换模型</h2><button type="button" id="close-model-picker">关闭</button></header>
			<input id="model-query" type="search" role="combobox" aria-label="搜索模型" aria-expanded="true" aria-controls="model-options" aria-autocomplete="list" autocomplete="off" placeholder="按模型、供应商或连接名搜索" />
			<ul id="model-options" role="listbox" aria-label="可用模型"></ul><p id="model-picker-feedback" role="status" hidden></p>`;
		this.#input = this.#dialog.querySelector<HTMLInputElement>("#model-query")!;
		this.#list = this.#dialog.querySelector<HTMLElement>("#model-options")!;
		this.#feedback = this.#dialog.querySelector<HTMLElement>("#model-picker-feedback")!;
		const choose = (model: ModelSummaryWire) => {
			this.close();
			select(model);
		};
		this.#input.addEventListener("input", event => {
			if (!(event as InputEvent).isComposing) this.#filter();
		});
		this.#input.addEventListener("compositionend", () => this.#filter());
		this.#input.addEventListener("keydown", event => {
			if (event.isComposing || event.keyCode === 229 || !this.#matches.length) return;
			if (event.key === "Enter") {
				event.preventDefault();
				choose(this.#matches[this.#highlight]!);
			} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const step = event.key === "ArrowDown" ? 1 : -1;
				this.#highlight = (this.#highlight + step + this.#matches.length) % this.#matches.length;
				this.#markHighlight();
				this.#list.children[this.#highlight]?.scrollIntoView({ block: "nearest" });
			}
		});
		this.#list.addEventListener("click", event => {
			const target =
				event.target instanceof Element ? event.target.closest<HTMLElement>("[data-model-index]") : null;
			const model = this.#matches[Number(target?.dataset.modelIndex)];
			if (model) choose(model);
		});
		this.#dialog.querySelector("#close-model-picker")?.addEventListener("click", () => this.close());
		this.#dialog.addEventListener("click", event => {
			if (event.target === this.#dialog) this.close();
		});
		this.#dialog.addEventListener("close", () =>
			document.getElementById(this.#opener)?.focus({ preventScroll: true }),
		);
		document.body.append(this.#dialog);
	}

	get visible(): boolean {
		return this.#dialog.open;
	}

	show(models: readonly ModelSummaryWire[], currentKey: string | undefined, opener: string): void {
		this.#models = models;
		this.#currentKey = currentKey;
		this.#opener = opener;
		this.#input.value = "";
		this.#filter();
		this.#dialog.showModal();
		this.#input.focus();
	}

	close(): void {
		if (this.visible) this.#dialog.close();
	}

	#filter(): void {
		const matches = findSelectableModels(this.#models, this.#input.value, this.#currentKey);
		this.#matches = matches.slice(0, MAX_MODEL_RESULTS);
		this.#highlight = 0;
		this.#list.innerHTML = this.#matches
			.map((model, index) => {
				const identity = `${model.provider}/${model.id}`;
				return `<li id="model-option-${index}" data-model-index="${index}" role="option"><div><strong>${esc(shortModelName(model))}</strong>${model.key === this.#currentKey ? '<span class="current-model">当前</span>' : ""}</div>
					<small>${esc(identity)}${model.key === identity ? "" : ` · ${esc(model.key)}`}</small></li>`;
			})
			.join("");
		this.#list.scrollTop = 0;
		this.#feedback.textContent = !this.#models.some(model => model.configured)
			? "没有已配置的模型。可以运行 z9t login 或检查模型连接配置。"
			: !matches.length
				? "没有匹配的模型"
				: matches.length > MAX_MODEL_RESULTS
					? "还有更多模型，可以继续输入以缩小范围。"
					: "";
		this.#feedback.hidden = !this.#feedback.textContent;
		this.#markHighlight();
	}

	#markHighlight(): void {
		const active = this.#list.children[this.#highlight];
		for (const option of this.#list.children) option.setAttribute("aria-selected", String(option === active));
		if (active) this.#input.setAttribute("aria-activedescendant", active.id);
		else this.#input.removeAttribute("aria-activedescendant");
	}
}
