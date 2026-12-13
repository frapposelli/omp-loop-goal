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
	message?: { role?: string; content?: unknown; attribution?: string };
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

/** Plain user/assistant text of the branch, oldest first (tool traffic counted, not copied). */
export function readTranscript(branch: readonly BranchEntryLike[] | undefined): Transcript {
	const messages: Array<{ role: string; content: string }> = [];
	let messageCount = 0;
	let toolCount = 0;
	for (const entry of branch ?? []) {
		if (entry?.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		if (role === "toolResult") {
			toolCount++;
			continue;
		}
		if (role !== "user" && role !== "assistant") continue;
		messageCount++;
		const { text, toolCalls } = contentText(entry.message.content);
		if (role === "assistant") toolCount += toolCalls;
		if (text) messages.push({ role, content: text });
	}
	return { messages, messageCount, toolCount };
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

/** Files the transcript says were touched (write/edit `path` args), deduped, newest last. */
export function touchedFiles(branch: readonly BranchEntryLike[] | undefined): string[] {
	const seen = new Set<string>();
	for (const entry of branch ?? []) {
		if (entry?.type !== "message" || !entry.message) continue;
		const content = entry.message.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as { type?: string; input?: unknown };
			if (b.type !== "toolCall" || !b.input || typeof b.input !== "object") continue;
			const input = b.input as { path?: unknown };
			if (typeof input.path === "string" && input.path.trim()) seen.add(input.path.trim());
		}
	}
	return [...seen];
}
