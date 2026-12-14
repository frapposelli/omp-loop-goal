// Goal controller: activation, the `session_stop` judge gate, continuation, pause/resume/clear,
// caps and telemetry. Pure logic over an injected `pi`-shaped host and judge client.

import type { LoopGoalConfig } from "./config.ts";
import type { JudgeClient } from "./judge.ts";
import { JudgeError } from "./judge.ts";
import { GOAL_ARM_INSTRUCTION, GOAL_COMPLETE_INSTRUCTION, Q, buildObjective, fill, goalGateQuestion, goalImpossibleQuestion } from "./prompts.ts";
import { TOOL_ROLE, contentText, judgeMessage, readTranscript, type BranchEntryLike, type MessageLike } from "./state.ts";
import { fitText, newId, normalizeForHash, redact } from "./textutil.ts";
import type { GoalRecord, JudgeState, RecentMessage } from "./types.ts";

/** The host surface the controller needs; `registerLoopGoal` supplies the real one. */
export interface GoalHost {
	sendHidden(text: string): void;
	sendVisible(text: string): void;
	/** Visible message that also starts a turn: arming a gate must get work moving. */
	sendVisibleTurn(text: string): void;
	/** The session branch, for the post-score gate re-check. */
	branch(): readonly BranchEntryLike[] | undefined;
	/** Make the built-in `goal` tool active so the model can arm goal mode. */
	armNativeGoalTool(): Promise<boolean>;
	persist(record: GoalRecord): void;
	log(record: {
		kind: "goal-gate" | "goal-impossible" | "judge-error";
		goalId: string | null;
		judgeModel: string | null;
		verdict: string;
		reason: string;
		latencyMs: number;
		iteration: number;
	}): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
	updateStatus(): void;
}

export interface GoalJudge {
	judgeBool: JudgeClient["judgeBool"];
}

/** Canonical display length: tabs expand, wide characters count double. */
export function displayLength(text: string): number {
	let width = 0;
	for (const ch of text) {
		if (ch === "\t") width += 4;
		else if (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(ch)) width += 2;
		else width += 1;
	}
	return width;
}

export interface ConditionCheck {
	ok: boolean;
	condition?: string;
	error?: string;
}

export function checkCondition(raw: string, cap: number): ConditionCheck {
	const condition = raw.trim();
	if (!condition) return { ok: false, error: "Usage: /loop-goal <condition>. A condition is required." };
	const width = displayLength(condition);
	if (width > cap) return { ok: false, error: `Goal condition is limited to ${cap} characters (got ${width})` };
	return { ok: true, condition };
}

/** Compact, bounded judge state from the live transcript. */
export function buildGoalState(opts: {
	condition: string;
	messages: ReadonlyArray<MessageLike>;
	lastAssistant?: string;
	maxChars: number;
	maxMessages: number;
	facts?: string;
}): JudgeState {
	const texts: RecentMessage[] = [];
	for (const message of opts.messages) {
		const rendered = judgeMessage(message);
		if (rendered) texts.push({ role: rendered.role, content: redact(rendered.content) });
	}
	const tools = texts.reduce((n, m) => (m.role === TOOL_ROLE ? n + 1 : n), 0);
	const last = opts.lastAssistant?.trim();
	if (last && texts[texts.length - 1]?.content !== last) texts.push({ role: "assistant", content: redact(last) });

	const budget = Math.max(2000, opts.maxChars);
	const perMessage = Math.max(400, Math.floor(budget / Math.max(1, Math.min(opts.maxMessages, texts.length || 1))));
	const picked: RecentMessage[] = [];
	let used = 0;
	for (let i = texts.length - 1; i >= 0; i--) {
		const message = texts[i];
		const content = fitText(message.content, perMessage);
		if (!content) continue;
		if (used + content.length > budget && picked.length > 0) break;
		picked.unshift({ role: message.role, content });
		used += content.length;
	}
	return {
		system: "",
		original_task: "user asked for work to be done in this session",
		current_task: "user asked for work to be done in this session",
		recent_messages: picked,
		message_count: texts.length - tools,
		tool_count: tools,
		context_is_excerpt: true,
		facts: [
			opts.facts,
			used < texts.reduce((n, m) => n + m.content.length, 0) ? `Older messages omitted by the ${budget}-char budget.` : "",
		]
			.filter(Boolean)
			.join("\n") || undefined,
	};
}

