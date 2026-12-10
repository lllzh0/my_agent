export const DEFAULT_GUI_PORT = 47821;

/** Shared argument grammar keeps option values out of the launcher's subcommand routing. */
export const CLI_OPTIONS = {
	help: { type: "boolean", short: "h" },
	gui: { type: "boolean" },
	"gui-port": { type: "string" },
	demo: { type: "boolean" },
	light: { type: "boolean" },
	print: { type: "boolean", short: "p" },
	defaults: { type: "boolean" },
	home: { type: "string" },
	cwd: { type: "string" },
	from: { type: "string" },
	"dry-run": { type: "boolean" },
	"keep-incompatible-history": { type: "boolean" },
	prompt: { type: "string" },
	resume: { type: "string" },
	output: { type: "string" },
	permissions: { type: "string" },
	ui: { type: "string" },
	preset: { type: "string" },
} as const;
