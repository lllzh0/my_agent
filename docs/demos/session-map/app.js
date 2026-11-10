(() => {
	const data = globalThis.HistoryDemoData;
	const model = globalThis.HistoryPreview;
	const chat = document.getElementById("chat-scroller");
	const map = document.getElementById("task-scroller");
	const detail = document.getElementById("task-detail");
	const mainTasks = data.tasks.filter(task => !task.parentId);
	const labels = { in_progress: "进行中", completed: "已完成", pending: "待开始" };
	const state = { view: "chat", selected: "a", chatScroll: 0, mapScroll: 0, excursion: null, mapOpener: null };
	const escape = value =>
		String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
	const taskById = id => data.tasks.find(task => task.id === id);
	const refs = rounds => rounds.map(round => `#${round.number}`).join(" · ");
	const status = task =>
		`<span class="status ${task.status}"><span aria-hidden="true">${task.status === "completed" ? "✓" : task.status === "in_progress" ? "◐" : "○"}</span> ${labels[task.status]}</span>`;
	const checkpoints = {
		a: [
			[true, "基础保存与读取"],
			[true, "关闭后重开一致性"],
			[false, "异常中断后的恢复"],
		],
		"a-bug": [
			[true, "定位持久化入口"],
			[true, "唯一约束与定向冲突处理"],
			[true, "重复导入回归"],
		],
		b: [
			[true, "字段映射"],
			[true, "错误行校验"],
			[true, "批量导入验证"],
		],
		c: [
			[true, "日期与标签参数约定"],
			[false, "组合查询"],
			[false, "空结果提示"],
		],
		d: [
			[false, "确认导出格式"],
			[false, "选择导出字段"],
		],
	};

	function announce(message) {
		document.getElementById("announcer").textContent = message;
	}
	function roundMarkup(round) {
		const task = model.primaryTask(data, round.id);
		return `<article class="round" id="round-${round.id}" data-reading-key="${round.id}" tabindex="-1"><header><span>#${round.number} <span class="round-task">${task ? `${escape(task.label)} · ${escape(task.title)}` : "未归类"}</span></span><time>${round.time}</time></header><p class="user-message">${escape(round.user)}</p><div class="assistant-message"><span class="assistant-mark" aria-hidden="true">墨</span><p>${escape(round.assistant)}</p></div><details class="tool-peek"><summary>▧ <span>${escape(round.file)}</span><span>${round.number === 10 ? "回归检查" : "实现过程"} ⌄</span></summary><p>${escape(round.outcome)}。这是该轮的示例过程摘要。</p></details>${round.id === "u10" ? '<div class="rejoin"><span class="check" aria-hidden="true">✓</span><p><strong>A.1 修复已收尾</strong><span>A 主线还剩异常恢复。</span></p><button type="button" data-open-task="a">看看整体进度 ↗</button></div>' : ""}</article>`;
	}
	function sourceMarkup(round, related = false) {
		return `<details class="source" id="source-${round.id}"><summary><span class="source-number">#${round.number}</span><span><strong>${escape(round.title)}</strong><small>${escape(round.outcome)}</small></span><span class="source-caret" aria-hidden="true">⌄</span></summary><div class="source-body"><p class="source-user">${escape(round.user)}</p><p>${escape(round.assistant)}</p><button type="button" class="text-action" data-jump="${round.id}">${related ? "定位相关原文" : "到会话定位原文"} #${round.number} ↗</button></div></details>`;
	}
	function renderTree() {
		document.getElementById("task-tree").innerHTML = `<p class="section-label">整体任务</p>${mainTasks
			.map(task => {
				const rounds = model.roundsFor(data, task.id);
				const children = data.tasks.filter(child => child.parentId === task.id);
				return `<div class="tree-group"><button type="button" class="tree-node" data-select-task="${task.id}" aria-pressed="${state.selected === task.id}"><span class="task-letter">${task.label}</span><span class="tree-copy"><strong>${escape(task.title)}</strong><small>${rounds.length ? refs(rounds) : "尚无对话"}</small></span><span class="node-symbol" aria-label="${labels[task.status]}">${task.status === "completed" ? "✓" : task.status === "in_progress" ? "◐" : "○"}</span>${task.id === "a" ? '<span class="here">主线所在</span>' : ""}</button>${children.map(child => `<button type="button" class="tree-child" data-select-task="${child.id}" aria-pressed="${state.selected === child.id}"><span aria-hidden="true">└</span><span>${escape(child.label)} ${escape(child.title)}</span><span aria-label="已完成">✓</span></button>`).join("")}</div>`;
			})
			.join(
				"",
			)}<button type="button" class="unassigned" data-select-task="unassigned" aria-pressed="${state.selected === "unassigned"}"><span>未归类</span><span>#6 · 1 轮</span></button><p class="tree-legend">✓ 已完成　◐ 进行中　○ 待开始</p>`;
	}
	function renderDetail() {
		const task = taskById(state.selected);
		if (!task) {
			detail.innerHTML = `<p class="detail-location">正在回看 · 主线仍在 A</p><h3 id="selected-title" tabindex="-1">未归类</h3><p class="detail-summary">这轮只调整日志排版。关联建议还未确认，暂不归入 A。</p><p class="section-label">原始对话</p>${model
				.unassigned(data)
				.map(round => sourceMarkup(round))
				.join("")}`;
			return;
		}
		const rounds = model.roundsFor(data, task.id);
		const related = model.roundsFor(data, task.id, false, "related");
		const children = data.tasks.filter(child => child.parentId === task.id);
		detail.innerHTML = `<p class="detail-location">${task.id === "a" ? "主线所在 · 当前查看" : "正在回看 · 主线仍在 A"}${task.parentId ? `<button type="button" data-select-task="${task.parentId}">返回 A 主线 ↗</button>` : ""}</p><div class="detail-title"><h3 id="selected-title" tabindex="-1"><span>${escape(task.label)}</span>${escape(task.title)}</h3>${status(task)}</div><p class="detail-summary">${escape(task.summary)}</p><section class="memo" aria-label="主线便笺"><span class="memo-icon" aria-hidden="true">⌁</span><div><span class="section-label">这项任务的便笺</span><p>${escape(task.remaining)}</p>${task.id === "a" ? "<small>最近的 3 轮解决了 A.1，A 的完成条件仍保留。</small>" : ""}</div></section><ul class="checkpoints" aria-label="任务进度">${checkpoints[task.id].map(([done, text]) => `<li><span class="${done ? "done" : "todo"}" aria-label="${done ? "已完成" : "待处理"}">${done ? "✓" : "○"}</span>${escape(text)}</li>`).join("")}</ul>${children.length ? `<div class="branch"><div><span class="branch-label">已收尾的支线</span><strong>A.1 · 重复写入修复</strong><small>#8 · #9 · #10　/　3 轮</small></div><button type="button" class="quiet-button" data-select-task="a-bug">按这项任务阅读 ↗</button></div>` : ""}<div class="sources-heading"><h4>${task.parentId ? "支线推进记录" : "主线推进记录"}</h4><span>${rounds.length ? `${refs(rounds)} / ${rounds.length} 轮` : "尚无关联原文"}</span></div>${rounds.length ? rounds.map(round => sourceMarkup(round)).join("") : '<div class="empty"><span aria-hidden="true">○</span><p>这项任务还没开始讨论。<br><small>有计划项，也可以暂时没有对话。</small></p></div>'}${related.length ? `<div class="sources-heading related-heading"><h4>相关引用</h4><span>不计入主线轮次</span></div>${related.map(round => sourceMarkup(round, true)).join("")}` : ""}`;
	}
	function selectTask(id, focus = false) {
		if (id !== "unassigned" && !taskById(id)) return;
		if (state.selected !== id) {
			state.selected = id;
			renderTree();
			renderDetail();
		}
		if (focus) {
			const heading = document.getElementById("selected-title");
			if (window.matchMedia("(max-width: 700px)").matches)
				map.scrollTop += heading.getBoundingClientRect().top - map.getBoundingClientRect().top - 20;
			else map.scrollTop = 0;
			heading.focus({ preventScroll: true });
		}
	}
	function setView(view, focus = false) {
		if (!["chat", "tasks"].includes(view)) return;
		const changed = state.view !== view;
		if (changed) {
			if (state.view === "chat") {
				state.chatScroll = chat.scrollTop;
				state.mapOpener = document.activeElement;
			} else state.mapScroll = map.scrollTop;
			state.view = view;
		}
		for (const name of ["chat", "tasks"]) {
			document.getElementById(`${name}-panel`).hidden = view !== name;
			const tab = document.getElementById(`tab-${name}`);
			tab.setAttribute("aria-selected", String(view === name));
			tab.tabIndex = view === name ? 0 : -1;
		}
		if (changed && view === "chat") chat.scrollTop = state.chatScroll;
		else if (changed) map.scrollTop = state.mapScroll;
		if (location.hash !== `#${view}`) history.replaceState(null, "", `#${view}`);
		if (focus) document.getElementById(`tab-${view}`).focus({ preventScroll: true });
	}
	function openMap(id, opener) {
		if (state.view === "chat") state.mapOpener = opener;
		setView("tasks");
		selectTask(id, true);
		announce("已展开任务全景。会话阅读位置已保留。");
	}
	function resumeChat() {
		setView("chat");
		if (state.mapOpener?.matches("[role=tab]")) document.getElementById("tab-chat").focus({ preventScroll: true });
		else if (state.mapOpener?.isConnected) state.mapOpener.focus({ preventScroll: true });
		else chat.focus({ preventScroll: true });
	}
	function rememberChat() {
		return {
			scroll: state.view === "chat" ? chat.scrollTop : state.chatScroll,
			folds: [...chat.querySelectorAll("details")].map(node => ({ id: node.id, open: node.open })),
		};
	}
	function showReadingBar() {
		const reading = state.excursion;
		document.getElementById("reading-bar").hidden = !reading;
		if (!reading) return;
		const task = taskById(reading.task);
		const round = data.rounds.find(item => item.id === reading.round);
		document.getElementById("reading-label").textContent =
			`正在回看 ${task ? task.label : "未归类"} · 原文 #${round.number}`;
	}
	function jump(id) {
		if (!data.rounds.some(round => round.id === id)) return;
		const saved = state.excursion?.saved ?? rememberChat();
		state.excursion = { saved, task: state.selected, round: id };
		setView("chat");
		showReadingBar();
		chat.querySelectorAll(".is-target").forEach(node => node.classList.remove("is-target"));
		const target = document.getElementById(`round-${id}`);
		target.classList.add("is-target");
		chat.scrollTop += target.getBoundingClientRect().top - chat.getBoundingClientRect().top - 18;
		state.chatScroll = chat.scrollTop;
		target.focus({ preventScroll: true });
		announce("已定位原始对话。可返回任务视图，或回到刚才的会话位置。");
	}
	function restoreChat() {
		if (!state.excursion) return;
		const saved = state.excursion.saved;
		state.excursion = null;
		showReadingBar();
		for (const fold of saved.folds) document.getElementById(fold.id).open = fold.open;
		chat.querySelectorAll(".is-target").forEach(node => node.classList.remove("is-target"));
		chat.scrollTop = saved.scroll;
		state.chatScroll = chat.scrollTop;
		chat.focus({ preventScroll: true });
		announce("已回到跳转前的会话位置。");
	}

	chat.innerHTML = data.rounds.map(roundMarkup).join("");
	for (const round of data.rounds) chat.querySelector(`#round-${round.id} details`).id = `tool-${round.id}`;
	document.getElementById("mini-map").innerHTML = mainTasks
		.map(
			task =>
				`<button type="button" data-open-task="${task.id}" class="mini-node ${task.status}" ${task.id === "a" ? 'aria-current="step"' : ""} aria-label="在任务视图查看 ${task.label} ${escape(task.title)}，${labels[task.status]}${task.id === "a" ? "，主线所在" : ""}"><span>${task.label}</span><span class="mini-status" aria-hidden="true">${task.status === "completed" ? "✓" : task.status === "in_progress" ? "◐" : "○"}</span></button>`,
		)
		.join("");
	const count = statusName => mainTasks.filter(task => task.status === statusName).length;
	document.getElementById("progress-count").innerHTML =
		`<strong>${count("completed")}</strong> 已完成 <i>·</i> <strong>${count("in_progress")}</strong> 进行中 <i>·</i> <strong>${count("pending")}</strong> 待开始`;
	renderTree();
	renderDetail();
	chat.scrollTop = chat.scrollHeight;
	state.chatScroll = chat.scrollTop;
	setView(location.hash === "#tasks" ? "tasks" : "chat");

	document.addEventListener("click", event => {
		const button = event.target.closest("button");
		if (!button) return;
		if (button.dataset.view) {
			if (button.dataset.view === "tasks" && state.view === "chat") state.mapOpener = button;
			setView(button.dataset.view);
		} else if (button.dataset.openTask) openMap(button.dataset.openTask, button);
		else if (button.dataset.selectTask) selectTask(button.dataset.selectTask, true);
		else if (button.dataset.jump) jump(button.dataset.jump);
		else if (button.id === "resume-chat") resumeChat();
		else if (button.id === "back-map") setView("tasks", true);
		else if (button.id === "restore-chat") restoreChat();
		else if (button.id === "latest") {
			state.excursion = null;
			showReadingBar();
			chat.querySelectorAll(".is-target").forEach(node => node.classList.remove("is-target"));
			chat.scrollTop = chat.scrollHeight;
			state.chatScroll = chat.scrollTop;
		}
	});
	document.addEventListener("keydown", event => {
		if (event.key === "Escape" && state.view === "tasks") {
			event.preventDefault();
			resumeChat();
		}
		if (event.target.matches("[role=tab]") && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
			event.preventDefault();
			setView(
				event.key === "Home" ? "chat" : event.key === "End" ? "tasks" : state.view === "chat" ? "tasks" : "chat",
				true,
			);
		}
	});
	window.addEventListener("hashchange", () => setView(location.hash === "#tasks" ? "tasks" : "chat"));
})();
