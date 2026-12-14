// Independent task-progress judge (the Claude "task ticker" pattern): reconciles the todo list
// against the transcript, with debounce so repeated ticks never flip-flop.

import type { LoopGoalConfig } from "./config.ts";
import type { JudgeClient } from "./judge.ts";
import { tickerQuestion } from "./prompts.ts";
import { judgeMessage, openTodoItems, type MessageLike, type TodoPhase } from "./state.ts";
import { fitText, redact } from "./textutil.ts";
import type { JudgeAnswer, JudgeState, Questions, TickerItem, TickerRecord } from "./types.ts";

export const TICKER_QUESTION_PREFIX = "done_";

/** An item's text inside its question; a todo line is a sentence, not a document. */
const ITEM_CHARS = 600;

export interface TickerHost {
	persist(record: TickerRecord): void;
	/** Hidden instruction asking the model to commit the ticker's verdicts through `todo`. */
	sendHidden(text: string): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
}

export interface TickerOptions {
	messages: ReadonlyArray<MessageLike>;
	phases: readonly TodoPhase[];
	/** Repo evidence the ticker can point the model at (files touched, command output). */
	facts?: string;
}

export interface TickerVerdict {
	/** Items whose done verdict reached the debounce on this tick (the caller asks the model to commit them, once). */
	confirmedDone: Array<{ key: string; content: string; evidence: string }>;
	/** Items judged done this tick but not yet at the debounce. */
	pending: Array<{ key: string; content: string; evidence: string }>;
	/** Items the model may have regressed; surfaced only in the report. */
	regressed: Array<{ key: string; content: string }>;
	updated: TickerRecord;
}

/**
 * Score every open todo item in one judge request, then debounce each verdict.
 * `previous` carries the last persisted ticks so a resumed session keeps its streaks.
 */
export async function runTicker(
	client: JudgeClient,
	cfg: LoopGoalConfig,
	previous: TickerRecord | undefined,
	opts: TickerOptions,
	now: () => number = Date.now,
): Promise<TickerVerdict> {
	const items = openTodoItems(opts.phases);
	const updated: TickerRecord = { updatedAt: now(), items: {} };
	if (!items.length) return { confirmedDone: [], pending: [], regressed: [], updated };

	const questions: Questions = {};
	for (const item of items) {
		questions[`${TICKER_QUESTION_PREFIX}${hashKey(item.key)}`] = tickerQuestion(fitText(redact(item.content), ITEM_CHARS));
	}
	const state: JudgeState = {
		system: "",
		// Neutral, as for the gate: a judge reads task fields as evidence that the work exists.
		original_task: "user asked for work to be done in this session",
		current_task: "user asked for work to be done in this session",
		recent_messages: buildMessages(opts.messages, cfg.ticker.maxMessages),
		message_count: opts.messages.length,
		tool_count: 0,
		context_is_excerpt: true,
		facts: [opts.facts, `Open items:\n${items.map((i) => `- [${i.status}] ${i.content}`).join("\n")}`].filter(Boolean).join("\n\n"),
	};

	const res = await client.judgeBatch(state, questions, { model: cfg.judge.model, timeoutMs: cfg.judge.timeoutMs, threshold: cfg.judge.boolThreshold });

	const confirmedDone: TickerVerdict["confirmedDone"] = [];
	const pending: TickerVerdict["pending"] = [];
	const regressed: TickerVerdict["regressed"] = [];
	const debounce = Math.max(1, cfg.ticker.debounceTicks);

	for (const item of items) {
		const id = `${TICKER_QUESTION_PREFIX}${hashKey(item.key)}`;
		const answer: JudgeAnswer | undefined = res.answers[id];
		const judged = answer?.type === "noul" ? answer.noul >= cfg.judge.boolThreshold : false;
		const prev: TickerItem | undefined = previous?.items[item.key];
		const next: TickerItem = {
			content: item.content,
			key: item.key,
			doneStreak: judged ? (prev?.doneStreak ?? 0) + 1 : 0,
			notDoneStreak: judged ? 0 : (prev?.notDoneStreak ?? 0) + 1,
			lastJudged: judged,
			evidence: answer?.type === "noul" ? `p=${answer.noul.toFixed(2)}` : "no answer",
		};
		updated.items[item.key] = next;
		if (judged) {
			// A check mark is a promise: only after the debounce does it reach the todo list. Past
			// the debounce the model was already asked; asking again every turn is noise.
			if (next.doneStreak === debounce) confirmedDone.push({ key: item.key, content: item.content, evidence: next.evidence });
			else if (next.doneStreak < debounce) pending.push({ key: item.key, content: item.content, evidence: next.evidence });
		} else if (prev?.lastJudged) {
			regressed.push({ key: item.key, content: item.content });
		}
	}

	return { confirmedDone, pending, regressed, updated };
}

function hashKey(key: string): string {
	// Stable short id: the judge question ids must be valid identifiers and stable across ticks.
	let h = 0;
	for (let i = 0; i < key.length; i++) h = (Math.imul(31, h) + key.charCodeAt(i)) | 0;
	return (h >>> 0).toString(36);
}

function buildMessages(messages: TickerOptions["messages"], maxMessages: number): JudgeState["recent_messages"] {
	const picked: JudgeState["recent_messages"] = [];
	for (let i = messages.length - 1; i >= 0 && picked.length < maxMessages; i--) {
		const rendered = judgeMessage(messages[i]);
		if (rendered) picked.unshift({ role: rendered.role, content: fitText(redact(rendered.content), 4000) });
	}
	return picked;
}

/** The hidden instruction that commits confirmed verdicts through the `todo` tool's own `done` op. */
export function tickerCommitPrompt(confirmed: readonly { content: string }[]): string {
	if (!confirmed.length) return "";
	return `A progress check found that these task-list items are actually finished:
${confirmed.map((c) => `- ${c.content}`).join("\n")}

Mark each one with the \`todo\` tool: one call per item, with \`op: "done"\` and \`task\` set to the item's exact text. Do not mark anything the check did not name.`;
}
