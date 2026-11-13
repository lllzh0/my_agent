import { quote } from "shell-quote";

/** Quote literal argv for the selected product shell; also safe before SDK directory initialization. */
export function quoteCommand(argv: string[], platform = process.platform): string {
	// PowerShell treats typographic apostrophes as quote delimiters too.
	return platform === "win32"
		? `& ${argv.map(value => `'${value.replace(/['\u2018\u2019\u201A\u201B]/gu, "$&$&")}'`).join(" ")}`
		: quote(argv);
}
