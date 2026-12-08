/** Product capabilities only. Keep native/extension discovery outside this allowlist. */
export const TOOL_ACCESS_NAME = "request_tool";
export const CONTROL_TOOL_NAMES = [TOOL_ACCESS_NAME, "request_skill", "request_mcp"] as const;
/** Project memory has a user-facing control only in the workbench. */
export const PROJECT_MEMORY_TOOL = "project_memory";

/** Selectable preset tools; the permission request entry point is registered separately. */
export const PRODUCT_TOOL_NAMES = [
	"read",
	"write",
	"edit",
	"ls",
	"grep",
	"find",
	"bash",
	"job_output",
	"job_stop",
	"web_search",
	"web_fetch",
	"read_document",
	"read_source",
	"search_source",
	"write_report",
	"mcp_list",
	"mcp_call",
	"import_mcp_source",
	"task_list",
	"task_update",
	"ask_user",
	"goal",
] as const;

export const BARE_TOOL_NAMES = PRODUCT_TOOL_NAMES.filter(
	name => !["mcp_list", "mcp_call", "import_mcp_source"].includes(name),
);
