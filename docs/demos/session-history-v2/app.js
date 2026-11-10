(() => {
	const data = globalThis.HistoryDemoData;
	const model = globalThis.HistoryPreview;
	const app = document.getElementById("app");
	const conversation = document.getElementById("conversation");
	const toolbar = document.getElementById("view-toolbar");
	const note = document.getElementById("note");
	const rail = document.getElementById("margin-rail");
	const dialog = document.getElementById("artifact-dialog");
	const statuses = { in_progress: "进行中", completed: "已完成", pending: "待开始" };
	const variants = ["resume", "digest", "margin"];
	const captions = {
		resume: "主线便笺：平时只留一行提醒，需要时展开上次进度、未完成项与原文依据。",
		digest: "按任务阅读：主动进入回看模式，把不连续轮次归到同一任务下；原始时间线可随时返回。",
		margin: "沿途标记：时间线保持原样，用窄边栏找任务、跳轮次；连续的 bug 过程可以折叠。",
	};
	const state = {
		variant: "resume",
		task: "a",
		includeChildren: false,
		raw: false,
		reading: null,
		opener: null,
		railSelected: false,
	};
	const escape = value =>
		String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
	const taskById = id => data.tasks.find(task => task.id === id);
	const mainTasks = data.tasks.filter(task => !task.parentId);
	const numbers = rounds => rounds.map(round => `#${round.number}`).join(" · ");
	const status = task =>
		`<span class="status ${task.status === "in_progress" ? "active" : ""}">${statuses[task.status]}</span>`;
	const roundLink = (round, related = false) =>
		`<button type="button" class="round-link" data-jump="${round.id}" aria-label="${related ? "相关" : "查看"}第 ${round.number} 轮原文"><span class="round-no">#${round.number}</span><span>${escape(round.title)}<small>${escape(round.outcome)}</small></span><span class="arrow" aria-hidden="true">↗</span></button>`;
	const artifact = () =>
		'<button type="button" class="artifact-button" data-artifact><span class="artifact-glyph" aria-hidden="true">▧</span><span><strong>重复写入修复 · 结果摘要</strong>storage.ts / 回归记录 <span>· 示例</span></span><span class="arrow" aria-hidden="true">↗</span></button>';

	function roundMarkup(round) {
		const task = model.primaryTask(data, round.id);
		return `<article class="round" id="round-${round.id}" data-reading-key="${round.id}" tabindex="-1"><header class="round-head"><span class="round-label"><span>#${round.number}</span><span class="task-tag">${task ? `${escape(task.label)} · ${escape(task.title)}` : "未归类"}</span></span><time>${round.time}</time></header><p class="user-message">${escape(round.user)}</p><div class="assistant-message"><span class="assistant-mark" aria-hidden="true">墨</span><p>${escape(round.assistant)}</p></div><details class="tool-peek"><summary><span>${round.number === 10 ? "回归检查" : "实现过程"}</span><span class="file-chip">${escape(round.file)}</span><span>展开</span></summary><p>示例过程摘要：${escape(round.outcome)}。此处代表一轮中的工具过程，不额外计为聊天轮次。</p></details><p class="outcome-line">${escape(round.outcome)}</p>${round.id === "u10" && state.variant === "resume" ? '<div class="rejoin"><p>这段修复已结束。A 的异常恢复仍待验证。</p><button type="button" class="text-action" data-note-task="a">回看 A 的主线与下一步 ↗</button></div>' : ""}</article>`;
	}

	function taskCard(task) {
		const primary = model.roundsFor(data, task.id);
		const related = model.roundsFor(data, task.id, false, "related");
		const children = data.tasks.filter(child => child.parentId === task.id);
		return `<details class="task-card" id="card-${task.id}"><summary data-reading-key="task-${task.id}"><span class="task-letter">${escape(task.label)}</span><span><h3>${escape(task.title)}</h3><small>${primary.length ? `${numbers(primary)} · ${primary.length} 轮推进` : "尚无对话"}${children.length ? " / 1 段支线" : ""}</small></span><span class="summary-side">${status(task)}<br>⌄</span></summary><div class="task-content"><p>${escape(task.summary)}</p>${primary.length ? primary.map(round => roundLink(round)).join("") : '<p class="empty">还没有开始讨论；不把计划项显示成已完成。</p>'}${children.map(child => `<div class="child-note"><strong>${escape(child.label)} · ${escape(child.title)} / 已解决</strong>关联 ${numbers(model.roundsFor(data, child.id))}，不计入 A 主线的两轮。<br><button type="button" class="text-action" data-note-task="${child.id}">查看支线过程 ↗</button></div>${artifact()}`).join("")}${related.length ? `<p class="section-label">相关引用 · 不计入主关联</p>${related.map(round => roundLink(round, true)).join("")}` : ""}<p class="next-step">${escape(task.remaining)}</p></div></details>`;
	}

	function renderConversation() {
		app.dataset.raw = String(state.raw);
		if (state.variant === "digest" && !state.raw) {
			conversation.innerHTML =
				'<p class="index-intro">同一份对话的另一种读法 · 任务状态与原文依据一起看</p>' +
				mainTasks.map(taskCard).join("") +
				`<details class="task-card" id="card-unassigned"><summary data-reading-key="task-unassigned"><span class="task-letter">·</span><span><h3>未归类</h3><small>#6 · 日志排版</small></span><span class="summary-side">1 轮<br>⌄</span></summary><div class="task-content"><p>存在未确认的关联建议，不自动归入 A。</p>${model
					.unassigned(data)
					.map(round => roundLink(round))
					.join(
						"",
					)}</div></details><p class="index-tail">A 的主关联为 #1、#5；B 为 #2、#3、#4。分组预览不重排或改写原文。</p>`;
		} else if (state.variant === "margin") {
			conversation.innerHTML =
				data.rounds.slice(0, 7).map(roundMarkup).join("") +
				`<details class="bug-fold" id="bug-fold"><summary data-reading-key="fold-bug"><div class="fold-head"><span class="task-tag">A.1</span><strong>重复写入修复</strong><span class="status">已解决 · #8–#10</span></div><p>定位问题 → 唯一约束 → 重复导入回归<br>A 主线仍剩异常恢复；展开可看 3 轮原文。</p></summary>${data.rounds.slice(7).map(roundMarkup).join("")}</details>${artifact()}`;
		} else conversation.innerHTML = data.rounds.map(roundMarkup).join("");
		renderToolbar();
		markLinks();
	}

	function renderToolbar() {
		if (state.variant === "resume")
			toolbar.innerHTML =
				'<button id="note-toggle" class="mainline-button" type="button" data-note-task="a" aria-controls="note" aria-expanded="false"><strong>主线 A · 数据持久化</strong><span class="mainline-copy">重复写入已修复，异常恢复待验证</span><span class="caret" aria-hidden="true">⌄</span></button>';
		else
			toolbar.innerHTML = `<div class="toolbar-split"><span>${state.variant === "margin" ? "正在回看：A 下的修复已结束，主线仍在进行" : state.raw ? "原始对话 · 按时间排列" : "按任务回看 · 4 个主线节点"}</span>${state.variant === "digest" ? `<button id="raw-toggle" type="button">${state.raw ? "按任务阅读" : "查看时间线"}</button>` : '<button type="button" data-note-task="a">任务便笺</button>'}</div>`;
	}

	function renderRail() {
		rail.hidden = state.variant !== "margin";
		rail.innerHTML =
			'<span class="rail-title">任务</span>' +
			mainTasks
				.map(
					task =>
						`<button class="rail-task" type="button" data-note-task="${task.id}" aria-label="回看 ${task.label} ${escape(task.title)}" aria-pressed="${state.railSelected && state.task === task.id}">${task.label}</button>`,
				)
				.join("") +
			'<span class="rail-separator" aria-hidden="true"></span>' +
			data.rounds
				.map(
					round =>
						`<button type="button" class="rail-dot" data-jump="${round.id}" aria-label="沿时间线查看第 ${round.number} 轮">${round.number}</button>`,
				)
				.join("");
	}

	function markLinks() {
		const selected =
			state.railSelected && state.variant === "margin"
				? new Set(model.roundsFor(data, state.task, state.includeChildren).map(round => round.id))
				: new Set();
		for (const round of data.rounds) {
			document.getElementById(`round-${round.id}`)?.classList.toggle("is-linked", selected.has(round.id));
			rail.querySelector(`[data-jump="${round.id}"]`)?.classList.toggle("linked", selected.has(round.id));
		}
	}

	function renderNote() {
		document.getElementById("note-tasks").innerHTML =
			mainTasks
				.map(
					task =>
						`<button type="button" data-note-task="${task.id}" aria-label="便笺 ${task.label} ${escape(task.title)}" aria-pressed="${state.task === task.id}">${task.label}</button>`,
				)
				.join("") + '<button type="button" data-note-task="unassigned" aria-label="便笺 未归类">·</button>';
		const task = taskById(state.task);
		const rounds = task ? model.roundsFor(data, task.id, state.includeChildren) : model.unassigned(data);
		const related = task
			? model.roundsFor(data, task.id, false, "related").filter(round => !rounds.includes(round))
			: [];
		const children = task ? data.tasks.filter(child => child.parentId === task.id) : [];
		document.getElementById("note-body").innerHTML =
			`<div class="note-title"><h3>${task ? `${escape(task.label)} · ${escape(task.title)}` : "未归类轮次"}</h3>${task ? status(task) : ""}</div><p class="note-summary">${task ? escape(task.summary) : "#6 只调整日志排版。未确认的建议不会改变历史关联。"}</p>${task ? `<p class="next-step">${escape(task.remaining)}</p>` : ""}${children.length ? '<div class="child-note"><strong>支线已解决 ≠ 主线已完成</strong>A.1 重复写入修复 · #8、#9、#10</div><label class="include-label"><input id="include-subtasks" type="checkbox" ' + (state.includeChildren ? "checked" : "") + ">预览中包含这段支线</label>" : ""}<p class="section-label">${rounds.length ? `原文依据 · ${numbers(rounds)}` : "尚无关联原文"}</p>${rounds.length ? rounds.map(round => roundLink(round)).join("") : '<p class="empty">这项任务还没有开始讨论。</p>'}${related.length ? `<p class="section-label">相关引用 · 不计入上面的主关联</p>${related.map(round => roundLink(round, true)).join("")}` : ""}${task?.parentId ? '<button type="button" class="text-action" data-note-task="a">回看 A 主线 ↗</button>' : ""}`;
		document.getElementById("note-toggle")?.setAttribute("aria-expanded", String(!note.hidden));
	}

	function openNote(id, opener) {
		if (state.task !== id) state.includeChildren = false;
		state.task = id;
		if (opener && !note.contains(opener)) state.opener = opener;
		state.railSelected = true;
		note.hidden = false;
		renderNote();
		for (const button of rail.querySelectorAll("[data-note-task]"))
			button.setAttribute("aria-pressed", String(button.dataset.noteTask === id));
		markLinks();
		document.getElementById("note-close").focus({ preventScroll: true });
	}
	function closeNote(restoreFocus = true) {
		note.hidden = true;
		document.getElementById("note-toggle")?.setAttribute("aria-expanded", "false");
		if (restoreFocus && state.opener?.isConnected) state.opener.focus({ preventScroll: true });
	}

	function visibleInDetails(node) {
		for (let parent = node.parentElement; parent && parent !== conversation; parent = parent.parentElement) {
			if (parent.tagName === "DETAILS" && !parent.open && !parent.querySelector(":scope > summary")?.contains(node))
				return false;
		}
		return true;
	}
	function rememberReading() {
		const top = conversation.getBoundingClientRect().top;
		const anchor = [...conversation.querySelectorAll("[data-reading-key]")].find(
			node => visibleInDetails(node) && node.getBoundingClientRect().bottom > top + 8,
		);
		return {
			raw: state.raw,
			key: anchor?.dataset.readingKey,
			offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
			scroll: conversation.scrollTop,
			folds: [...conversation.querySelectorAll("details[id]")].map(node => ({ id: node.id, open: node.open })),
		};
	}
	function jump(id) {
		if (!state.reading) state.reading = rememberReading();
		closeNote(false);
		if (dialog.open) dialog.close();
		if (state.variant === "digest" && !state.raw) {
			state.raw = true;
			renderConversation();
		}
		const target = document.getElementById(`round-${id}`);
		if (!target) return;
		for (let parent = target.parentElement; parent && parent !== conversation; parent = parent.parentElement)
			if (parent.tagName === "DETAILS") parent.open = true;
		conversation.querySelectorAll(".is-target").forEach(node => node.classList.remove("is-target"));
		target.classList.add("is-target");
		conversation.scrollTop += target.getBoundingClientRect().top - conversation.getBoundingClientRect().top - 14;
		target.focus({ preventScroll: true });
		document.getElementById("return-bar").hidden = false;
		document.getElementById("return-label").textContent =
			`原文 #${data.rounds.find(round => round.id === id).number} · 只读回看`;
		document.getElementById("announcer").textContent = "已定位原文，可返回刚才的位置。";
	}
	function returnReading() {
		const saved = state.reading;
		if (!saved) return;
		state.raw = saved.raw;
		renderConversation();
		for (const fold of saved.folds) {
			const node = document.getElementById(fold.id);
			if (node) node.open = fold.open;
		}
		const anchor = conversation.querySelector(`[data-reading-key="${saved.key}"]`);
		conversation.scrollTop = saved.scroll;
		if (anchor)
			conversation.scrollTop +=
				anchor.getBoundingClientRect().top - conversation.getBoundingClientRect().top - saved.offset;
		state.reading = null;
		document.getElementById("return-bar").hidden = true;
		conversation.focus({ preventScroll: true });
	}
	function setVariant(value, focus = false) {
		state.variant = variants.includes(value) ? value : "resume";
		state.raw = false;
		state.reading = null;
		state.railSelected = false;
		state.includeChildren = false;
		closeNote(false);
		app.dataset.variant = state.variant;
		app.setAttribute("aria-labelledby", `tab-${state.variant}`);
		for (const button of document.querySelectorAll("[data-variant][role=tab]")) {
			button.setAttribute("aria-selected", String(button.dataset.variant === state.variant));
			button.tabIndex = button.dataset.variant === state.variant ? 0 : -1;
		}
		document.getElementById("variant-caption").textContent = captions[state.variant];
		document.getElementById("return-bar").hidden = true;
		renderConversation();
		renderRail();
		conversation.scrollTop = state.variant === "digest" ? 0 : conversation.scrollHeight;
		if (focus) document.getElementById(`tab-${state.variant}`).focus();
	}

	document.addEventListener("click", event => {
		const button = event.target.closest("button");
		if (!button) return;
		if (button.dataset.variant) {
			location.hash = button.dataset.variant;
			setVariant(button.dataset.variant);
		} else if (button.dataset.noteTask) {
			if (button.id === "note-toggle" && !note.hidden) closeNote();
			else openNote(button.dataset.noteTask, button);
		} else if (button.dataset.jump) jump(button.dataset.jump);
		else if (button.hasAttribute("data-artifact")) dialog.showModal();
		else if (button.id === "note-close") closeNote();
		else if (button.id === "return-reading") returnReading();
		else if (button.id === "raw-toggle") {
			state.raw = !state.raw;
			state.reading = null;
			document.getElementById("return-bar").hidden = true;
			renderConversation();
			conversation.scrollTop = state.raw ? conversation.scrollHeight : 0;
		} else if (button.id === "latest") {
			state.raw = state.variant === "digest";
			state.reading = null;
			closeNote(false);
			renderConversation();
			document.getElementById("return-bar").hidden = true;
			conversation.scrollTop = conversation.scrollHeight;
		}
	});
	document.addEventListener("change", event => {
		if (event.target.id === "include-subtasks") {
			state.includeChildren = event.target.checked;
			renderNote();
			markLinks();
			document.getElementById("include-subtasks").focus({ preventScroll: true });
		}
	});
	document.addEventListener("keydown", event => {
		if (event.key === "Escape" && !note.hidden && !dialog.open) {
			event.preventDefault();
			closeNote();
		}
		if (event.target.matches("[role=tab]") && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
			event.preventDefault();
			const index = variants.indexOf(state.variant);
			const next =
				event.key === "Home" ? 0 : event.key === "End" ? 2 : (index + (event.key === "ArrowRight" ? 1 : 2)) % 3;
			location.hash = variants[next];
			setVariant(variants[next], true);
		}
	});
	window.addEventListener("hashchange", () => {
		const value = location.hash.slice(1);
		if (value !== state.variant) setVariant(value);
	});
	setVariant(location.hash.slice(1));
})();
