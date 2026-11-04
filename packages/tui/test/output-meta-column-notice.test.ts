import { expect, test } from "bun:test";
import { stripGeneratedOutputNotice } from "../src/tools/output-meta";

test.each([
	"[Some lines truncated to 768 chars]",
	"[Some lines truncated to 768.5 bytes. Use example:raw:1-1 to read line 1 whole]",
	"[Some lines truncated to 1e+21 chars]",
])("removes generated column notices with finite numeric caps: %s", notice => {
	expect(stripGeneratedOutputNotice(`payload\n\n${notice}\n`)).toBe("payload");
});

test.each([
	"[Some lines truncated to fit this page]",
	"[Some lines truncated to 768 characters]",
	"[Some lines truncated to 768 chars trailing prose]",
])("retains ordinary bracketed text resembling a column notice: %s", notice => {
	expect(stripGeneratedOutputNotice(`payload\n\n${notice}\n`)).toBe(`payload\n\n${notice}\n`);
});
