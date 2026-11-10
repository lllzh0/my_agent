// One shared read-only relation model for all three UI studies. No model requests or storage.
globalThis.HistoryPreview = (() => {
	function selectedTaskIds(data, taskId, includeChildren) {
		const ids = new Set([taskId]);
		if (includeChildren) {
			let previousSize;
			do {
				previousSize = ids.size;
				for (const task of data.tasks) if (ids.has(task.parentId)) ids.add(task.id);
			} while (previousSize !== ids.size);
		}
		return ids;
	}
	function roundsFor(data, taskId, includeChildren = false, role = "primary") {
		const ids = selectedTaskIds(data, taskId, includeChildren);
		const linked = new Set(
			data.links
				.filter(link => link.confirmed && ids.has(link.taskId) && link.role === role)
				.map(link => link.roundId),
		);
		return data.rounds.filter(round => linked.has(round.id));
	}
	function unassigned(data) {
		const linked = new Set(
			data.links.filter(link => link.confirmed && link.role === "primary").map(link => link.roundId),
		);
		return data.rounds.filter(round => !linked.has(round.id));
	}
	function primaryTask(data, roundId) {
		const link = data.links.find(item => item.confirmed && item.role === "primary" && item.roundId === roundId);
		return data.tasks.find(task => task.id === link?.taskId);
	}
	return Object.freeze({ roundsFor, unassigned, primaryTask });
})();
