// The combined `/loop-goal` run: gate + loop + strong-result verification, escalation and the
// stop conditions checked after each tick. Pure orchestration over injected parts.

import type { LoopGoalConfig } from "./config.ts";
import type { GateVerdict, GoalController } from "./goal.ts";
import { JudgeError, levelFromScore, type JudgeClient } from "./judge.ts";
import type { LoopScheduler } from "./loop.ts";
import { LOOP_GOAL_SENTINEL, Q, goalGateQuestion, strongResultQuestion } from "./prompts.ts";
import { TOOL_ROLE, judgeMessage, type MessageLike } from "./state.ts";
import { excerpt, redact } from "./textutil.ts";
import type { JudgeState, LoopGoalRecord } from "./types.ts";

export interface LoopGoalHost {
	sendVisible(text: string): void;
	/**
	 * Deliver a final report, once. The host journals it and shows it now, or, when the run ends
	 * inside `session_stop` (where a visible message is dropped), after that stop settles.
	 */
	report(text: string): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
	updateStatus(): void;
	persist(record: LoopGoalRecord): void;
	/** Arm the next wakeup at the extension's default delay. */
	scheduleTick(delaySeconds: number, reason: string, prompt: string): boolean;
	stopLoops(reason: string): void;
	/** Send the tick text now (first iteration), starting a turn. */
	fireTick(prompt: string): void;
	/** Change the working model for later ticks (escalation). */
	escalate(tier: string): Promise<boolean>;
	/** Put back the model the session was on before the run escalated. A no-op when it never did. */
	restoreModel(): void;
	/** False where a scheduled wakeup cannot start a turn: print mode exits when its one turn ends, and an ACP client runs the agent only inside its own prompts. */
	canWake(): boolean;
	/** Tokens the session has spent so far (input, output and cache writes). */
	tokensSpent(): number;
	/** Judge state for the current turn; `activity` counts the transcript's tool traffic. */
	stateFor(record: LoopGoalRecord): { messages: ReadonlyArray<MessageLike>; facts: string; activity: number };
}

/** What a turn's verification gave the stop gate: the verdict to act on, or the reason there is none. */
export type TickOutcome = { verdict: GateVerdict } | { error: unknown };

/** What one verification of a turn found. */
interface Verification {
	/** The verifier's level on the 0–4 ladder. */
	score: number;
	activity: number;
	/** The verdict in words: what it was and what it rests on. */
	reason: string;
	verdict: GateVerdict;
}

export class LoopGoalRun {
	private record: LoopGoalRecord | undefined;
	/**
	 * The model ended the loop before its turn finished and the result did not verify yet: the
	 * turn's end gets one more scoring pass. A run stopped any other way is never judged again.
	 */
	private verifyStopped = false;

	constructor(
		private readonly host: LoopGoalHost,
		private readonly client: JudgeClient,
		private readonly gate: GoalController,
		private readonly loops: LoopScheduler,
		private cfg: LoopGoalConfig,
		private readonly now: () => number = Date.now,
	) {
		this.loops.onLoopGoalTick(() => this.nextTickText());
	}

	get current(): LoopGoalRecord | undefined {
		return this.record;
	}

	/** Rehydrate a run from the session journal. Call `reconcile` once the loops are restored too. */
	restore(record: LoopGoalRecord | undefined): void {
		this.record = record;
		this.verifyStopped = false;
	}

	/**
	 * A `running` record whose loop no longer exists was abandoned mid-iteration (process exit, a
	 * stop that raced the journal); keeping it "running" makes the status chip and
	 * `/loop-goal report` describe work that is not happening. Only meaningful after the
	 * scheduler restored its loops: before that, every resumed run looks abandoned.
	 */
	reconcile(): void {
		const record = this.record;
		if (!record || record.phase !== "running" || this.loops.dynamicLoop()) return;
		this.record = { ...record, phase: "stopped", stopReason: "the session ended before the iteration finished", updatedAt: this.now() };
		this.host.persist(this.record);
	}

