import type { Type } from "@oh-my-pi/omptype";
import { fromJsonSchema } from "@oh-my-pi/omptype/from-json-schema";
import { sanitizeText, tryParseJson } from "@oh-my-pi/pi-utils";
import {
	buildOutputValidator,
	formatAllValidationIssues,
} from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";
import type { AssignmentContract, Member, MemberPreview, MemberReport, WorkReport } from "./types";

const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength, pattern: "\\S" });
const contractSchema = {
	type: "object",
	properties: {
		scope: { type: "array", items: text(500), minItems: 1, maxItems: 16 },
		deliverable: text(2000),
		stopWhen: text(2000),
	},
	required: ["scope", "deliverable", "stopWhen"],
	additionalProperties: false,
};
// One JSON declaration for both native tool registration and host-side validation.
export const assignmentContractSchema = fromJsonSchema(contractSchema) as Type<AssignmentContract>;
export const workReportSchema = {
	type: "object",
	properties: {
		outcome: { type: "string", enum: ["complete", "partial", "blocked"] },
		summary: text(2000),
		evidence: {
			type: "array",
			maxItems: 8,
			items: {
				type: "object",
				properties: { reference: text(300), finding: text(500) },
				required: ["reference", "finding"],
				additionalProperties: false,
			},
		},
		checks: {
			type: "array",
			maxItems: 8,
			items: {
				type: "object",
				properties: {
					description: text(300),
					result: { type: "string", enum: ["passed", "failed", "not_run"] },
					reference: text(300),
				},
				required: ["description", "result"],
				additionalProperties: false,
			},
		},
		remaining: { type: "array", items: text(500), maxItems: 8 },
	},
	required: ["outcome", "summary", "evidence", "checks", "remaining"],
	additionalProperties: false,
};

/** OMP's canonical JSON Schema validator, shared with native yield/executor. */
function validationError(schema: unknown, value: unknown): string | undefined {
	const { validator, error } = buildOutputValidator(schema);
	if (error || !validator) return error ?? "输出格式校验器不可用";
	const result = validator.validate(value);
	return result.success ? undefined : formatAllValidationIssues(result.issues).slice(0, 1000);
}

export function assignmentContract(value: unknown): AssignmentContract | undefined {
	if (value === undefined) return undefined;
	const error = validationError(contractSchema, value);
	if (error) throw new Error(`任务约定 contract 无效：${error}`);
	// Never retain the caller's mutable array/object across the queue boundary.
	return structuredClone(value) as AssignmentContract;
}

export function memberReport(output: string, turn: number, truncated = false): MemberReport {
	if (truncated) return { turn, status: "invalid", error: "原生执行器已截断输出；未能校验完整报告" };
	if (output.length > 32000) return { turn, status: "invalid", error: "报告超过 32000 字符；原文仅保留前 32000 字符" };
	const data = tryParseJson(output);
	const error = validationError(workReportSchema, data);
	return error ? { turn, status: "invalid", error } : { turn, status: "valid", data: data as WorkReport };
}

/** A newly queued delivery must not expose the previous turn's answer as current. */
export function pendingDelivery(member: Member): Member {
	return { ...member, output: "", outputChars: 0, outputTruncated: false, report: undefined, partial: true };
}

export function incompleteReport(report: MemberReport | undefined): boolean {
	if (!report) return false;
	const data = report.data;
	return (
		report.status !== "valid" ||
		!data ||
		data.outcome !== "complete" ||
		data.remaining.length > 0 ||
		data.checks.some(check => check.result !== "passed")
	);
}

/** Compact by default. A targeted wait can include a validated report instead of duplicating its raw JSON. */
export function memberPreview(member: Member, includeEvidence = false): MemberPreview {
	const { report, ...rest } = member;
	if (includeEvidence && report?.status === "valid" && report.data)
		return { ...rest, output: "", outputOmitted: true, report: { ...report, dataOmitted: false } };
	return {
		...rest,
		output: member.output.slice(0, 4000),
		outputChars: member.outputChars,
		outputTruncated: member.output.length > 4000 ? true : member.outputTruncated,
		report: report
			? {
					turn: report.turn,
					status: report.status,
					error: report.error,
					summary: report.data?.summary,
					outcome: report.data?.outcome,
					dataOmitted: report.data !== undefined,
				}
			: undefined,
	};
}

export function budgetEvidence(members: Member[]): string {
	const findings = members.flatMap(member => {
		const report = member.report?.data;
		const text = report
			? [report.summary, ...report.evidence.slice(0, 2).map(item => `${item.reference} — ${item.finding}`)].join(
					"\n",
				)
			: member.status === "completed"
				? member.output || member.checkpoint
				: member.checkpoint || member.output;
		const safe = sanitizeText(text ?? "").trim();
		if (!safe) return [];
		const preview = safe.slice(0, 900).toWellFormed();
		const truncated = safe.length > 900 || (report?.evidence.length ?? 0) > 2;
		const name = sanitizeText(member.name).replaceAll("\n", " ");
		const partial = member.partial ? "，部分结果" : "";
		return [`${name}（${member.status}${partial}，成员自报）\n${preview}${truncated ? "…" : ""}`];
	});
	return findings.length ? `\n已保存的成员结果或阶段发现（最多 4 份）\n${findings.slice(0, 4).join("\n\n")}` : "";
}
