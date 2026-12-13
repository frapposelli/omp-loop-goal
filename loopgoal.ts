// The combined `/loop-goal` run: gate + loop + strong-result verification, escalation and the
// stop conditions checked after each tick. Pure orchestration over injected parts.

import type { LoopGoalConfig } from "./config.ts";
import type { GoalController } from "./goal.ts";
import { JudgeError, type JudgeClient } from "./judge.ts";
import type { LoopScheduler } from "./loop.ts";
import { Q, strongResultQuestion } from "./prompts.ts";
import type { LoopGoalRecord } from "./types.ts";

export interface LoopGoalHost {
	sendVisible(text: string): void;
	/**
	 * Persist a final report. A visible message emitted from the last `session_stop` is dropped by
	 * the host, so the report is journalled here and delivered on the next turn.
	 */
	persistReport(text: string): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
	updateStatus(): void;
	persist(record: LoopGoalRecord): void;
	/** Schedule the next tick through the loop scheduler (dynamic wakeup). */
	scheduleTick(delaySeconds: number, reason: string, prompt: string): boolean;
	stopLoops(reason: string): void;
	/** Send the tick text now (first iteration), starting a turn. */
	fireTick(prompt: string): void;
	/** Change the working model for later ticks (escalation). */
	escalate(tier: string): Promise<boolean>;
	/** Judge state for the current turn. */
	stateFor(record: LoopGoalRecord): { messages: ReadonlyArray<{ role?: string; content?: unknown }>; facts: string };
}

export class LoopGoalRun {
	private record: LoopGoalRecord | undefined;

	constructor(
		private readonly host: LoopGoalHost,
		private readonly client: JudgeClient,
		private readonly gate: GoalController,
		private readonly loops: LoopScheduler,
		private cfg: LoopGoalConfig,
		private readonly now: () => number = Date.now,
	) {}

	configure(cfg: LoopGoalConfig): void {
		this.cfg = cfg;
	}

	get current(): LoopGoalRecord | undefined {
		return this.record;
	}

	/**
	 * Rehydrate a run from the session journal. A `running` record whose loop no longer exists was
	 * abandoned mid-iteration (process exit, a stop that raced the journal); keeping it "running"
	 * makes the status chip and `/loop-goal report` describe work that is not happening.
	 */
	restore(record: LoopGoalRecord | undefined): void {
		if (record && record.phase === "running" && !this.loops.dynamicLoop()) {
			this.record = { ...record, phase: "stopped", stopReason: "the session ended before the iteration finished", updatedAt: this.now() };
			this.host.persist(this.record);
			return;
		}
		this.record = record;
	}

	/** Start a run; the first tick fires immediately. */
	async start(input: { condition: string; autonomous: boolean; maxIterations: number; budget?: number }): Promise<{ ok: true } | { ok: false; error: string }> {
		const activation = await this.gate.activate(input.condition, { maxIterations: input.maxIterations, budget: input.budget });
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
			stopReason: "",
		};
		this.record = record;
		this.host.persist(record);

