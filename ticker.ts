// Independent task-progress judge (the Claude "task ticker" pattern): reconciles the todo list
// against the transcript, with debounce so repeated ticks never flip-flop.

import type { LoopGoalConfig } from "./config.ts";
import type { JudgeClient } from "./judge.ts";
import { TICKER_QUESTION, fill } from "./prompts.ts";
import { contentText, openTodoItems, type TodoPhase } from "./state.ts";
import { fitText, redact } from "./textutil.ts";
import type { JudgeAnswer, JudgeState, Questions, TickerItem, TickerRecord } from "./types.ts";

export const TICKER_QUESTION_PREFIX = "done_";

export interface TickerHost {
	persist(record: TickerRecord): void;
	/** Hidden instruction asking the model to commit the ticker's verdicts through `todo`. */
	sendHidden(text: string): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
}

export interface TickerOptions {
	messages: ReadonlyArray<{ role?: string; content?: unknown }>;
	phases: readonly TodoPhase[];
	/** Repo evidence the ticker can point the model at (files touched, command output). */
	facts?: string;
}

export interface TickerVerdict {
	/** Items the debounce now considers done (the caller asks the model to commit them). */
	confirmedDone: Array<{ key: string; content: string; evidence: string }>;
	/** Items judged done this tick but not yet past the debounce. */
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
		questions[`${TICKER_QUESTION_PREFIX}${hashKey(item.key)}`] = TICKER_QUESTION;
	}
	const state: JudgeState = {
		system: "",
		original_task: fitText(redact(items.map((i) => `- ${i.content}`).join("\n")), Math.floor(cfg.judge.maxStateChars * 0.2)),
		current_task: "Check off the task list items that the agent actually completed.",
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
			// A check mark is a promise: only after the debounce does it reach the todo list.
			if (next.doneStreak >= debounce) confirmedDone.push({ key: item.key, content: item.content, evidence: next.evidence });
			else pending.push({ key: item.key, content: item.content, evidence: next.evidence });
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
		const message = messages[i];
		if (message?.role !== "user" && message?.role !== "assistant") continue;
		const text = contentText(message.content).text;
		if (!text) continue;
		picked.unshift({ role: message.role, content: fitText(redact(text), 4000) });
	}
	return picked;
}

/** The hidden instruction that commits confirmed verdicts through the supported `todo` path. */
export function tickerCommitPrompt(phases: readonly TodoPhase[], confirmed: readonly { content: string }[]): string {
	if (!confirmed.length) return "";
	const done = new Set(confirmed.map((c) => c.content));
	const list = phases
		.map((phase) => `- ${phase.name}: ${phase.tasks.map((t) => `${done.has(t.content) ? "[completed] " : `[${t.status}] `}${t.content}`).join("; ")}`)
		.join("\n");
	return fill(
		`A progress check found that these task-list items are actually finished: {{items}}

Update the list with the \`todo\` tool so its statuses match this (keep every other item exactly as it is):
{{list}}

Call \`todo\` with \`op: "write"\` and the full phases array; do not mark anything completed that the check did not name.`,
		{ items: confirmed.map((c) => `- ${c.content}`).join("\n"), list },
	);
}
