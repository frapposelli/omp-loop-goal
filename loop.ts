// Loop scheduler: Claude-compatible `/loop` parsing, fixed cron + dynamic wakeups, autonomous
// mode, sentinel resolution and stop/keepalive. Pure logic over an injected host.

import type { LoopGoalConfig } from "./config.ts";
import {
	AUTONOMOUS_GOAL_REMINDER,
	AUTONOMOUS_PREAMBLE,
	AUTONOMOUS_SELF_PACED_CLOSING,
	FIXED_CLOSING,
	SELF_PACED_CLOSING,
	AUTONOMOUS_TICK,
	AUTONOMOUS_TICK_REMINDER,
	LOOP_CONTINUATION,
	LOOP_GOAL_SENTINEL,
	LOOP_GOAL_TICK,
	LOOP_GOAL_TICK_REMINDER,
	LOOP_TICK_REMINDER,
	fill,
	isSentinel,
} from "./prompts.ts";
import { newId } from "./textutil.ts";
import type { LoopRecord, ParsedLoop } from "./types.ts";

// ── interval parsing (Claude's rules, in priority order) ────────────────────────────────────

const LEADING_INTERVAL = /^(\d+)([smhd])$/i;
const TRAILING_EVERY = /\bevery\s+(\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|day|days?)\b\.?\s*$/i;

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };
const UNIT_NAMES: Record<string, [string, string]> = {
	s: ["second", "seconds"],
	m: ["minute", "minutes"],
	h: ["hour", "hours"],
	d: ["day", "days"],
};

type Unit = "s" | "m" | "h" | "d";

function unitKey(raw: string): Unit {
	const first = raw[0].toLowerCase();
	return first === "s" || first === "m" || first === "h" || first === "d" ? first : "m";
}

/** Human cadence text, e.g. `every 5 minutes`. */
export function cadenceOf(n: number, unit: Unit): string {
	const [singular, plural] = UNIT_NAMES[unit];
	return `every ${n} ${n === 1 ? singular : plural}`;
}

/** Nearest divisor of `max` to `n` (smaller side wins ties). */
function nearestDivisor(n: number, max: number): number {
	let best = 1;
	let bestDelta = Number.POSITIVE_INFINITY;
	for (let d = 1; d <= max; d++) {
		if (max % d !== 0) continue;
		const delta = Math.abs(d - n);
		if (delta < bestDelta) {
			best = d;
			bestDelta = delta;
		}
	}
	return best;
}

export interface CronResult {
	cron: string;
	cadence: string;
	rounded: boolean;
	roundNote: string;
}

/**
 * Interval → cron, exactly as Claude's `/loop` skill documents it, with a rounding note when the
 * interval cannot divide its unit cleanly. Cron's floor is one minute, so seconds round up.
 */