		// Start the loop that drives the iterations. Dynamic, so the model paces itself.
		const started = this.loops.start(
			{ interval: "", cron: "", cadence: "self-paced", prompt: "<<loop-goal>>", rounded: false, roundNote: "" },
			{ autonomous: false, deferFirst: true },
		);
		if (!started.ok) {
			// A loop could not start (max jobs / another dynamic loop): run gate-only.
			this.host.notify(`loop-goal: ${started.error} The stop gate is still active.`, "warning");
			return { ok: true };
		}
		this.tick(true);
		return { ok: true };
	}

	/** Deliver iteration text: the first tick fires now, later ones are scheduled. */
	tick(first: boolean): void {
		const record = this.record;
		if (!record || record.phase !== "running") return;
		record.iteration += 1;
		record.updatedAt = this.now();
		this.host.persist(record);
		const loop = this.loops.dynamicLoop();
		const text = this.loops.resolvePrompt(loop ?? ({ prompt: "<<loop-goal>>", ticks: record.iteration } as never), {
			condition: record.condition,
			iteration: record.iteration,
			maxIterations: record.maxIterations,
			lastScore: record.lastScore,
			lastReason: record.lastReason,
		});
		if (first) this.host.fireTick(text);
		else this.host.fireTick(text);
		this.host.updateStatus();
	}

	/**
	 * Verify the turn's result and decide what happens next. Called from `session_stop`, because
	 * omp emits `agent_end` only after the stop hook resolves: scheduling here would arm a wakeup
	 * for a run whose outcome is still unknown.
	 */
	async afterTick(): Promise<void> {
		const record = this.record;
		// `stopped` still needs one verification pass: the model ended the loop, not the verifier.
		if (!record || (record.phase !== "running" && record.phase !== "stopped")) return;
		const { messages, facts } = this.host.stateFor(record);
		// The condition goes in the question, not the task fields: a judge reads those as evidence.
		const state = {
			system: "",
			original_task: "user asked for work to be done in this session",
			current_task: "user asked for work to be done in this session",
			recent_messages: buildMessages(messages, this.cfg.ticker.maxMessages),
			message_count: messages.length,
			tool_count: 0,
			context_is_excerpt: true,
			facts: `${facts}\nIteration ${record.iteration} of ${record.maxIterations}. Success threshold: score ${record.successScore}/4.`,
		};

		let score = record.lastScore ?? 0;
		let reason = record.lastReason;
		try {
			const scored = await this.client.judgeScore(state, Q.score, strongResultQuestion(record.condition), {
				model: this.cfg.judge.model,
				timeoutMs: this.cfg.judge.timeoutMs,
				threshold: this.cfg.judge.boolThreshold,
			});
			score = scored.score;
			// Say what the score means, not which model produced it: the model is already recorded
			// in the decision log, and the next tick's feedback block reads this text.
			reason = `verified complete: verifier scored ${scored.score}/4 (needs ${record.successScore})${scored.model ? ` via ${scored.model}` : ""}`;
		} catch (err) {
			// A broken judge must not wedge the run: keep the previous score and pause on repeats.
			const message = err instanceof JudgeError ? `${err.code}: ${err.message}` : String((err as Error)?.message ?? err);
			record.lastReason = `verifier unavailable (${message})`;
			record.updatedAt = this.now();
			this.host.persist(record);
			const gate = this.gate.goal;
			if (gate && gate.judgeErrors >= this.cfg.goal.disableAfterJudgeErrors) {
				this.finish("paused", `the judge is unavailable (${message})`);
				return;
			}
			this.scheduleNext(`verifier unavailable: ${message}`);
			return;
		}

		// Re-evaluate the gate now that the turn's evidence is complete: `session_stop` may have
		// judged an earlier state of the transcript.
		let gateMet = this.gate.goal?.status === "met";
		if (score >= record.successScore && !gateMet) {
			gateMet = (await this.gate.recheck()) ?? false;
		}
		const gate = this.gate.goal;
		const progressed = record.lastScore === null || score !== record.lastScore;

		record.lastScore = score;
		record.lastReason = reason;
		record.stalledTicks = progressed ? 0 : record.stalledTicks + 1;
		record.updatedAt = this.now();
		this.host.persist(record);

		if (score >= record.successScore && gateMet) {
			this.finish("succeeded", reason);
			return;
		}
		if (record.iteration >= record.maxIterations) {
			this.finish("exhausted", `iteration cap reached (${record.maxIterations})`);
			return;
		}
		if (record.stalledTicks >= this.cfg.loopGoal.escalateAfterStalledTicks) {
			const escalated = await this.escalate();
			if (!escalated) {
				this.finish("stalled", `no progress for ${record.stalledTicks} consecutive tick(s)`);
				return;
			}
			record.stalledTicks = 0;
			this.host.persist(record);
		}
		if (record.tokenBudget && gate && gate.iterations >= record.tokenBudget) {
			this.finish("exhausted", "token budget reached");
			return;
		}
		this.scheduleNext(reason);
	}

	/**
	 * The model stopped the loop itself (`loop_schedule({stop:true})`). Score the turn anyway:
	 * a verified result is a success, an unverified one is a plain stop — either way the run is
	 * finalized instead of being left "running" with no outcome.
	 */
	async modelStopped(): Promise<void> {
		const record = this.record;
		if (!record || record.phase !== "running") return;
		const { messages, facts } = this.host.stateFor(record);
		const state = {
			system: "",
			original_task: "user asked for work to be done in this session",
			current_task: "user asked for work to be done in this session",
			recent_messages: buildMessages(messages, this.cfg.ticker.maxMessages),
			message_count: messages.length,
			tool_count: 0,
			context_is_excerpt: true,
			facts: `${facts}\nThe model ended the loop itself at iteration ${record.iteration}.`,
		};
		let score = record.lastScore ?? null;
		try {
			const scored = await this.client.judgeScore(state, Q.score, strongResultQuestion(record.condition), {
				model: this.cfg.judge.model,
				timeoutMs: this.cfg.judge.timeoutMs,
				threshold: this.cfg.judge.boolThreshold,
			});
			score = scored.score;
		} catch {
			// No verifier: still finalize, but never claim success without a score.
		}
		record.lastScore = score;
		const verified = score !== null && score >= record.successScore;
		const gateMet = verified ? await this.gate.recheck() : false;
		const succeeded = verified && gateMet === true;
		// The reason must describe the run's outcome, not just who ended it: a verified result is a
		// success, and reporting it as "the model stopped" would understate it.
		const reason =
			score === null
				? "the model ended the loop and no verifier score was available"
				: succeeded
					? `verified complete: verifier scored ${score}/4 (needs ${record.successScore})`
					: `the model ended the loop with verifier score ${score}/4 (needs ${record.successScore})`;
		record.lastReason = reason;
		this.finish(succeeded ? "succeeded" : "stopped", reason);
	}

	/** Arm the next dynamic wakeup; the model may override the delay inside the turn. */
	private scheduleNext(reason: string): void {
		const ok = this.host.scheduleTick(this.cfg.loop.defaultDelaySeconds, reason || "next iteration", "<<loop-goal>>");
		if (!ok) {
			// No scheduler to re-arm: fall back to an immediate next turn.
			this.host.notify("loop-goal: the loop scheduler is unavailable; running the next iteration now.", "warning");
			this.tick(false);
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
		const report =
			phase === "succeeded"
				? `Loop goal reached after ${record.iteration} iteration(s) — score ${record.lastScore ?? "?"}/4.\n\nCondition: ${record.condition}\nVerifier: ${reason}`
				: `Loop goal stopped (${phase}) after ${record.iteration} iteration(s).\n\nCondition: ${record.condition}\nReason: ${reason}\nLast score: ${record.lastScore ?? "—"}/4`;
		if (phase === "succeeded") this.gate.markMet(reason);
		this.host.persistReport(report);
		this.host.sendVisible(report);
		this.host.updateStatus();
	}

	stop(reason: string): void {
		this.finish("stopped", reason);
	}
}

function buildMessages(messages: ReadonlyArray<{ role?: string; content?: unknown }>, maxMessages: number) {
	const out: Array<{ role: string; content: string }> = [];
	for (let i = messages.length - 1; i >= 0 && out.length < maxMessages; i--) {
		const message = messages[i];
		if (message?.role !== "user" && message?.role !== "assistant") continue;
		const text = textOf(message.content);
		if (!text) continue;
		out.unshift({ role: message.role, content: text.slice(0, 4000) });
	}
	return out;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as { type?: string; text?: unknown };
		if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
	}
	return parts.join("\n").trim();
}