export interface StopEvent {
	messages?: ReadonlyArray<MessageLike>;
	last_assistant_message?: { content?: unknown; stopReason?: string };
	stop_hook_active?: boolean;
	signal?: AbortSignal;
}

export type StopDecision = { decision: "block"; reason: string } | undefined;

/** The gate: evaluated on every main-session stop while a goal is active. */
export class GoalController {
	private record: GoalRecord | undefined;
	/** Set once the judge has failed enough times that gating is unsafe. */
	private gateDisabled = false;

	constructor(
		private readonly host: GoalHost,
		private readonly client: GoalJudge,
		private cfg: LoopGoalConfig,
		private readonly now: () => number = Date.now,
	) {}

	configure(cfg: LoopGoalConfig): void {
		this.cfg = cfg;
	}


	get goal(): GoalRecord | undefined {
		return this.record;
	}

	/** Rehydrate from persisted session state (a resumed session keeps its gate). */
	restore(record: GoalRecord | undefined): void {
		this.record = record && record.status !== "cleared" ? record : record;
		this.gateDisabled = record?.status === "capped";
	}

	/** Arm (or re-arm) the gate. Returns the record, or an error string the command shows. */
	async activate(raw: string, opts: { maxIterations?: number; budget?: number } = {}): Promise<{ ok: true; goal: GoalRecord; replaced: boolean; nativeGoal: boolean } | { ok: false; error: string }> {
		const check = checkCondition(raw, this.cfg.goal.conditionCharCap);
		if (!check.ok || !check.condition) return { ok: false, error: check.error ?? "invalid condition" };
		const previous = this.record;
		const replaced = Boolean(previous && previous.status !== "cleared" && normalizeForHash(previous.condition) !== normalizeForHash(check.condition));
		const now = this.now();
		const goal: GoalRecord = {
			id: previous && !replaced ? previous.id : newId("goal"),
			condition: check.condition,
			status: "active",
			createdAt: previous && !replaced ? previous.createdAt : now,
			updatedAt: now,
			lastReason: "",
			iterations: previous && !replaced ? previous.iterations : 0,
			maxIterations: Math.max(1, Math.round(opts.maxIterations ?? this.cfg.goal.maxIterations)),
			judgeErrors: 0,
		};
		this.record = goal;
		this.gateDisabled = false;
		this.host.persist(goal);
		this.host.updateStatus();
		// omp's goal tool ships inactive; without activating it, the hidden instruction below is
		// noise the model cannot act on (it reports "there is no goal tool").
		let nativeGoal = false;
		if (this.cfg.goal.useNativeGoal && !(previous && previous.status === "active" && !replaced)) {
			nativeGoal = await this.host.armNativeGoalTool();
			if (nativeGoal) {
				const objective = buildObjective(goal.condition);
				const budgetClause = opts.budget ? ` and \`token_budget: ${Math.round(opts.budget)}\`` : "";
				this.host.sendHidden(fill(GOAL_ARM_INSTRUCTION, { budgetClause, objective }));
			}
		}
		return { ok: true, goal, replaced, nativeGoal };
	}

	pause(): GoalRecord | undefined {
		if (!this.record) return undefined;
		this.record = { ...this.record, status: "paused", updatedAt: this.now() };
		this.host.persist(this.record);
		this.host.updateStatus();
		return this.record;
	}

	resume(): GoalRecord | undefined {
		if (!this.record || this.record.status !== "paused") return undefined;
		this.record = { ...this.record, status: "active", updatedAt: this.now() };
		this.gateDisabled = false;
		this.host.persist(this.record);
		this.host.updateStatus();
		return this.record;
	}

	clear(): GoalRecord | undefined {
		if (!this.record) return undefined;
		this.record = { ...this.record, status: "cleared", updatedAt: this.now() };
		this.host.persist(this.record);
		this.host.updateStatus();
		return this.record;
	}

