// Read session branch entries and project extension state. Pure module.

import type { GoalRecord, LoopGoalRecord, TickerRecord } from "./types.ts";

export const GOAL_ENTRY = "omp-loop-goal.goal";
export const LOOP_GOAL_ENTRY = "omp-loop-goal.loop-goal";
export const TICKER_ENTRY = "omp-loop-goal.ticker";
export const FINAL_REPORT_ENTRY = "omp-loop-goal.final-report";
export const FINAL_REPORT_DELIVERED_ENTRY = "omp-loop-goal.final-report-delivered";

/** Minimal shape of the omp session branch entries we read. */
export interface BranchEntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: MessageLike & { attribution?: string };
}

/** A transcript message as the host stores it, or one `judgeMessage` already rendered. */
export interface MessageLike {
	role?: string;
	content?: unknown;
	/** On `toolResult` messages: the tool that produced the output. */
	toolName?: unknown;
	isError?: unknown;
	/** On assistant messages: what the request cost. */
	usage?: unknown;
}

/**
 * Role of host-recorded tool output in judge state. Its own role, never folded into assistant
 * text: the judge must be able to tell what a tool printed from what the model says it printed.
 */
export const TOOL_ROLE = "tool";

const TOOL_ARGS_CHARS = 400;

/**
 * One message as the judge reads it: user text, assistant text with the calls it made, or a
 * tool's output. `undefined` for anything else and for messages with nothing to show.
 */
export function judgeMessage(message: MessageLike | undefined): { role: string; content: string } | undefined {
	const role = message?.role;
	const content = message?.content;
	if (role === TOOL_ROLE) return typeof content === "string" && content ? { role, content } : undefined;
	if (role === "toolResult") {
		const name = typeof message?.toolName === "string" && message.toolName ? message.toolName : "unknown";
		return { role: TOOL_ROLE, content: `[tool result: ${name}${message?.isError === true ? ", failed" : ""}]\n${contentText(content).text || "(no text output)"}` };
	}
	if (role !== "user" && role !== "assistant") return undefined;
	if (!Array.isArray(content)) {
		const text = typeof content === "string" ? content.trim() : "";
		return text ? { role, content: text } : undefined;
	}
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as { type?: string; text?: unknown; name?: unknown; arguments?: unknown };
		if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		else if (b.type === "toolCall" && role === "assistant") {
			const args = JSON.stringify(b.arguments ?? {}) ?? "{}";
			parts.push(`[tool call: ${typeof b.name === "string" && b.name ? b.name : "unknown"}] ${args.length > TOOL_ARGS_CHARS ? `${args.slice(0, TOOL_ARGS_CHARS)}…` : args}`);
		}
	}
	const text = parts.join("\n").trim();
	return text ? { role, content: text } : undefined;
}

/** Text of a message `content` (string or block array); tool calls counted separately. */
export function contentText(content: unknown): { text: string; toolCalls: number } {
	if (typeof content === "string") return { text: content, toolCalls: 0 };
	if (!Array.isArray(content)) return { text: "", toolCalls: 0 };
	const parts: string[] = [];
	let toolCalls = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as { type?: string; text?: unknown };
		if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		else if (b.type === "toolCall") toolCalls++;
	}
	return { text: parts.join("\n").trim(), toolCalls };
}

/** Newest projection of one custom-entry type; later entries win. */
export function latestEntry<T>(branch: readonly BranchEntryLike[] | undefined, customType: string): T | undefined {
	let found: T | undefined;
	for (const entry of branch ?? []) {
		if (entry?.type === "custom" && entry.customType === customType && entry.data !== undefined) found = entry.data as T;
	}
	return found;
}

export function projectGoal(branch: readonly BranchEntryLike[] | undefined): GoalRecord | undefined {
	return latestEntry<GoalRecord>(branch, GOAL_ENTRY);
}

export function projectLoopGoal(branch: readonly BranchEntryLike[] | undefined): LoopGoalRecord | undefined {
	return latestEntry<LoopGoalRecord>(branch, LOOP_GOAL_ENTRY);
}

export function projectTicker(branch: readonly BranchEntryLike[] | undefined): TickerRecord | undefined {
	return latestEntry<TickerRecord>(branch, TICKER_ENTRY);
}

/**
 * The newest journalled final report that was never shown. A report is marked delivered once it
 * reaches the transcript; replaying the newest entry on every session start re-announced old
 * successes, so the marker decides, not recency.
 */
export function undeliveredFinalReport(branch: readonly BranchEntryLike[] | undefined): { id: string; text: string } | undefined {
	let last: { id: string; text: string } | undefined;
	const delivered = new Set<string>();
	for (const entry of branch ?? []) {
		if (entry?.type !== "custom") continue;
		if (entry.customType === FINAL_REPORT_ENTRY) {
			const data = entry.data as { id?: unknown; text?: unknown } | undefined;
			if (typeof data?.text === "string") last = { id: typeof data.id === "string" ? data.id : "", text: data.text };
		} else if (entry.customType === FINAL_REPORT_DELIVERED_ENTRY) {
			const data = entry.data as { ref?: unknown } | undefined;
			if (typeof data?.ref === "string") delivered.add(data.ref);
		}
	}
	return last && !delivered.has(last.id) ? last : undefined;
}