	/** Start a run; the first tick fires immediately. */
	async start(input: { condition: string; autonomous: boolean; maxIterations: number; budget?: number }): Promise<{ ok: true } | { ok: false; error: string }> {
		const activation = await this.gate.activate(input.condition, { maxIterations: input.maxIterations, native: false });
		if (!activation.ok) return activation;
		const now = this.now();
		const record: LoopGoalRecord = {
			id: activation.goal.id,
			condition: activation.goal.condition,
			createdAt: now,
			updatedAt: now,
			phase: "running",
			iteration: 0,
			maxIterations: Math.max(1, input.maxIterations),
			successScore: this.cfg.loopGoal.successScore,
			lastScore: null,
			lastReason: "",
			stalledTicks: 0,
			escalations: 0,
			autonomous: input.autonomous,
			tokenBudget: input.budget ?? null,
			...(input.budget ? { tokenBase: this.host.tokensSpent() } : {}),
			stopReason: "",
		};
		this.record = record;
		this.verifyStopped = false;
		this.host.persist(record);

		// Start the loop that drives the iterations. Dynamic, so the model paces itself. Its first
		// run fires now and, like every later wakeup, takes its text from `nextTickText`.
		const started = this.loops.start({ interval: "", cron: "", cadence: "self-paced", prompt: LOOP_GOAL_SENTINEL, rounded: false, roundNote: "" }, { autonomous: input.autonomous });
		if (!started.ok) {
			// A loop could not start (max jobs / another dynamic loop): run gate-only.
			this.host.notify(`loop-goal: ${started.error} The stop gate is still active.`, "warning");
		}
		return { ok: true };
	}

	/** Begin the next iteration and return its prompt; `undefined` when no run is in progress. */
	private nextTickText(): string | undefined {
		const record = this.record;
		if (!record || record.phase !== "running") return undefined;
		record.iteration += 1;
		record.updatedAt = this.now();
		this.host.persist(record);
		return this.loops.resolvePrompt(
			{ prompt: LOOP_GOAL_SENTINEL, ticks: record.iteration, autonomous: record.autonomous, kind: "dynamic", cadence: "self-paced" },
			{
				condition: record.condition,
				iteration: record.iteration,
				maxIterations: record.maxIterations,
				lastScore: record.lastScore,
				lastReason: record.lastReason,
			},
		);
	}

	/** Judge state for a scoring pass. The condition goes in the question, not the task fields: a judge reads those as evidence. */
	private judgeState(record: LoopGoalRecord, note: string): { state: JudgeState; activity: number } {
		const { messages, facts, activity } = this.host.stateFor(record);
		const recent = buildMessages(messages, this.cfg.ticker.maxMessages);
		const tools = recent.filter((m) => m.role === TOOL_ROLE).length;
		return {
			activity,
			state: {
				system: "",
				original_task: "user asked for work to be done in this session",
				current_task: "user asked for work to be done in this session",
				recent_messages: recent,
				message_count: recent.length - tools,
				tool_count: tools,
				context_is_excerpt: true,
				facts: `${facts}\n${note}`,
			},
		};
	}

	/**
	 * The run's one verification: the score and the gate question in a single judge request, over
	 * a single state. Asked separately they could disagree about the same turn ("Goal met" while
	 * the run kept going); together they yield one verdict, met only when both hold.
	 */
	private async verify(record: LoopGoalRecord, note: string, signal?: AbortSignal): Promise<Verification> {
		const { state, activity } = this.judgeState(record, note);
		const scoring = strongResultQuestion(record.condition);
		const res = await this.client.judgeBatch(
			state,
			{ [Q.score]: scoring, [Q.gate]: goalGateQuestion(record.condition) },
			{ model: this.cfg.judge.model, timeoutMs: this.cfg.judge.timeoutMs },
			signal,
		);
		const scored = res.answers[Q.score];
		const gate = res.answers[Q.gate];
		if (scored?.type !== "score" || gate?.type !== "noul") throw new JudgeError("invalid", "judge did not answer both the score and the gate question");
		const score = levelFromScore(scored.score, scored.probabilities, scoring.criteria.length - 1);
		const satisfied = gate.noul >= this.cfg.judge.boolThreshold;
		const met = satisfied && score >= record.successScore;
		// Say what the verdict rests on: the next tick's feedback block and the gate's block reason read this text.
		const basis = `verifier scored ${score}/4 (needs ${record.successScore}), stop gate ${satisfied ? "satisfied" : "not satisfied"} (p=${gate.noul.toFixed(2)})`;
		const reason = `${met ? "verified complete" : "not verified yet"}: ${basis}`;
		return {
			score,
			activity,
			reason,
			verdict: { value: met, probability: gate.noul, model: res.model, latencyMs: res.latencyMs, ...(met ? {} : { detail: `Not verified yet: ${basis}` }) },
		};
	}

