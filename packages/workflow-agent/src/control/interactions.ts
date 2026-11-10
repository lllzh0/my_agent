import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";

/** UI-agnostic notice levels shared by the terminal and the local GUI. */
export type ProductNoticeLevel = "info" | "warning" | "error";

export interface ProductNotice {
	message: string;
	level: ProductNoticeLevel;
}

/** A product question that needs a human answer before work can continue. */
export interface UserQuestion {
	question: string;
	options?: string[];
}

/**
 * Distinguishes a real answer from a cancelled or unavailable interaction.
 * Callers must never turn either cancellation reason into an approval.
 */
export type QuestionResult =
	| { status: "answered"; value: string }
	| { status: "cancelled"; reason: "cancelled" | "unavailable" };

/**
 * Interaction seam for surfaces that are not the terminal (the local GUI).
 * The terminal continues to render through its own extension UI context; both
 * surfaces satisfy this interface so tool and guard logic stays shared.
 */
export interface ProductUI {
	askQuestion(input: UserQuestion, signal: AbortSignal): Promise<QuestionResult>;
	notify(input: ProductNotice): void;
}

/** Extra selector label that lets the user type an answer instead of choosing. */
const FREE_TEXT_CHOICE = "输入自己的回答";

function cancelled(reason: "cancelled" | "unavailable"): QuestionResult {
	return { status: "cancelled", reason };
}

async function settle<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T | undefined> {
	if (signal.aborted) return undefined;
	try {
		return await run();
	} catch (error) {
		if (signal.aborted) return undefined;
		throw error;
	}
}

/**
 * Adapts the terminal extension UI to the same interface the GUI implements.
 * Every dialog is passed the caller's cancellation signal, and a dismissed
 * dialog becomes a cancellation result rather than an empty answer.
 */
export function productUIFromExtensionContext(ctx: ExtensionContext): ProductUI {
	return {
		async askQuestion(question, signal) {
			if (!ctx.hasUI) return cancelled("unavailable");
			if (signal.aborted) return cancelled("cancelled");
			const choices = question.options?.slice(0, 4);
			const answer = await settle(signal, () =>
				choices?.length
					? ctx.ui.select(question.question, [...choices, FREE_TEXT_CHOICE], { signal })
					: ctx.ui.input(question.question, undefined, { signal }),
			);
			if (answer === undefined) return cancelled("cancelled");
			if (choices?.length && answer === FREE_TEXT_CHOICE) {
				const value = await settle(signal, () => ctx.ui.input(question.question, undefined, { signal }));
				return value === undefined ? cancelled("cancelled") : { status: "answered", value };
			}
			return { status: "answered", value: answer };
		},
		notify(notice) {
			ctx.ui.notify(notice.message, notice.level);
		},
	};
}