export function cronOf(n: number, unit: Unit): CronResult {
	const secs = Math.max(1, n * UNIT_SECONDS[unit]);
	if (unit === "s") {
		const minutes = Math.max(1, Math.ceil(secs / 60));
		const rounded = secs !== minutes * 60;
		return {
			cron: minutes === 1 ? "* * * * *" : `*/${minutes} * * * *`,
			cadence: cadenceOf(minutes, "m"),
			rounded,
			roundNote: rounded ? `${cadenceOf(n, "s")} rounded up to ${cadenceOf(minutes, "m")}: cron's minimum granularity is one minute` : "",
		};
	}
	if (unit === "m" && n <= 59) {
		const clean = 60 % n === 0;
		// A step must divide 60 to recur evenly inside the hour; above 30 that leaves hourly only.
		const step = clean ? n : Math.min(60, nearestDivisor(n, 60));
		return {
			cron: step === 1 ? "* * * * *" : step === 60 ? "0 * * * *" : `*/${step} * * * *`,
			cadence: cadenceOf(step === 60 ? 1 : step, step === 60 ? "h" : "m"),
			rounded: !clean,
			roundNote: clean ? "" : `every ${n} minutes rounded to ${cadenceOf(step === 60 ? 1 : step, step === 60 ? "h" : "m")}: ${n} does not divide an hour evenly`,
		};
	}
	if (unit === "m") {
		const hours = Math.max(1, Math.round(n / 60));
		const clean = 24 % hours === 0 && n % 60 === 0;
		const step = 24 % hours === 0 ? hours : nearestDivisor(hours, 24);
		return {
			cron: step === 1 ? "0 * * * *" : `0 */${step} * * *`,
			cadence: cadenceOf(step, "h"),
			rounded: !clean,
			roundNote: clean ? "" : `every ${n} minutes rounded to ${cadenceOf(step, "h")}: cron cannot express fractional hours`,
		};
	}
	if (unit === "h" && n <= 23) {
		const clean = 24 % n === 0;
		const step = clean ? n : nearestDivisor(n, 24);
		return {
			cron: step === 1 ? "0 * * * *" : `0 */${step} * * *`,
			cadence: cadenceOf(step, "h"),
			rounded: !clean,
			roundNote: clean ? "" : `every ${n} hours rounded to ${cadenceOf(step, "h")}: ${n} does not divide a day evenly`,
		};
	}
	const days = unit === "d" ? n : Math.max(1, Math.round(n / 24));
	const rounded = unit !== "d" && days * 24 !== n;
	return {
		cron: days === 1 ? "0 0 * * *" : `0 0 */${days} * *`,
		cadence: cadenceOf(days, "d"),
		rounded,
		roundNote: rounded ? `every ${n} hours rounded to ${cadenceOf(days, "d")}: cron's day field is whole days` : "",
	};
}

/**
 * Parse `[interval] <prompt>` / `<prompt> every <N><unit>` / `<prompt>`.
 * `undefined` means an empty prompt (the caller shows usage).
 */
export function parseLoop(input: string): ParsedLoop | undefined {
	const text = String(input ?? "").trim();
	if (!text) return undefined;

	let count = 0;
	let unit: Unit = "m";
	let hasInterval = false;
	let prompt = text;

	const leading = text.split(/\s+/, 1)[0] ?? "";
	const leadingMatch = LEADING_INTERVAL.exec(leading);
	if (leadingMatch) {
		count = Number(leadingMatch[1]);
		unit = unitKey(leadingMatch[2]);
		hasInterval = count > 0;
		prompt = text.slice(leading.length).trim();
	} else {
		const trailing = TRAILING_EVERY.exec(text);
		if (trailing) {
			count = Number(trailing[1]);
			unit = unitKey(trailing[2]);
			hasInterval = count > 0;
			prompt = text.slice(0, trailing.index).trim();
		}
	}

	if (!prompt) return undefined;
	if (!hasInterval) return { interval: "", cron: "", cadence: "self-paced", prompt, rounded: false, roundNote: "" };
	const { cron, cadence, rounded, roundNote } = cronOf(count, unit);
	return { interval: `${count}${unit}`, cron, cadence, prompt, rounded, roundNote };
}

// ── cron evaluation ─────────────────────────────────────────────────────────────────────────

interface CompiledCron {
	minute: number[];
	hour: number[];
	dom: number[];
	month: number[];
	dow: number[];
}

/** Expand one cron field to its values, honoring that field's own range. */
function expandField(field: string, min: number, max: number): number[] {
	const out = new Set<number>();
	for (const part of field.split(",")) {
		const [range, stepRaw] = part.split("/");
		const step = stepRaw ? Math.max(1, Math.floor(Number(stepRaw)) || 1) : 1;
		if (range === "*") {
			for (let i = min; i <= max; i += step) out.add(i);
			continue;
		}
		const [a, b] = range.split("-").map(Number);
		if (Number.isFinite(a) && Number.isFinite(b)) {
			for (let i = Math.max(min, a); i <= Math.min(max, b); i += step) out.add(i);
		} else if (Number.isFinite(a) && a >= min && a <= max) {
			out.add(a);
		}
	}
	return out.size ? [...out].sort((x, y) => x - y) : [];
}

export function compileCron(cron: string): CompiledCron | undefined {
	const fields = String(cron ?? "").trim().split(/\s+/);
	if (fields.length !== 5) return undefined;
	const compiled: CompiledCron = {
		minute: expandField(fields[0], 0, 59),
		hour: expandField(fields[1], 0, 23),
		dom: expandField(fields[2], 1, 31),
		month: expandField(fields[3], 1, 12),
		dow: expandField(fields[4], 0, 6),
	};
	return Object.values(compiled).every((v) => v.length > 0) ? compiled : undefined;
}