	/** Re-judge the condition over the latest transcript (used by the strong-result verifier). */
	async recheck(): Promise<boolean | undefined> {
		const goal = this.record;
		if (!goal || goal.status !== "active") return goal?.status === "met" ? true : undefined;
		const branch = this.host.branch();
		if (!branch) return undefined;
		const transcript = readTranscript(branch);
		const state = buildGoalState({
			condition: goal.condition,
			messages: transcript.messages,
			maxChars: this.cfg.judge.maxStateChars,
			maxMessages: 24,
			facts: "Re-check after the iteration's turn ended.",
		});
		let verdict: { value: boolean; probability: number; model?: string; latencyMs: number };
		try {
			verdict = await this.client.judgeBool(state, Q.gate, goalGateQuestion(goal.condition), {
				model: this.cfg.judge.model,
				timeoutMs: this.cfg.judge.timeoutMs,
				threshold: this.cfg.judge.boolThreshold,
			});
		} catch (err) {
			this.host.log({ kind: "judge-error", goalId: goal.id, judgeModel: this.cfg.judge.model.join(","), verdict: "error", reason: String((err as Error)?.message ?? err), latencyMs: 0, iteration: goal.iterations });
			return undefined;
		}
		const reason = verdict.value ? `satisfied (p=${verdict.probability.toFixed(2)})` : `not satisfied (p=${verdict.probability.toFixed(2)})`;
		this.host.log({
			kind: "goal-gate",
			goalId: goal.id,
			judgeModel: verdict.model ?? null,
			verdict: verdict.value ? "met" : "not-met",
			reason,
			latencyMs: verdict.latencyMs,
			iteration: goal.iterations,
		});
		if (verdict.value) {
			this.record = { ...goal, status: "met", judgeErrors: 0, lastReason: reason, updatedAt: this.now() };
			this.host.persist(this.record);
			this.host.updateStatus();
			return true;
		}
		this.record = { ...goal, judgeErrors: 0, lastReason: reason, updatedAt: this.now() };
		this.host.persist(this.record);
		return false;
	}

	/** Internal transition used by the strong-result verifier. */
	markMet(reason: string): void {
		if (!this.record) return;
		// Keep the judge's own evidence when the gate already recorded it; a verifier summary must
		// not overwrite why the gate actually opened.
		const lastReason = this.record.status === "met" && this.record.lastReason ? this.record.lastReason : reason;
		this.record = { ...this.record, status: "met", lastReason, updatedAt: this.now() };
		this.host.persist(this.record);
		this.host.updateStatus();
	}