export interface Transcript {
	messages: Array<{ role: string; content: string }>;
	messageCount: number;
	toolCount: number;
}

/** The branch as the judge reads it, oldest first: user and assistant text, tool calls, tool output. */
export function readTranscript(branch: readonly BranchEntryLike[] | undefined): Transcript {
	const messages: Array<{ role: string; content: string }> = [];
	let messageCount = 0;
	let toolCount = 0;
	for (const entry of branch ?? []) {
		if (entry?.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		if (role === "toolResult") toolCount++;
		else if (role === "user" || role === "assistant") {
			messageCount++;
			if (role === "assistant") toolCount += contentText(entry.message.content).toolCalls;
		} else continue;
		const rendered = judgeMessage(entry.message);
		if (rendered) messages.push(rendered);
	}
	return { messages, messageCount, toolCount };
}

/**
 * Tokens the branch's assistant turns consumed at full price: input, output and cache writes.
 * Cache reads are left out: every request re-reads the whole context, so counting them would
 * charge a budget for the conversation's length rather than for the work done.
 */
export function tokensSpent(branch: readonly BranchEntryLike[] | undefined): number {
	let total = 0;
	for (const entry of branch ?? []) {
		if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
		const usage = entry.message.usage;
		if (!usage || typeof usage !== "object") continue;
		const { input, output, cacheWrite } = usage as { input?: unknown; output?: unknown; cacheWrite?: unknown };
		for (const part of [input, output, cacheWrite]) if (typeof part === "number" && Number.isFinite(part)) total += part;
	}
	return total;
}

export interface TodoPhase {
	name: string;
	tasks: Array<{ content: string; status: string }>;
}

const TODO_STATUSES: Record<string, true> = { pending: true, in_progress: true, completed: true, abandoned: true };

function isTodoPhase(v: unknown): v is TodoPhase {
	if (!v || typeof v !== "object") return false;
	const p = v as { name?: unknown; tasks?: unknown };
	if (typeof p.name !== "string" || !Array.isArray(p.tasks)) return false;
	return p.tasks.every((t) => {
		if (!t || typeof t !== "object") return false;
		const task = t as { content?: unknown; status?: unknown };
		return typeof task.content === "string" && typeof task.status === "string" && TODO_STATUSES[task.status] === true;
	});
}

/**
 * The current todo list from the `todo` tool results in the branch (the last successful
 * non-`view` call wins). Mirrors omp's own `committedTodoPhases`.
 */
export function projectTodos(branch: readonly BranchEntryLike[] | undefined): TodoPhase[] {
	let phases: TodoPhase[] = [];
	for (const entry of branch ?? []) {
		if (entry?.type !== "message" || !entry.message) continue;
		const message = entry.message as { role?: string; details?: unknown; isError?: boolean };
		if (message.role !== "toolResult" || message.isError) continue;
		const details = message.details;
		if (!details || typeof details !== "object") continue;
		const d = details as { op?: unknown; phases?: unknown };
		if (d.op === "view" || !Array.isArray(d.phases)) continue;
		if (!d.phases.every(isTodoPhase)) continue;
		phases = d.phases.map((p) => ({ name: p.name, tasks: p.tasks.map((t) => ({ content: t.content, status: t.status })) }));
	}
	return phases;
}

export function openTodoItems(phases: readonly TodoPhase[]): Array<{ key: string; content: string; status: string }> {
	const out: Array<{ key: string; content: string; status: string }> = [];
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status === "completed" || task.status === "abandoned") continue;
			out.push({ key: `${phase.name}::${task.content}`, content: task.content, status: task.status });
		}
	}
	return out;
}

/**
 * File headers of the `edit` tool's patch payloads, one per edit mode that carries its targets in
 * `input`: `@@:open path`, `[path#TAG]`, and `*** Update|Add|Delete File: path`.
 */
const EDIT_TARGET = /^(?:@@:open[ \t]+(.+)|\[([^\]#]+)#[^\]]*\]|\*\*\* (?:Update|Add|Delete) File:[ \t]*(.+))$/gm;

/**
 * Files the `write` and `edit` calls in the transcript name, deduped, most recently touched last.
 * Files changed any other way (shell commands, other tools) are not seen.
 */
export function touchedFiles(branch: readonly BranchEntryLike[] | undefined): string[] {
	const seen = new Set<string>();
	const touch = (raw: string) => {
		const file = raw.trim();
		if (!file) return;
		seen.delete(file);
		seen.add(file);
	};
	for (const entry of branch ?? []) {
		if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
		const content = entry.message.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as { type?: string; name?: unknown; arguments?: unknown };
			if (b.type !== "toolCall" || (b.name !== "write" && b.name !== "edit") || !b.arguments || typeof b.arguments !== "object") continue;
			const args = b.arguments as { path?: unknown; input?: unknown };
			if (typeof args.path === "string") touch(args.path);
			else if (b.name === "edit" && typeof args.input === "string") {
				for (const match of args.input.matchAll(EDIT_TARGET)) touch(match[1] ?? match[2] ?? match[3]);
			}
		}
	}
	return [...seen];
}
