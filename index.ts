// Extension entry: registers `/loop-goal`, `/goal`-style gate handling, the `loop_schedule` tool,
// event handlers, renderers and managed timers. Business logic lives in the sibling modules.

import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { loadConfig, configPath, stateDir, type LoopGoalConfig } from "./config.ts";
import { handleLoopGoalCommand, type CommandContext } from "./commands.ts";
import { GoalController, type GoalHost, type NativeGoalAction, type StopEvent } from "./goal.ts";
import { GOAL_ARM_INSTRUCTION, GOAL_COMPLETE_INSTRUCTION, GOAL_DROP_INSTRUCTION, GOAL_PAUSE_INSTRUCTION, GOAL_RESUME_INSTRUCTION, fill } from "./prompts.ts";
import { StdioGateway, defaultGatewayCommand, type GatewayTransport } from "./gateway.ts";
import { JudgeClient } from "./judge.ts";
import { LoopScheduler, type LoopHost } from "./loop.ts";
import { LoopGoalRun, type LoopGoalHost } from "./loopgoal.ts";
import { FINAL_REPORT_DELIVERED_ENTRY, FINAL_REPORT_ENTRY, GOAL_ENTRY, LOOP_GOAL_ENTRY, TICKER_ENTRY, projectGoal, projectLoopGoal, projectTicker, openTodoItems, projectTodos, readTranscript, tokensSpent, touchedFiles, undeliveredFinalReport, type BranchEntryLike } from "./state.ts";
import { runTicker, tickerCommitPrompt } from "./ticker.ts";
import { renderChip } from "./ui.ts";
import type { DecisionRecord, LoopGoalRecord, LoopRecord, TickerRecord } from "./types.ts";

const STATUS_KEY = "loop-goal";
const REPORT_TYPE = "omp-loop-goal.report";
const LOOPS_DIR = "loops";
const DECISIONS_FILE = "decisions.jsonl";
/** How often a queued message or mode change re-checks whether the session has gone idle. */
const IDLE_POLL_MS = 250;
/** The request asked of the model when goal mode cannot be driven directly. */
const NATIVE_INSTRUCTION: Record<NativeGoalAction, string> = {
	complete: GOAL_COMPLETE_INSTRUCTION,
	drop: GOAL_DROP_INSTRUCTION,
	pause: GOAL_PAUSE_INSTRUCTION,
	resume: GOAL_RESUME_INSTRUCTION,
};

/**
 * One file per session. A file shared by every session is rewritten by whichever persists last,
 * with only its own loops; a session's own file has a single writer.
 */
function loopsFile(dir: string, sessionId: string): string {
	return `${dir}/${LOOPS_DIR}/${sessionId.replace(/[^A-Za-z0-9._-]/g, "_") || "unsaved"}.json`;
}

/** A session's persisted loops (the timer graph is rebuilt from this on session start). */
function readLoops(file: string): LoopRecord[] {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return Array.isArray(parsed) ? (parsed as LoopRecord[]).filter((r) => r && typeof r.id === "string") : [];
	} catch {
		return [];
	}
}