	/**
	 * Verify the turn's result and decide what happens next. Called from `session_stop`, because
	 * omp emits `agent_end` only after the stop hook resolves: scheduling here would arm a wakeup
	 * for a run whose outcome is still unknown. Returns what the stop gate must act on, or
	 * `undefined` when there was nothing to verify (no run in progress, or the stop was interrupted).
	 */
	async afterTick(signal?: AbortSignal): Promise<TickOutcome | undefined> {
		const record = this.record;
		const verifyStopped = this.verifyStopped;
		this.verifyStopped = false;
		if (!record) return undefined;
		// A stopped run is scored once more only when the model ended it mid-turn; one the user
		// stopped, or that was abandoned, must not keep costing a judge call per turn.
		const running = record.phase === "running";
		if (!running && !(record.phase === "stopped" && verifyStopped)) return undefined;

		let checked: Verification;
		try {
			checked = await this.verify(record, `Iteration ${record.iteration} of ${record.maxIterations}. Success threshold: score ${record.successScore}/4.`, signal);
		} catch (err) {
			// The user interrupting the stop is not the verifier failing.
			if (signal?.aborted) return undefined;
			// A broken judge must not wedge the run: keep the previous score and stop on repeats.
			const message = err instanceof JudgeError ? `${err.code}: ${err.message}` : String((err as Error)?.message ?? err);
			record.lastReason = `verifier unavailable (${message})`;
			record.updatedAt = this.now();
			this.host.persist(record);
			if (!running) return { error: err };
			const gate = this.gate.goal;
			if (gate && gate.judgeErrors >= this.cfg.goal.disableAfterJudgeErrors) {
				this.finish("stopped", `the judge is unavailable (${message})`);
				return { error: err };
			}
			this.scheduleNext(`verifier unavailable: ${message}`);
			return { error: err };
		}
		const { score, activity, reason, verdict } = checked;

		// A 0–4 score sits still through most of a long task, so a flat score is not a stall on its
		// own: the turn must also have run no tool. Work without convergence ends at the iteration cap.
		const progressed = record.lastScore === null || score > record.lastScore || activity !== record.lastActivity;
		// The model's own wakeup, still ahead, is the run's next step: a turn that ends in one is
		// waiting, which is neither progress nor a stall.
		const wakeup = this.loops.modelWakeup();

		record.lastScore = score;
		record.lastReason = reason;
		record.lastActivity = activity;
		if (running && !wakeup) record.stalledTicks = progressed ? 0 : record.stalledTicks + 1;
		record.updatedAt = this.now();
		this.host.persist(record);

		if (verdict.value) {
			this.finish("succeeded", reason);
			return { verdict };
		}
		if (!running) return { verdict };
		if (record.iteration >= record.maxIterations) {
			this.finish("exhausted", `iteration cap reached (${record.maxIterations})`);
			return { verdict };
		}
		if (record.stalledTicks >= this.cfg.loopGoal.escalateAfterStalledTicks) {
			const escalated = await this.escalate();
			if (!escalated) {
				this.finish("stalled", `no progress for ${record.stalledTicks} consecutive tick(s)`);
				return { verdict };
			}
			record.stalledTicks = 0;
			this.host.persist(record);
		}
		if (record.tokenBudget) {
			const spent = Math.max(0, this.host.tokensSpent() - (record.tokenBase ?? 0));
			if (spent >= record.tokenBudget) {
				this.finish("exhausted", `token budget reached (${spent} of ${record.tokenBudget} tokens)`);
				return { verdict };
			}
		}
		// Leave the model's wakeup armed and tell the gate this turn ended in a wait. Otherwise arm
		// the default one.
		if (wakeup && this.host.canWake()) return { verdict: { ...verdict, wait: { until: wakeup.at, reason: wakeup.reason } } };
		// A wait nothing will end is not a wait: the gate has to refuse it, and say why.
		if (wakeup) return { verdict: { ...verdict, detail: `${verdict.detail}. This session cannot wake itself, so the wakeup you scheduled will not start a turn: do not wait` } };
		this.scheduleNext(reason);
		return { verdict };
	}