	/** Stop-gate evaluation. `undefined` allows the stop; a block starts another turn. */
	async onStop(event: StopEvent): Promise<StopDecision> {
		const armed = this.record;
		if (!armed || armed.status !== "active") return undefined;
		let goal = armed;
		if (event.signal?.aborted) return undefined;
		const last = event.last_assistant_message;
		if (last?.stopReason === "error" || last?.stopReason === "aborted") return undefined;

		// The continuation cap is ours, not omp's: stop blocking once we have spent the budget.
		if (goal.iterations >= goal.maxIterations) {
			this.record = { ...goal, status: "capped", lastReason: `Stopped after ${goal.iterations} attempted iteration(s) without the condition holding.`, updatedAt: this.now() };
			this.host.persist(this.record);
			this.host.updateStatus();
			this.host.notify(`loop-goal: attempt cap reached (${goal.iterations}/${goal.maxIterations}); the stop gate is now open.`, "warning");
			return undefined;
		}
		if (this.gateDisabled) return undefined;

		const state = buildGoalState({
			condition: goal.condition,
			messages: event.messages ?? [],
			lastAssistant: contentText(last?.content).text,
			maxChars: this.cfg.judge.maxStateChars,
			maxMessages: 24,
			facts: `Stop-gate iteration ${goal.iterations + 1} of ${goal.maxIterations}.`,
		});
		const opts = { model: this.cfg.judge.model, timeoutMs: this.cfg.judge.timeoutMs, threshold: this.cfg.judge.boolThreshold };

		let verdict: { value: boolean; probability: number; model?: string; latencyMs: number };
		try {
			verdict = await this.client.judgeBool(state, Q.gate, goalGateQuestion(goal.condition), opts, event.signal);
		} catch (err) {
			// The user interrupting the stop is not the judge failing.
			if (event.signal?.aborted) return undefined;
			return this.onJudgeError(goal, err);
		}
		// The judge answered: earlier failures were not consecutive.
		goal = { ...goal, judgeErrors: 0 };

		if (verdict.value) {
			this.record = { ...goal, status: "met", lastReason: `satisfied (p=${verdict.probability.toFixed(2)})`, updatedAt: this.now() };
			this.host.persist(this.record);
			this.host.updateStatus();
			this.host.log({
				kind: "goal-gate",
				goalId: goal.id,
				judgeModel: verdict.model ?? null,
				verdict: "met",
				reason: this.record.lastReason,
				latencyMs: verdict.latencyMs,
				iteration: goal.iterations,
			});
			this.host.sendVisible(`Goal met: ${goal.condition}`);
			if (this.cfg.goal.useNativeGoal) this.host.sendHidden(GOAL_COMPLETE_INSTRUCTION);
			return undefined;
		}

		// Not satisfied. Only consider "impossible" once real work has been attempted.
		let reason = `The condition is not satisfied yet (p=${verdict.probability.toFixed(2)}). Keep working toward it with direct evidence: ${goal.condition}`;
		if (goal.iterations >= 2) {
			try {
				const impossible = await this.client.judgeBool(state, Q.impossible, goalImpossibleQuestion(goal.condition), opts, event.signal);
				if (impossible.value) {
					this.record = { ...goal, status: "impossible", lastReason: `judge: unachievable (p=${impossible.probability.toFixed(2)})`, updatedAt: this.now() };
					this.host.persist(this.record);
					this.host.updateStatus();
					this.host.log({
						kind: "goal-impossible",
						goalId: goal.id,
						judgeModel: impossible.model ?? null,
						verdict: "impossible",
						reason: this.record.lastReason,
						latencyMs: impossible.latencyMs,
						iteration: goal.iterations,
					});
					this.host.sendVisible(`Goal couldn't be achieved: ${goal.condition} — the judge reported it unachievable in this session.`);
					return undefined;
				}
			} catch {
				// The impossible check is advisory; a failure must not block the gate decision.
			}
		}

		this.record = { ...goal, iterations: goal.iterations + 1, lastReason: reason, updatedAt: this.now() };
		this.host.persist(this.record);
		this.host.updateStatus();
		this.host.log({
			kind: "goal-gate",
			goalId: goal.id,
			judgeModel: verdict.model ?? null,
			verdict: "not-met",
			reason,
			latencyMs: verdict.latencyMs,
			iteration: this.record.iterations,
		});
		return { decision: "block", reason };
	}

	/**
	 * A judge that cannot answer must not trap the user: fail open, say so, count the failure, and
	 * disable the gate for the rest of the session after the configured number of consecutive
	 * errors. Only a misconfigured judge (no credential, no such model) disables it at once: a
	 * gateway that died or timed out may answer the next stop.
	 */
	private onJudgeError(goal: GoalRecord, err: unknown): StopDecision {
		const message = err instanceof JudgeError ? `${err.code}: ${err.message}` : String((err as Error)?.message ?? err);
		// A call skipped inside the client's backoff window is the outage already counted.
		const skipped = err instanceof JudgeError && err.retryAt !== undefined;
		const errors = skipped ? goal.judgeErrors : goal.judgeErrors + 1;
		const disable = (err instanceof JudgeError && err.code === "config") || errors >= this.cfg.goal.disableAfterJudgeErrors;
		this.record = { ...goal, judgeErrors: errors, lastReason: `judge error: ${message}`, updatedAt: this.now() };
		this.host.persist(this.record);
		this.host.updateStatus();
		this.host.log({ kind: "judge-error", goalId: goal.id, judgeModel: this.cfg.judge.model.join(","), verdict: "error", reason: message, latencyMs: 0, iteration: goal.iterations });
		if (disable) {
			this.gateDisabled = true;
			this.host.notify(`loop-goal: the judge is unavailable (${message}). The stop gate is disabled for this session; set judge.model in ~/.config/omp-loop-goal/config.json.`, "warning");
			return undefined;
		}
		if (this.cfg.goal.failOpenOnJudgeError) {
			// The session is about to go idle with the goal still armed: never let that pass unseen.
			this.host.notify(`loop-goal: the judge could not answer (${message}). This stop was allowed without a verdict; the goal stays active and is judged at the next stop.`, "warning");
			return undefined;
		}
		return { decision: "block", reason: `The stop gate could not be evaluated (${message}). Verify the condition directly: ${goal.condition}` };
	}

	/** False when the judge is unreachable, for `/loop-goal status` reporting. */
	get judgeUnavailable(): boolean {
		return this.gateDisabled;
	}
}