/** Next fire time (epoch ms), minute granularity, local time. */
export function nextCronFire(cron: string, from: Date = new Date()): number {
	const compiled = compileCron(cron);
	if (!compiled) return from.getTime() + 60_000;
	const start = new Date(from.getTime());
	start.setSeconds(0, 0);
	start.setMinutes(start.getMinutes() + 1);
	// Bounded at a year of minutes; a never-matching expression degrades to a minute later.
	for (let i = 0; i < 60 * 24 * 366; i++) {
		const at = new Date(start.getTime() + i * 60_000);
		if (cronMatches(compiled, at)) return at.getTime();
	}
	return from.getTime() + 60_000;
}

export function cronMatches(compiledOrCron: CompiledCron | string, at: Date): boolean {
	const c = typeof compiledOrCron === "string" ? compileCron(compiledOrCron) : compiledOrCron;
	if (!c) return false;
	return (
		c.minute.includes(at.getMinutes()) &&
		c.hour.includes(at.getHours()) &&
		c.dom.includes(at.getDate()) &&
		c.month.includes(at.getMonth() + 1) &&
		c.dow.includes(at.getDay())
	);
}

// ── scheduler ───────────────────────────────────────────────────────────────────────────────

export interface LoopHost {
	/** Fire a tick: deliver this hidden prompt and start a turn. */
	fire(prompt: string): void;
	sendVisible(text: string): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
	updateStatus(): void;
	persist(record: LoopRecord): void;
	/** Drop a stopped loop from the persisted set. */
	drop(record: LoopRecord): void;
	/** Managed timers (`ctx.setTimeout` / `ctx.clearTimer`): isolated callbacks. */
	setTimer(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
	sessionId(): string;
	cwd(): string;
	/** False while a turn is running. */
	isIdle(): boolean;
}

/** The longest delay a timer can hold: a 32-bit millisecond count. A longer one fires immediately. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** How long a wakeup that falls due while a turn is running waits before trying again. */
export const BUSY_RETRY_MS = 15_000;

/** Reminders one tick may cost the model before the scheduler arms the next wakeup itself. */
export const KEEPALIVE_MAX_BLOCKS = 3;

export interface StartOptions {
	autonomous?: boolean;
}

export class LoopScheduler {
	private readonly loops = new Map<string, LoopRecord>();
	private readonly timers = new Map<string, unknown>();
	/** Dynamic loops whose current tick has not scheduled its successor yet. */
	private readonly pending = new Set<string>();
	/** Loops the model explicitly stopped this turn (never blocked afterwards). */
	private readonly stoppedByModel = new Set<string>();
	/** Keepalive blocks spent on each loop's current tick. */
	private readonly nudges = new Map<string, number>();
	/** Text of the next `/loop-goal` tick, owned by the run; `undefined` when no run is active. */
	private loopGoalTick: (() => string | undefined) | undefined;

