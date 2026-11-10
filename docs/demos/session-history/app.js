(() => {
	const data = globalThis.HistoryDemoData;
	const model = globalThis.HistoryPreview;
	const app = document.getElementById("prototype");
	const conversation = document.getElementById("conversation");
	const panel = document.getElementById("history-panel");
	const workspace = app.querySelector(".workspace");
	const trigger = document.getElementById("history-trigger");
	const taskMenu = document.getElementById("task-menu");
	const detail = document.getElementById("preview-detail");
	const captions = {
		peek: "01 / 默认只占一个入口。点「任务回看」展开清单，再点轮次定位原文；关闭后恢复完整阅读空间。",
		drawer: "02 / 需要连续回顾时再打开窄侧栏。它只预览任务与轮次，不成为另一套项目管理面板。",
		fold: "03 / 连续修同一个 bug 的第 8–10 轮收成一段。展开仍是原文，消息旁的任务标签可回看不连续轮次。",
	};
	const statusLabels = { pending: "待处理", in_progress: "进行中", completed: "已完成", blocked: "阻塞" };
	const symbols = { pending: "○", in_progress: "◐", completed: "✓", blocked: "!" };
	const candidate = location.hash.slice(1) || new URLSearchParams(location.search).get("view");
	const state = {
		view: Object.hasOwn(captions, candidate) ? candidate : "peek",
		taskId: "a",
		includeChildren: false,
		open: false,
		anchor: "u10",
		returnPoint: undefined,
		previewOrigin: undefined,
		opener: trigger,
	};
	const escape = text =>
		String(text).replace(
			/[&<>"']/g,
			char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
		);
	const announce = text => {
		document.getElementById("announcer").textContent = text;
	};
	const taskById = id => data.tasks.find(task => task.id === id);
	const numberList = rounds => rounds.map(round => `#${round.number}`).join("、");

	function roundMarkup(round) {
		const task = model.primaryTask(data, round.id);
		return `<article class="round" id="round-${round.id}" data-round-id="${round.id}">
      <h3 class="round-heading" tabindex="-1"><span class="round-number">第 ${round.number} 轮</span><time>${round.time}</time><button type="button" class="round-task" data-task="${task?.id ?? "unassigned"}" data-anchor="${round.id}" aria-label="回看${task ? escape(task.title) : "未归类"}的关联轮次"><span class="tiny-dot" aria-hidden="true"></span>${task ? `${escape(task.label)} · ${escape(task.title)}` : "未归类"} ↗</button></h3>
      <p class="user-message">${escape(round.user)}</p>
      <div class="assistant-message"><span class="assistant-mark" aria-hidden="true">✳</span><div class="assistant-copy"><p>${escape(round.assistant)}</p><span class="file-note"><span aria-hidden="true">↳</span><code>${escape(round.file)}</code><span>本轮记录</span></span><div class="message-bottom">${round.time} · 已完成</div></div></div>
      <div class="fold-anchor" id="anchor-${round.id}"></div>
    </article>`;
	}

	function renderConversation() {
		panel.hidden = true;
		workspace.append(panel);
		if (state.view === "fold") {
			conversation.innerHTML =
				data.rounds.slice(0, 7).map(roundMarkup).join("") +
				`<details class="thread-group" id="bug-group"><summary><div class="group-summary-heading"><strong>A.1 · 重复写入修复</strong><span class="status-text">已解决</span><span class="group-count">第 8–10 轮 · 3 轮</span><span class="group-chevron" aria-hidden="true">›</span></div><p class="group-description">定位重复写入 → 添加唯一约束 → 重复导入回归通过</p><p class="group-reminder">展开查看 3 轮原文；A 的异常恢复仍未完成。</p></summary>${data.rounds.slice(7).map(roundMarkup).join("")}</details><div class="thread-tail">这一段结束了，主线还在。<button type="button" data-task="a" data-anchor="u10">回看 A 的第 1、5 轮 ↗</button><div class="fold-anchor" id="fold-tail-anchor"></div></div>`;
		} else {
			conversation.innerHTML = data.rounds.map(roundMarkup).join("");
		}
	}

	function previewRound(round, related = false) {
		return `<button type="button" class="preview-round" data-jump="${round.id}" aria-label="${related ? "查看相关" : "查看"}第 ${round.number} 轮原文：${escape(round.title)}"><span class="preview-round-head"><span class="preview-round-number">#${round.number}</span><span>${escape(round.title)}</span><span class="preview-round-arrow" aria-hidden="true">↗</span></span><p>${escape(round.outcome)}</p></button>`;
	}

	function renderPreview() {
		taskMenu.innerHTML =
			data.tasks
				.map(task => {
					const rounds = model.roundsFor(data, task.id);
					return `<button type="button" data-task="${task.id}" class="${task.parentId ? "task-child" : ""}" aria-current="${state.taskId === task.id}" aria-label="${escape(task.label)} ${escape(task.title)}，${statusLabels[task.status]}，${rounds.length} 轮"><span class="task-status-symbol" aria-hidden="true">${symbols[task.status]}</span><span class="task-code">${escape(task.label)}</span><span>${escape(task.title)}</span><span class="task-count">${rounds.length}</span></button>`;
				})
				.join("") +
			`<button type="button" data-task="unassigned" class="task-unassigned" aria-current="${state.taskId === "unassigned"}"><span class="task-status-symbol" aria-hidden="true">·</span><span>未归类</span><span class="task-count">${model.unassigned(data).length}</span></button>`;
		const task = taskById(state.taskId);
		const rounds = task ? model.roundsFor(data, task.id, state.includeChildren) : model.unassigned(data);
		const related = task
			? model
					.roundsFor(data, task.id, false, "related")
					.filter(round => !rounds.some(primary => primary.id === round.id))
			: [];
		const children = task ? data.tasks.filter(child => child.parentId === task.id) : [];
		const parent = task?.parentId ? taskById(task.parentId) : undefined;
		detail.innerHTML = `<div class="preview-title-row"><h4>${task ? `${escape(task.label)} · ${escape(task.title)}` : "未归类轮次"}</h4>${task ? `<span class="status-text">${statusLabels[task.status]}</span>` : ""}</div><p class="preview-summary">${task ? escape(task.summary) : "这轮只调整日志排版。未确认的关联建议不会自动改变归类。"}</p><p class="rounds-label">${rounds.length ? `${rounds.length} 轮 · ${numberList(rounds)}` : "尚无关联轮次"}</p>${children.length ? `<label class="include-children"><input type="checkbox" id="include-children" ${state.includeChildren ? "checked" : ""}>包含子任务（${children.map(child => model.roundsFor(data, child.id).length).reduce((a, b) => a + b, 0)} 轮）</label>` : ""}<div class="preview-rounds">${rounds.length ? rounds.map(round => previewRound(round)).join("") : '<p class="empty-preview">还没有开始讨论。<br>原始对话没有被过滤或隐藏。</p>'}</div>${related.length ? `<div class="related-block"><p>另有相关轮次 · 不计入上面的主关联</p>${related.map(round => previewRound(round, true)).join("")}</div>` : ""}${task ? `<p class="remaining-note">${escape(task.remaining)}</p>` : ""}${parent ? `<button type="button" class="parent-link" data-task="${parent.id}">回看 ${escape(parent.label)} 主线 ↗</button>` : ""}`;
	}

	function placePanel() {
		if (state.view === "fold" && state.open) {
			const group = document.getElementById("bug-group");
			const anchoredInClosedGroup = group && !group.open && ["u08", "u09", "u10"].includes(state.anchor);
			const slot = anchoredInClosedGroup
				? document.getElementById("fold-tail-anchor")
				: document.getElementById(`anchor-${state.anchor}`);
			(slot || document.getElementById("fold-tail-anchor")).append(panel);
		} else {
			workspace.append(panel);
		}
		panel.hidden = !state.open;
		trigger.setAttribute("aria-expanded", String(state.open));
	}

	function readingPoint() {
		const bounds = conversation.getBoundingClientRect();
		const anchor = Array.from(conversation.querySelectorAll("[data-round-id]")).find(round => {
			if (round.closest("details:not([open])")) return false;
			const rect = round.getBoundingClientRect();
			return rect.height > 0 && rect.bottom > bounds.top + 1 && rect.top < bounds.bottom;
		});
		return {
			top: conversation.scrollTop,
			anchorId: anchor?.id,
			offset: anchor ? anchor.getBoundingClientRect().top - bounds.top : 0,
			groupOpen: document.getElementById("bug-group")?.open,
		};
	}

	function openPreview(taskId = state.taskId, anchor = state.anchor) {
		if (!state.open) {
			state.opener = document.activeElement;
			state.previewOrigin = readingPoint();
		}
		if (taskId !== state.taskId) state.includeChildren = false;
		state.taskId = taskId;
		state.anchor = anchor;
		state.open = true;
		renderPreview();
		placePanel();
		if (state.view === "fold") panel.scrollIntoView({ block: "nearest" });
		taskMenu.querySelector('[aria-current="true"]')?.focus({ preventScroll: true });
		announce(`正在预览${taskById(taskId)?.title ?? "未归类轮次"}，当前任务未改变。`);
	}

	function closePreview(restoreFocus = true) {
		state.open = false;
		placePanel();
		if (restoreFocus) (state.opener?.isConnected ? state.opener : trigger).focus({ preventScroll: true });
	}

	function jumpToRound(id) {
		const target = document.getElementById(`round-${id}`);
		if (!target) return;
		if (!state.returnPoint) state.returnPoint = state.previewOrigin || readingPoint();
		closePreview(false);
		const containingGroup = target.closest("details");
		if (containingGroup) containingGroup.open = true;
		for (const item of conversation.querySelectorAll(".is-highlighted")) item.classList.remove("is-highlighted");
		target.classList.add("is-highlighted");
		target.scrollIntoView({ block: "center" });
		target.querySelector(".round-heading").focus({ preventScroll: true });
		const round = data.rounds.find(item => item.id === id);
		document.getElementById("reading-label").textContent = `回看原文 · 第 ${round.number} 轮`;
		document.getElementById("reading-bar").hidden = false;
		announce(`已定位第 ${round.number} 轮原文。可以返回刚才的位置。`);
	}

	function restoreReading() {
		if (!state.returnPoint) return;
		closePreview(false);
		const group = document.getElementById("bug-group");
		if (group && state.returnPoint.groupOpen !== undefined) group.open = state.returnPoint.groupOpen;
		for (const item of conversation.querySelectorAll(".is-highlighted")) item.classList.remove("is-highlighted");
		document.getElementById("reading-bar").hidden = true;
		const anchor = state.returnPoint.anchorId ? document.getElementById(state.returnPoint.anchorId) : undefined;
		const top =
			anchor && anchor.getClientRects().length
				? conversation.scrollTop +
					anchor.getBoundingClientRect().top -
					conversation.getBoundingClientRect().top -
					state.returnPoint.offset
				: state.returnPoint.top;
		conversation.scrollTo({ top, behavior: "instant" });
		state.returnPoint = undefined;
		trigger.focus({ preventScroll: true });
		announce("已返回刚才的阅读位置。原始对话顺序未改变。");
	}

	function setView(view) {
		state.view = view;
		state.open = false;
		state.returnPoint = undefined;
		state.anchor = "u10";
		document.getElementById("reading-bar").hidden = true;
		app.dataset.view = view;
		app.setAttribute("aria-labelledby", `tab-${view}`);
		for (const button of document.querySelectorAll("[data-view][role=tab]")) {
			button.setAttribute("aria-selected", String(button.dataset.view === view));
			button.tabIndex = button.dataset.view === view ? 0 : -1;
		}
		document.getElementById("variant-caption").textContent = captions[view];
		trigger.querySelector("span").textContent = view === "drawer" ? "任务侧栏" : "任务回看";
		renderConversation();
		renderPreview();
		placePanel();
		requestAnimationFrame(() => conversation.scrollTo({ top: conversation.scrollHeight, behavior: "instant" }));
	}

	document.addEventListener("click", event => {
		const button = event.target.closest("button");
		if (!button) {
			if (state.open && state.view === "peek" && !panel.contains(event.target)) closePreview(false);
			return;
		}
		if (button.dataset.view) {
			location.hash = button.dataset.view;
			setView(button.dataset.view);
		} else if (button.dataset.task) {
			openPreview(button.dataset.task, button.dataset.anchor || state.anchor);
		} else if (button.dataset.jump) {
			jumpToRound(button.dataset.jump);
		}
	});
	trigger.addEventListener("click", () => (state.open ? closePreview() : openPreview()));
	document.getElementById("close-history").addEventListener("click", () => closePreview());
	document.getElementById("return-reading").addEventListener("click", restoreReading);
	detail.addEventListener("change", event => {
		if (event.target.id !== "include-children") return;
		state.includeChildren = event.target.checked;
		renderPreview();
		document.getElementById("include-children")?.focus();
	});
	document.getElementById("latest").addEventListener("click", () => {
		closePreview(false);
		state.returnPoint = undefined;
		document.getElementById("reading-bar").hidden = true;
		for (const item of conversation.querySelectorAll(".is-highlighted")) item.classList.remove("is-highlighted");
		conversation.scrollTo({ top: conversation.scrollHeight });
	});
	document.addEventListener("keydown", event => {
		if (event.key === "Escape" && state.open) {
			closePreview();
			event.preventDefault();
		}
		const tab = event.target.closest("[role=tab]");
		if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
		event.preventDefault();
		const views = Object.keys(captions);
		const index = views.indexOf(state.view);
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? 2
					: (index + (event.key === "ArrowLeft" ? -1 : 1) + views.length) % views.length;
		setView(views[next]);
		location.hash = views[next];
		document.getElementById(`tab-${views[next]}`).focus();
	});
	window.addEventListener("hashchange", () => {
		const next = location.hash.slice(1);
		if (Object.hasOwn(captions, next) && state.view !== next) setView(next);
	});
	setView(state.view);
})();