function writeLoops(file: string, records: readonly LoopRecord[]): void {
	try {
		if (!records.length) {
			fs.rmSync(file, { force: true });
			return;
		}
		fs.mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch {
		// Persistence is best-effort: a read-only state dir must not break the session.
	}
}

/** Drop loop files no session has written for longer than any loop in them can live. */
function pruneLoops(dir: string, maxAgeMs: number): void {
	try {
		const cutoff = Date.now() - maxAgeMs;
		for (const name of fs.readdirSync(`${dir}/${LOOPS_DIR}`)) {
			const file = `${dir}/${LOOPS_DIR}/${name}`;
			if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
		}
	} catch {
		// Nothing persisted yet, or not ours to clean.
	}
}

function appendDecision(dir: string, record: DecisionRecord): void {
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.appendFileSync(`${dir}/${DECISIONS_FILE}`, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	} catch {
		// Decision logging must never fail a turn.
	}
}

export default async function loopGoal(pi: ExtensionAPI): Promise<void> {
	if (process.env.OMP_LOOP_GOAL_DISABLED === "1") return;
	registerLoopGoal(pi);
}

/** `transport` is the judge seam: tests pass their own, a session spawns `omp auth-gateway`. */
export function registerLoopGoal(pi: ExtensionAPI, transport: GatewayTransport = new StdioGateway(defaultGatewayCommand())): void {
	const loaded = loadConfig(configPath());
	if (!loaded.config.enabled) return;

	let cfg: LoopGoalConfig = loaded.config;
	let sessionId = "";
	let cwd = process.cwd();
	/** Timers are created through `ctx.setTimeout` so a throwing callback cannot kill the session. */
	let timerCtx: ExtensionContext | undefined;
	const timers = new Set<unknown>();
	let lastActive: ExtensionContext | undefined;
	/** True while the `session_stop` handler runs: a visible message sent then is dropped by the host. */
	let stopping = false;
	/**
	 * Visible messages owed to the transcript, oldest first. A message posted while a turn runs is
	 * queued behind it by the host and then starts a turn of its own, so they wait here until the
	 * session is idle. `reportId` marks a journalled final report, recorded as delivered once shown.
	 */
	const outbox: Array<{ text: string; reportId?: string }> = [];
	/** A goal-mode transition owed to omp, run once the session is idle (it refuses while a turn runs). */
	let nativeTodo: "drop" | "pause" | "resume" | undefined;
	/** omp's goal mode as last reported by `goal_updated`, for sessions without `ctx.sessionModes`. */
	let nativeGoal: "inactive" | "active" | "paused" = "inactive";
	let flushArmed = false;
	/** True while the `/loop-goal` command handler runs, that is, inside the prompt that carried it. */
	let inCommand = false;
	/** The model the session was on when a run first escalated, to put back when that run ends. */
	let modelBeforeEscalation: ReturnType<ExtensionContext["models"]["current"]>;
	/**
	 * Set when we asked the model to arm native goal mode and no `goal_updated` has confirmed it.
	 * Sending the instruction is not evidence the model acted on it: `goal` then reports no goal.
	 */
	let awaitGoalConfirm = false;
	/**
	 * True while the model's own `goal` tool call runs. A `goal_updated` that arrives then is the
	 * worker's doing: it must not release the gate that judges the worker.
	 */
	let modelGoalCall = false;

	const client = new JudgeClient(transport);

	const goalHost: GoalHost = {
		sendVisible: (text) => sendVisible(text),
		sendVisibleTurn: (text) => sendVisibleTurn(text),
		armNativeGoal: async (objective, tokenBudget) => {
			try {
				// Interactive sessions can enter goal mode directly; that needs no cooperation from the model.
				const modes = lastActive?.sessionModes;
				if (modes) {
					const entered = await modes.set({ mode: "goal", action: "enter", objective, ...(tokenBudget ? { tokenBudget } : {}) });
					if (entered.ok) return true;
					// Refused for good (goal mode off, another mode in the way): there is no native goal to have.
					if (entered.code !== "busy") {
						pi.logger?.debug?.(`loop-goal: goal mode refused (${entered.code}): ${entered.message}`);
						return false;
					}
				}
				// Otherwise the model has to arm it. omp ships the goal tool inactive.
				const active = pi.getActiveTools();
				if (!active.includes("goal")) await pi.setActiveTools([...active, "goal"]);
				if (!pi.getActiveTools().includes("goal")) return false;
				awaitGoalConfirm = true;
				sendHidden(fill(GOAL_ARM_INSTRUCTION, { budgetClause: tokenBudget ? ` and \`token_budget: ${tokenBudget}\`` : "", objective }));
				return true;
			} catch (err) {
				pi.logger?.debug?.(`loop-goal: cannot arm goal mode: ${(err as Error)?.message}`);
				return false;
			}
		},
		endNativeGoal: (action) => endNativeGoal(action),
		nativeGoalActive: () => nativeGoalState() === "active",
		persist: (record) => pi.appendEntry(GOAL_ENTRY, record),
		log: (row) => {
			if (!cfg.logging.decisions) return;
			appendDecision(stateDir(), {
				v: 1,
				ts: Date.now(),
				kind: row.kind,
				sessionId,
				goalId: row.goalId,
				loopId: null,
				judgeModel: row.judgeModel,
				verdict: row.verdict,
				reason: row.reason,
				latencyMs: row.latencyMs,
				iteration: row.iteration,
			});
		},
		notify: (text, level) => {
			notify(text, level);
		},
		updateStatus: () => updateStatus(),
	};

	const loopHost: LoopHost = {
		fire: (prompt) => fireTick(prompt),
		sendVisible: (text) => sendVisible(text),
		notify: (text, level) => {
			notify(text, level);
		},
		updateStatus: () => updateStatus(),
		persist: () => persistLoops(),
		drop: () => persistLoops(),
		setTimer: (fn, ms) => {
			const ctx = timerCtx;
			if (!ctx) return undefined;
			const handle = ctx.setTimeout(() => {
				timers.delete(handle);
				fn();
			}, Math.max(0, ms));
			timers.add(handle);
			return handle;
		},
		clearTimer: (handle) => {
			if (handle === undefined) return;
			timers.delete(handle);
			timerCtx?.clearTimer(handle as never);
		},
		sessionId: () => sessionId,
		cwd: () => cwd,
		isIdle: () => isIdle(),
	};

	const goal = new GoalController(goalHost, client, cfg);
	const loops = new LoopScheduler(loopHost, cfg);

	// ── loop-goal orchestration ────────────────────────────────────────────────────────────
	let loopGoalRecord: LoopGoalRecord | undefined;

	const loopGoalHost: LoopGoalHost = {
		sendVisible: (text) => sendVisible(text),
		report: (text) => {
			const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
			pi.appendEntry(FINAL_REPORT_ENTRY, { id, text, ts: Date.now() });
			outbox.push({ text, reportId: id });
			flushWhenIdle();
		},
		notify: (text, level) => {
			notify(text, level);
		},
		updateStatus: () => updateStatus(),
		persist: (record) => {
			loopGoalRecord = record;
			pi.appendEntry(LOOP_GOAL_ENTRY, record);
		},
		scheduleTick: (delaySeconds, reason, prompt) => {
			const result = loops.schedule({ delaySeconds, reason, prompt, fallback: true });
			if (!result.ok) notify(`loop-goal: ${result.text}`, "warning");
			return result.ok;
		},
		stopLoops: (reason) => loops.stopAll(reason),
		fireTick: (prompt) => fireTick(prompt),
		escalate: async (tier) => {
			const ctx = lastActive;
			const spec = ctx?.models.resolve(tier);
			if (!ctx || !spec) return false;
			modelBeforeEscalation ??= ctx.models.current();
			return pi.setModel(spec);
		},
		restoreModel: () => {
			const model = modelBeforeEscalation;
			modelBeforeEscalation = undefined;
			if (!model) return;
			void Promise.resolve(pi.setModel(model)).then(
				(ok) => {
					if (!ok) notify("loop-goal: could not switch back to the model in use before the run escalated.", "warning");
				},
				(err: unknown) => pi.logger?.debug?.(`loop-goal: restoring the model: ${(err as Error)?.message}`),
			);
		},
		canWake,
		tokensSpent: () => tokensSpent(branchNow()),
		stateFor: (record) => {
			const branch = branchNow();
			const transcript = readTranscript(branch);
			return {
				messages: transcript.messages,
				activity: transcript.toolCount,
				facts: `Goal: ${record.condition}\nOpen todos:\n${projectTodos(branch)
					.map((p) => `- ${p.name}: ${p.tasks.map((t) => `[${t.status}] ${t.content}`).join("; ")}`)
					.join("\n")}\nFiles touched: ${touchedFiles(branch).slice(-15).join(", ") || "none recorded"}`,
			};
		},
	};

	const run = new LoopGoalRun(loopGoalHost, client, goal, loops, cfg);

	// ── delivery helpers ───────────────────────────────────────────────────────────────────
	/**
	 * Visible text only. It never starts a turn: a status line must not cost a model call, and under
	 * an active gate the turn it started would be judged and blocked. Shown at once when the session
	 * is idle, otherwise as soon as it is.
	 */
	function sendVisible(text: string): void {
		if (!text) return;
		outbox.push({ text });
		flushWhenIdle();
	}

	/** Print mode: one prompt, then the process exits. No transcript view, no UI, no later. */
	function printing(): boolean {
		return lastActive?.mode === "print";
	}

	/**
	 * An ACP client: the agent only runs inside a prompt the client sent. A turn the extension
	 * starts on its own is held back until the next prompt, and one it starts from a command runs
	 * after that command's prompt has already been answered, where the client shows none of it.
	 * ACP reports itself as RPC; what tells it apart is a UI with no composer.
	 */
	function promptBound(): boolean {
		const ctx = lastActive;
		return ctx?.mode === "rpc" && ctx.hasUI && ctx.ui.supportsEditor === false;
	}

	/** Whether a timer can start a turn here. Not in print mode, and not for an ACP client. */
	function canWake(): boolean {
		return !printing() && !promptBound();
	}

	/**
	 * Start a turn with `text`. From a command on a prompt-bound host it goes in as the prompt's
	 * own input, so the work runs, and is shown, inside the prompt that asked for it.
	 */
	function startTurn(text: string, customType: string, display: boolean): void {
		if (inCommand && promptBound()) pi.sendUserMessage(text, { attribution: "agent" });
		else pi.sendMessage({ customType, content: text, display }, { deliverAs: "nextTurn", triggerTurn: true });
	}

	/** A notice for whoever is watching: the host's UI, or stderr where print mode has none. */
	function notify(text: string, level: "info" | "warning" | "error" = "info"): void {
		if (lastActive?.hasUI) lastActive.ui.notify(text, level);
		else if (printing()) process.stderr.write(`${text}\n`);
	}

	function isIdle(): boolean {
		return !stopping && lastActive?.isIdle() === true;
	}

	/** Deliver what waits for an idle session, now if it is idle, else on the next check. */
	function flushWhenIdle(): void {
		// Print mode never reaches a later idle moment, and stdout is the model's answer: what the
		// extension has to say goes to stderr as it happens.
		if (printing()) {
			for (const message of outbox.splice(0)) {
				process.stderr.write(`${message.text}\n`);
				if (message.reportId) pi.appendEntry(FINAL_REPORT_DELIVERED_ENTRY, { ref: message.reportId, ts: Date.now() });
			}
			return;
		}
		if (isIdle()) {
			for (const message of outbox.splice(0)) {
				// Shown and saved, never sent to the model: a status line is for the reader, and a row
				// the model can see is one it may answer, which starts a turn nobody asked for.
				pi.sendMessage({ customType: REPORT_TYPE, content: message.text, display: true, excludeFromContext: true }, { deliverAs: "followUp", triggerTurn: false });
				// Once shown, a report must never be replayed by a later session start.
				if (message.reportId) pi.appendEntry(FINAL_REPORT_DELIVERED_ENTRY, { ref: message.reportId, ts: Date.now() });
			}
			applyNativeTodo();
		}
		armFlush();
	}

	/** Check again shortly, if anything still waits. */
	function armFlush(): void {
		if ((!outbox.length && !nativeTodo) || flushArmed || !timerCtx) return;
		flushArmed = true;
		const handle = timerCtx.setTimeout(() => {
			timers.delete(handle);
			flushArmed = false;
			flushWhenIdle();
		}, IDLE_POLL_MS);
		timers.add(handle);
	}

	/** omp's goal mode right now: asked directly where the host exposes it, else as last reported. */
	function nativeGoalState(): "inactive" | "active" | "paused" {
		return lastActive?.sessionModes?.getState().goal ?? nativeGoal;
	}

	/**
	 * Keep omp's goal mode in step with the gate. Nothing is done unless a native goal is actually
	 * running: an instruction to complete or drop a goal that does not exist rides into the user's
	 * next prompt and is answered instead of it.
	 */
	function endNativeGoal(action: NativeGoalAction): void {
		if (!cfg.goal.useNativeGoal) return;
		const state = nativeGoalState();
		if (state === "inactive" || (action === "pause" && state !== "active") || (action === "resume" && state !== "paused")) return;
		if (lastActive?.sessionModes) {
			// Direct control has no `complete`: the judge already verified, so the mode just ends.
			nativeTodo = action === "complete" ? "drop" : action;
			flushWhenIdle();
		} else {
			sendHidden(NATIVE_INSTRUCTION[action]);
		}
	}

	/** Run the goal-mode transition that is owed, if the host will take it now. */
	function applyNativeTodo(): void {
		const action = nativeTodo;
		const modes = lastActive?.sessionModes;
		if (!action || !modes) return;
		nativeTodo = undefined;
		void modes.set({ mode: "goal", action }).then(
			(result) => {
				// A turn is running: the transition is still owed.
				if (!result.ok && result.code === "busy") {
					nativeTodo ??= action;
					armFlush();
				}
			},
			(err: unknown) => pi.logger?.debug?.(`loop-goal: goal mode ${action}: ${(err as Error)?.message}`),
		);
	}

	/** Visible text that starts a turn when the session is idle. */
	function sendVisibleTurn(text: string): void {
		if (!text) return;
		startTurn(text, REPORT_TYPE, true);
	}

	function sendHidden(text: string): void {
		if (!text) return;
		pi.sendMessage({ customType: `${REPORT_TYPE}.instruction`, content: text, display: false }, { deliverAs: "nextTurn", triggerTurn: false });
	}

	/** A tick: hidden prompt that starts (or continues) the run. */
	function fireTick(text: string): void {
		try {
			startTurn(text, `${REPORT_TYPE}.tick`, false);
		} catch (err) {
			pi.logger?.error?.(`loop-goal tick: ${(err as Error)?.message}`);
		}
	}

	/** Queue any report the journal says is still owed to the transcript. */
	function pendingFinalReport(branch: readonly BranchEntryLike[]): void {
		const found = undeliveredFinalReport(branch);
		if (found) outbox.push({ text: found.text, reportId: found.id });
	}

	function branchNow(): readonly BranchEntryLike[] {
		try {
			return (lastActive?.sessionManager.getBranch() ?? []) as unknown as BranchEntryLike[];
		} catch {
			return [];
		}
	}

	function persistLoops(): void {
		writeLoops(loopsFile(loaded.stateDir, sessionId), loops.active);
	}

	function updateStatus(): void {
		const ctx = lastActive;
		if (!ctx?.hasUI) return;
		const activeLoop = loops.active[0];
		const goalRecord = goal.goal;
		const chip = renderChip({
			now: Date.now(),
			...(goalRecord && goalRecord.status !== "cleared"
				? { goal: { iterations: goalRecord.iterations, max: goalRecord.maxIterations, status: goalRecord.status === "active" && goal.judgeUnavailable ? "judge unavailable" : goalRecord.status } }
				: {}),
			...(activeLoop ? { loop: { nextFireAt: activeLoop.nextFireAt, cadence: activeLoop.cadence, ticks: activeLoop.ticks } } : {}),
			...(loopGoalRecord ? { loopGoal: { iteration: loopGoalRecord.iteration, max: loopGoalRecord.maxIterations, score: loopGoalRecord.lastScore, phase: loopGoalRecord.phase } } : {}),
		});
		ctx.ui.setStatus(STATUS_KEY, chip);
	}

	function commandContext(): CommandContext {
		return {
			cfg,
			cfgPath: loaded.path,
			stateDir: loaded.stateDir,
			goal,
			loops,
			loopGoal: {
				get: () => loopGoalRecord,
				stop: (reason) => run.stop(reason),
				start: async (input, opts) => {
					const started = await run.start({
						condition: input,
						autonomous: opts.autonomous,
						maxIterations: opts.maxIterations,
						budget: opts.budget,
					});
					if (!started.ok) return started;
					return { ok: true };
				},
			},
			sendVisible: (text) => sendVisible(text),
			sendVisibleTurn: (text) => sendVisibleTurn(text),
			canWake,
			endNativeGoal: (action) => endNativeGoal(action),
			notify: (text, level) => {
				notify(text, level);
			},
			updateStatus: () => updateStatus(),
			branch: () => branchNow(),
			sessionId: () => sessionId,
			judgeUnavailable: () => goal.judgeUnavailable,
			now: () => Date.now(),
		};
	}

	// ── events ─────────────────────────────────────────────────────────────────────────────
	pi.on("session_start", async (_event, ctx) => {
		try {
			if (ctx.agent?.kind !== "main") return;
			lastActive = ctx;
			timerCtx = ctx;
			sessionId = ctx.sessionManager.getSessionId() ?? "";
			cwd = ctx.cwd;
			const branch = branchNow();
			goal.restore(projectGoal(branch));
			outbox.length = 0;
			pendingFinalReport(branch);
			loopGoalRecord = projectLoopGoal(branch);
			run.restore(loopGoalRecord);
			// Loops first, then the abandoned-run check: it asks whether the run's loop came back.
			pruneLoops(loaded.stateDir, cfg.loop.expiryDays * 86_400_000);
			const restored = loops.restore(readLoops(loopsFile(loaded.stateDir, sessionId)));
			run.reconcile();
			if (restored.firedLate) notify(`loop-goal: ${restored.firedLate} loop(s) missed their fire time and were run once.`, "info");
			for (const warning of loaded.warnings) notify(`loop-goal config: ${warning}`, "warning");
			updateStatus();
		} catch (err) {
			pi.logger?.error?.(`loop-goal session_start: ${(err as Error)?.message}`);
		}
	});

	pi.on("session_stop", async (event, ctx) => {
		try {
			if (ctx.agent?.kind !== "main") return undefined;
			lastActive = ctx;
			if (event.signal.aborted) return undefined;
			stopping = true;
			const stopEvent = event as unknown as StopEvent;
			// A loop-goal iteration is verified first and the gate acts on that same verdict: a low
			// score must not let the session finish just because the condition reads as satisfied.
			const tick = await run.afterTick(event.signal);
			const gated = tick && "error" in tick ? goal.onVerifierError(tick.error) : await goal.onStop(stopEvent, tick?.verdict);
			if (gated) return gated;
			const ended = stopEvent.last_assistant_message?.stopReason;
			return loops.keepalive(ended === "error" || ended === "aborted");
		} catch (err) {
			pi.logger?.error?.(`loop-goal session_stop: ${(err as Error)?.message}`);
			return undefined;
		} finally {
			stopping = false;
		}
	});

	pi.on("agent_end", async (event, ctx) => {
		try {
			if (ctx.agent?.kind !== "main") return;
			lastActive = ctx;
			timerCtx = ctx;
			loops.settle();
			modelGoalCall = false;
			checkGoalConfirm(ctx);
			// Not from inside this handler: the host is still settling the turn, and a message
			// posted now is drawn twice. The next idle check delivers what is queued.
			armFlush();
			await runTickerPass(ctx);
		} catch (err) {
			pi.logger?.error?.(`loop-goal agent_end: ${(err as Error)?.message}`);
		}
	});

	/**
	 * The arm instruction can be journaled yet never reach context. One turn without a
	 * `goal_updated` means native goal mode is not running; say so instead of pretending.
	 */
	function checkGoalConfirm(ctx: ExtensionContext): void {
		if (!awaitGoalConfirm) return;
		awaitGoalConfirm = false;
		if (!goal.goal || ctx.agent?.kind !== "main") return;
		notify("loop-goal: omp did not report an active native goal; the judge stop gate is enforcing the condition on its own.", "warning");
	}

	pi.on("session_shutdown", async () => {
		for (const handle of timers) timerCtx?.clearTimer(handle as never);
		timers.clear();
		client.close();
	});

	pi.on("tool_call", (event, ctx) => {
		if (ctx.agent?.kind === "main" && event.toolName === "goal") modelGoalCall = true;
	});

	pi.on("tool_result", (event, ctx) => {
		if (ctx.agent?.kind === "main" && event.toolName === "goal") modelGoalCall = false;
	});

	pi.on("goal_updated", (event, ctx) => {
		try {
			if (ctx.agent?.kind !== "main") return;
			const payload = event as unknown as { goal?: { status?: string; objective?: string } | null };
			const status = payload.goal?.status;
			if (payload.goal) awaitGoalConfirm = false;
			nativeGoal = !payload.goal || status === "complete" ? "inactive" : status === "paused" ? "paused" : "active";
			const own = goal.goal;
			if (!payload.goal && own && own.status === "active" && modelGoalCall) {
				// The worker dropped the native goal itself. Only the user may release the gate.
				notify("loop-goal: the model dropped the native goal; the stop gate still enforces the condition. Use /loop-goal stop to release it.", "warning");
			} else if (!payload.goal && own && own.status === "active") {
				// The user dropped the native goal: release our gate so it cannot trap the session.
				goal.clear();
				if (loopGoalRecord?.phase === "running") run.stop("the goal was dropped");
				updateStatus();
			} else if (status === "complete" && own && own.status === "active") {
				// The model completed the native goal; the judge still decides whether the gate holds.
				updateStatus();
			}
		} catch {
			// goal_updated is advisory only.
		}
	});

	/** Task ticker: reconcile todos with what actually happened, debounced. */
	async function runTickerPass(ctx: ExtensionContext): Promise<void> {
		if (!cfg.ticker.enabled) return;
		// Installing the extension must not put a judge call on every turn of every session.
		if (goal.goal?.status !== "active" && loopGoalRecord?.phase !== "running" && !loops.active.length) return;
		const branch = branchNow();
		const phases = projectTodos(branch);
		if (!phases.length) return;
		const previous = projectTicker(branch);
		// Nothing open and nothing on record: a turn with a finished list has no ticker entry to write.
		if (!openTodoItems(phases).length && !Object.keys(previous?.items ?? {}).length) return;
		try {
			const verdict = await runTicker(
				client,
				cfg,
				previous,
				{
					messages: readTranscript(branch).messages,
					phases,
					facts: `Session ${ctx.sessionManager.getSessionId() ?? ""}`,
				},
				() => Date.now(),
			);
			const record: TickerRecord = verdict.updated;
			pi.appendEntry(TICKER_ENTRY, record);
			if (verdict.confirmedDone.length) {
				const prompt = tickerCommitPrompt(verdict.confirmedDone);
				if (prompt) sendHidden(prompt);
			}
		} catch (err) {
			pi.logger?.debug?.(`loop-goal ticker: ${(err as Error)?.message}`);
		}
	}

	// ── registration ───────────────────────────────────────────────────────────────────────
	pi.registerMessageRenderer?.(REPORT_TYPE, (message: { content?: unknown }) => {
		const text = typeof message?.content === "string" ? message.content : "";
		if (!text) return undefined;
		return { render: (width: number) => text.split("\n").map((line) => ` ${line.slice(0, Math.max(1, width - 1))}`) };
	});

	pi.registerCommand("loop-goal", {
		description: "Claude-style goal gate + loop scheduler: run autonomously until a judge verifies the condition",
		handler: async (args, ctx) => {
			lastActive = ctx;
			timerCtx = ctx;
			inCommand = true;
			try {
				const text = await handleLoopGoalCommand(typeof args === "string" ? args : "", commandContext());
				if (!text) return;
				// A command's answer is feedback for whoever typed it, wanted now. In print mode it
				// is the output (stderr when the command started a turn, whose answer owns stdout).
				// With a turn running it cannot enter the transcript without waiting, so it is shown
				// as a notice instead.
				if (printing()) (ctx.isIdle() ? process.stdout : process.stderr).write(`${text}\n`);
				else if (isIdle() || !ctx.hasUI) sendVisible(text);
				else ctx.ui.notify(text, "info");
			} catch (err) {
				notify(`loop-goal: ${(err as Error)?.message ?? err}`, "error");
			} finally {
				inCommand = false;
			}
		},
	});

	const z = pi.zod;
	pi.registerTool({
		name: "loop_schedule",
		label: "Schedule Loop Wakeup",
		description:
			"Arm the next run of the active self-paced loop, or stop it. Call this at the end of every loop turn: pass delaySeconds and a one-sentence reason to continue, or stop:true when the loop's work is finished. Set noop:true when the run changed nothing.",
		parameters: z.object({
			delaySeconds: z.number().optional().describe("Seconds until the next run (clamped to the configured window)."),
			reason: z.string().optional().describe("One short sentence on why this delay; required unless stop is true."),
			prompt: z.string().optional().describe("Replacement loop prompt; omit to keep the current one."),
			stop: z.boolean().optional().describe("Stop the loop instead of scheduling another run."),
			noop: z.boolean().optional().describe("True when this run changed nothing worth keeping."),
		}),
		async execute(_toolCallId, params) {
			const result = loops.schedule({
				delaySeconds: params.delaySeconds,
				reason: params.reason,
				prompt: params.prompt,
				stop: params.stop,
				noop: params.noop,
			});
			// A combined run outlives its loop: finalize it, or it stays "running" with no score.
			if (result.ok && params.stop) {
				try {
					await run.modelStopped();
				} catch (err) {
					pi.logger?.error?.(`loop-goal modelStopped: ${(err as Error)?.message}`);
				}
			}
			return {
				content: [{ type: "text" as const, text: result.text }],
				isError: !result.ok,
				details: { ok: result.ok },
			};
		},
	});
}