	/**
	 * The model stopped the loop itself (`loop_schedule({stop:true})`). Score the turn anyway:
	 * a verified result is a success, an unverified one is a plain stop — either way the run is
	 * finalized instead of being left "running" with no outcome.
	 */
	async modelStopped(): Promise<void> {
		const record = this.record;
		if (!record || record.phase !== "running") return;
		let score = record.lastScore ?? null;
		let verified: string | undefined;
		try {
			const checked = await this.verify(record, `The model ended the loop itself at iteration ${record.iteration}.`);
			score = checked.score;
			if (checked.verdict.value) verified = checked.reason;
		} catch {
			// No verifier: still finalize, but never claim success without a verdict.
		}
		record.lastScore = score;
		const succeeded = verified !== undefined;
		// The reason must describe the run's outcome, not just who ended it: a verified result is a
		// success, and reporting it as "the model stopped" would understate it.
		const reason =
			verified ??
			(score === null
				? "the model ended the loop and no verifier score was available"
				: `the model ended the loop with verifier score ${score}/4 (needs ${record.successScore})`);
		record.lastReason = reason;
		this.finish(succeeded ? "succeeded" : "stopped", reason);
		// The turn is still running: whatever it shows after this call is scored once at its end.
		this.verifyStopped = !succeeded;
	}

	/** Arm the next dynamic wakeup at the default delay. */
	private scheduleNext(reason: string): void {
		const ok = this.host.scheduleTick(this.cfg.loop.defaultDelaySeconds, reason || "next iteration", LOOP_GOAL_SENTINEL);
		if (!ok) {
			// No scheduler to re-arm: fall back to an immediate next turn.
			this.host.notify("loop-goal: the loop scheduler is unavailable; running the next iteration now.", "warning");
			const text = this.nextTickText();
			if (text !== undefined) this.host.fireTick(text);
		}
	}

	/** Move to the next configured tier; false when the list is exhausted or empty. */
	private async escalate(): Promise<boolean> {
		const record = this.record;
		if (!record) return false;
		const tiers = this.cfg.loopGoal.tiers;
		if (!tiers.length) return false;
		const next = tiers[Math.min(record.escalations, tiers.length - 1)];
		if (record.escalations >= tiers.length) return false;
		const ok = await this.host.escalate(next);
		if (!ok) return false;
		record.escalations += 1;
		record.updatedAt = this.now();
		this.host.persist(record);
		this.host.sendVisible(`Escalating to ${next} for the next iteration (no progress for ${this.cfg.loopGoal.escalateAfterStalledTicks} tick(s)).`);
		return true;
	}

	finish(phase: LoopGoalRecord["phase"], reason: string): void {
		const record = this.record;
		if (!record) return;
		// Only a terminal phase is immutable; a run the model stopped by itself still gets its
		// verified outcome recorded (it converged, the model just finished first).
		if (record.phase === "succeeded" || record.phase === "exhausted" || record.phase === "stalled") return;
		record.phase = phase;
		record.stopReason = reason;
		record.updatedAt = this.now();
		this.host.persist(record);
		this.loops.stopAll(`loop-goal ${phase}`);
		// Escalation was for this run. Left in place, the session stays on the stronger (and
		// dearer) model for whatever the user does next.
		if (record.escalations > 0) this.host.restoreModel();
		const report =
			phase === "succeeded"
				? `Loop goal reached after ${record.iteration} iteration(s) — score ${record.lastScore ?? "?"}/4.\n\nCondition: ${record.condition}\nVerifier: ${reason}`
				: `Loop goal stopped (${phase}) after ${record.iteration} iteration(s).\n\nCondition: ${record.condition}\nReason: ${reason}\nLast score: ${record.lastScore ?? "—"}/4`;
		if (phase === "succeeded") this.gate.markMet(reason);
		// A run that gave up must stop forcing work; the user can `/loop-goal resume` the gate.
		else if ((phase === "stalled" || phase === "exhausted") && this.gate.goal?.status === "active") this.gate.pause();
		this.host.report(report);
		this.host.updateStatus();
	}

	stop(reason: string): void {
		this.finish("stopped", reason);
	}
}

/** The newest messages as the judge reads them, tool results included, credentials scrubbed. */
function buildMessages(messages: ReadonlyArray<MessageLike>, maxMessages: number): JudgeState["recent_messages"] {
	const out: JudgeState["recent_messages"] = [];
	for (let i = messages.length - 1; i >= 0 && out.length < maxMessages; i--) {
		const rendered = judgeMessage(messages[i]);
		// Head and tail: a command's verdict is usually its last lines.
		if (rendered) out.unshift({ role: rendered.role, content: excerpt(redact(rendered.content), 4000) });
	}
	return out;
}