	constructor(
		private readonly host: LoopHost,
		private cfg: LoopGoalConfig,
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * The combined run supplies every `<<loop-goal>>` tick: only it knows the condition, the
	 * iteration and the last score, and each tick it hands out counts as one iteration.
	 */
	onLoopGoalTick(provider: () => string | undefined): void {
		this.loopGoalTick = provider;
	}

	get active(): LoopRecord[] {
		return [...this.loops.values()];
	}

	get(id: string): LoopRecord | undefined {
		return this.loops.get(id);
	}

	/** The session's self-paced loop (Claude allows one). */
	dynamicLoop(): LoopRecord | undefined {
		return [...this.loops.values()].find((l) => l.kind === "dynamic");
	}

	/** The wakeup the model scheduled for the self-paced loop, while it is still ahead: a deliberate wait. */
	modelWakeup(): { at: number; reason: string } | undefined {
		const record = this.dynamicLoop();
		if (!record?.pacedByModel || record.nextFireAt <= this.now()) return undefined;
		return { at: record.nextFireAt, reason: record.delayReason };
	}

	private arm(record: LoopRecord): void {
		const existing = this.timers.get(record.id);
		if (existing !== undefined) {
			this.host.clearTimer(existing);
			this.timers.delete(record.id);
		}
		if (record.nextFireAt <= 0) return;
		const delay = Math.max(0, record.nextFireAt - this.now());
		// A fire time further out than one timer can hold is reached in hops.
		const wait = Math.min(delay, MAX_TIMER_MS);
		const handle = this.host.setTimer(() => {
			this.timers.delete(record.id);
			if (wait < delay) this.arm(record);
			else this.tick(record.id);
		}, wait);
		this.timers.set(record.id, handle);
	}

	start(parsed: ParsedLoop, opts: StartOptions = {}): { ok: true; loop: LoopRecord } | { ok: false; error: string } {
		if (this.loops.size >= this.cfg.loop.maxJobs)
			return { ok: false, error: `Too many scheduled loops (max ${this.cfg.loop.maxJobs}). Stop one first.` };
		const kind: "fixed" | "dynamic" = parsed.cron ? "fixed" : "dynamic";
		if (kind === "dynamic" && this.dynamicLoop()) return { ok: false, error: "A self-paced loop is already active in this session. Stop it first." };
		const now = this.now();
		const autonomous = opts.autonomous === true || this.cfg.loop.autonomous;
		const delay = this.cfg.loop.defaultDelaySeconds;
		const record: LoopRecord = {
			id: newId("loop"),
			kind,
			cron: parsed.cron,
			cadence: parsed.cadence,
			prompt: parsed.prompt,
			recurring: true,
			createdAt: now,
			nextFireAt: kind === "fixed" ? nextCronFire(parsed.cron, new Date(now)) : now + delay * 1000,
			expiresAt: now + this.cfg.loop.expiryDays * 86_400_000,
			sessionId: this.host.sessionId(),
			cwd: this.host.cwd(),
			autonomous,
			noopStreak: 0,
			ticks: 0,
			delaySeconds: delay,
			delayReason: "",
		};
		this.loops.set(record.id, record);
		this.host.persist(record);
		this.arm(record);
		this.run(record);
		return { ok: true, loop: record };
	}

	/** Resolve a stored sentinel (or plain prompt) into this tick's text; an autonomous loop gets the unattended framing around it. */
	resolvePrompt(record: Pick<LoopRecord, "prompt" | "ticks" | "autonomous" | "kind" | "cadence">, opts: { condition?: string; iteration?: number; maxIterations?: number; lastScore?: number | null; lastReason?: string } = {}): string {
		const minDelay = this.cfg.loop.minDelaySeconds;
		const maxDelay = this.cfg.loop.maxDelaySeconds;
		const iteration = opts.iteration ?? record.ticks + 1;
		const vars = { iteration, minDelay, maxDelay };
		const first = iteration <= 1;

		if (record.prompt === LOOP_GOAL_SENTINEL) {
			const condition = opts.condition ?? "";
			const maxIterations = opts.maxIterations ?? this.cfg.loopGoal.maxIterations;
			const lastScore = opts.lastScore ?? null;
			const lastReason = opts.lastReason ?? "";
			if (first) {
				const tick = fill(LOOP_GOAL_TICK, { ...vars, condition, maxIterations, feedbackBlock: "" });
				return record.autonomous ? `${AUTONOMOUS_PREAMBLE}\n\n---\n\n${tick}` : tick;
			}
			const tick = fill(LOOP_GOAL_TICK_REMINDER, {
				...vars,
				condition,
				maxIterations,
				lastScore: lastScore ?? "?",
				lastReason: lastReason || "n/a",
				feedbackBlock: lastScore !== null && lastScore < this.cfg.loopGoal.successScore ? `What the verifier still wants: ${lastReason}\n` : "",
			});
			return record.autonomous ? `${AUTONOMOUS_GOAL_REMINDER}\n\n${tick}` : tick;
		}
		// Only a self-paced loop is the model's to schedule; on a fixed one the call just fails.
		const fixed = record.kind === "fixed";
		const closing = fixed ? fill(FIXED_CLOSING, { cadence: record.cadence }) : fill(SELF_PACED_CLOSING, vars);
		if (record.autonomous) {
			if (first) return fill(AUTONOMOUS_TICK, { preamble: AUTONOMOUS_PREAMBLE, prompt: record.prompt, closing: fixed ? closing : AUTONOMOUS_SELF_PACED_CLOSING });
			return fill(AUTONOMOUS_TICK_REMINDER, { ...vars, prompt: record.prompt, closing });
		}
		// The first delivery is the prompt itself; only later runs need the wakeup framing, since
		// a first run has nothing to continue yet.
		if (first) return record.prompt;
		return fill(LOOP_TICK_REMINDER, { ...vars, prompt: record.prompt, closing });
	}

	private run(record: LoopRecord): void {
		let text: string;
		if (record.prompt === LOOP_GOAL_SENTINEL) {
			// A wakeup resolved here would carry no condition and never advance the run.
			const tick = this.loopGoalTick?.();
			if (tick === undefined) {
				this.stop(record.id, "its loop-goal run is no longer active");
				return;
			}
			text = tick;
		} else {
			// Resolve against the iteration this run *is*, then record it.
			text = this.resolvePrompt(record, { iteration: record.ticks + 1 });
		}
		record.ticks += 1;
		if (record.kind === "dynamic") this.pending.add(record.id);
		this.host.persist(record);
		this.host.fire(text);
		this.host.updateStatus();
	}

	/** Fire one scheduled tick. */
	tick(id: string): void {
		const record = this.loops.get(id);
		if (!record) return;
		if (this.now() > record.expiresAt) {
			this.stop(record.id, `expired after ${this.cfg.loop.expiryDays} days`);
			return;
		}
		// A wakeup is for a session that stopped. Fired into a running turn its prompt queues
		// behind that turn and counts as an iteration of work nobody was waiting on.
		if (!this.host.isIdle()) {
			record.nextFireAt = this.now() + BUSY_RETRY_MS;
			this.arm(record);
			return;
		}
		if (record.kind === "fixed") {
			record.nextFireAt = nextCronFire(record.cron, new Date(this.now()));
			this.arm(record);
		} else {
			record.nextFireAt = 0;
			record.pacedByModel = false;
			this.pending.add(record.id);
		}
		this.run(record);
	}

	/**
	 * `loop_schedule` from the model: arm the next wakeup, or stop the loop.
	 * `delaySeconds` is clamped to the configured window. With `fallback`, the call is the
	 * extension's own default, not a wait the model chose.
	 */
	schedule(opts: { delaySeconds?: number; reason?: string; prompt?: string; stop?: boolean; noop?: boolean; loopId?: string; fallback?: boolean }): { ok: boolean; text: string } {
		const record = (opts.loopId ? this.loops.get(opts.loopId) : undefined) ?? this.dynamicLoop();
		if (!record) return { ok: false, text: "No self-paced loop is active in this session; nothing was scheduled." };
		if (opts.stop) {
			this.stoppedByModel.add(record.id);
			this.stop(record.id, "the model reported its work finished");
			return { ok: true, text: "Loop stopped." };
		}
		const min = this.cfg.loop.minDelaySeconds;
		const max = this.cfg.loop.maxDelaySeconds;
		const raw = typeof opts.delaySeconds === "number" && Number.isFinite(opts.delaySeconds) ? Math.round(opts.delaySeconds) : this.cfg.loop.defaultDelaySeconds;
		const delay = Math.min(max, Math.max(min, raw));
		const clamped = delay !== raw ? ` (clamped from ${raw}s to ${delay}s)` : "";
		const reason = typeof opts.reason === "string" ? opts.reason.trim() : "";
		if (!reason) return { ok: false, text: "loop_schedule needs a one-sentence `reason` for the chosen delay." };
		if (record.kind === "fixed") return { ok: false, text: "This loop is on a fixed interval; its schedule is not model-controlled." };
		record.pacedByModel = !opts.fallback;
		record.delaySeconds = delay;
		record.delayReason = reason;
		record.noopStreak = opts.noop ? record.noopStreak + 1 : 0;
		// A sentinel names a protocol, not a prompt: the model must neither set one nor replace one,
		// or the loop behind it stops being that run's loop.
		if (opts.prompt && !isSentinel(opts.prompt) && !isSentinel(record.prompt)) record.prompt = opts.prompt;
		record.nextFireAt = this.now() + delay * 1000;
		this.pending.delete(record.id);
		this.nudges.delete(record.id);
		this.host.persist(record);
		this.arm(record);
		this.host.updateStatus();
		const at = new Date(record.nextFireAt).toISOString().slice(11, 16);
		// Say the turn is over: a model left guessing calls again, and again.
		return { ok: true, text: `Next run scheduled in ${delay}s${clamped} (at ${at}Z): ${reason}${opts.fallback ? "" : "\nThat is all this call needed. Do not call it again this turn; finish your reply."}` };
	}

	/** A turn ended: a pending dynamic tick has now had its chance to schedule. */
	settle(): void {
		for (const id of [...this.pending]) {
			const record = this.loops.get(id);
			if (!record || record.nextFireAt > 0) this.pending.delete(id);
		}
	}

	/**
	 * `session_stop` keepalive: block only when a dynamic tick ended without scheduling. A block
	 * asks the model for one more turn, so it is pointless after a turn that failed and bounded
	 * otherwise: past that the scheduler arms the default wakeup itself and lets the stop through.
	 */
	keepalive(turnFailed = false): { decision: "block"; reason: string } | undefined {
		const record = this.dynamicLoop();
		if (!record) return undefined;
		if (this.stoppedByModel.has(record.id)) {
			this.stoppedByModel.delete(record.id);
			return undefined;
		}
		if (!this.pending.has(record.id)) return undefined;
		const nudges = this.nudges.get(record.id) ?? 0;
		if (turnFailed || nudges >= KEEPALIVE_MAX_BLOCKS) {
			const why = turnFailed ? "the turn ended in an error" : `the model did not call loop_schedule after ${nudges} reminder(s)`;
			this.schedule({ loopId: record.id, delaySeconds: this.cfg.loop.defaultDelaySeconds, reason: why, fallback: true });
			this.host.notify(`loop-goal: ${why}; the next run is scheduled at the default delay.`, "warning");
			return undefined;
		}
		this.nudges.set(record.id, nudges + 1);
		return {
			decision: "block",
			reason: fill(LOOP_CONTINUATION, { minDelay: this.cfg.loop.minDelaySeconds, maxDelay: this.cfg.loop.maxDelaySeconds }),
		};
	}

	stop(id: string, reason: string): LoopRecord | undefined {
		const record = this.loops.get(id);
		if (!record) return undefined;
		const timer = this.timers.get(id);
		if (timer !== undefined) {
			this.host.clearTimer(timer);
			this.timers.delete(id);
		}
		this.pending.delete(id);
		this.nudges.delete(id);
		this.loops.delete(id);
		const stopped: LoopRecord = { ...record, nextFireAt: 0, stoppedAt: this.now(), stopReason: reason };
		this.host.drop(stopped);
		this.host.sendVisible(`Loop stopped: ${record.cadence} — ${reason}`);
		this.host.updateStatus();
		return stopped;
	}

	stopAll(reason: string): void {
		for (const id of [...this.loops.keys()]) this.stop(id, reason);
	}

	/** Re-arm persisted loops for this session/cwd; a missed fire runs once, immediately. */
	restore(records: readonly LoopRecord[]): { armed: number; skipped: number; firedLate: number } {
		let armed = 0;
		let skipped = 0;
		let firedLate = 0;
		for (const saved of records) {
			if (saved.sessionId !== this.host.sessionId() || saved.cwd !== this.host.cwd()) {
				skipped++;
				continue;
			}
			const record: LoopRecord = { ...saved };
			if (record.nextFireAt <= 0) record.nextFireAt = this.now() + this.cfg.loop.defaultDelaySeconds * 1000;
			this.loops.set(record.id, record);
			armed++;
			if (record.nextFireAt <= this.now()) {
				firedLate++;
				this.tick(record.id);
			} else {
				this.arm(record);
			}
		}
		if (armed) this.host.updateStatus();
		return { armed, skipped, firedLate };
	}
}

