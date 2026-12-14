// `/loop-goal` command handlers and argument parsing. Returns text the caller renders.

import type { LoopGoalConfig } from "./config.ts";
import { fill } from "./prompts.ts";
import type { GoalController, NativeGoalAction } from "./goal.ts";
import type { LoopScheduler } from "./loop.ts";
import { parseLoop } from "./loop.ts";
import { projectTicker, touchedFiles, type BranchEntryLike } from "./state.ts";
import { humanDelta, runReport, statusReport, truncate } from "./ui.ts";
import type { LoopGoalRecord, LoopRecord } from "./types.ts";

export interface CommandContext {
	cfg: LoopGoalConfig;
	cfgPath: string;
	stateDir: string;
	goal: GoalController;
	loops: LoopScheduler;
	loopGoal: { get(): LoopGoalRecord | undefined; stop(reason: string): void; start(input: string, opts: { autonomous: boolean; maxIterations: number; budget: number | undefined }): { ok: true } | { ok: false; error: string } };
	sendVisible(text: string): void;
	sendVisibleTurn(text: string): void;
	/** False where no timer can start a turn (print mode, an ACP client): nothing scheduled would ever run. */
	canWake(): boolean;
	/** Move omp's own goal mode along with the gate; a no-op when none is running. */
	endNativeGoal(action: NativeGoalAction): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
	updateStatus(): void;
	branch(): readonly BranchEntryLike[];
	sessionId(): string;
	judgeUnavailable(): boolean;
	now(): number;
}

const GOAL_USAGE = [
	"Usage:",
	"  /loop-goal <condition> [--autonomous] [--max-iterations N] [--budget N]",
	"  /loop-goal status | report | stop | config",
	"",
	"  /loop-goal new <condition> [flags]   replace the current run",
	"  /loop-goal goal <condition>          only the stop gate, no loop",
	"  /loop-goal loop [interval] <prompt>  only the loop, no gate",
	"  /loop-goal pause | resume | clear    control the stop gate",
	"",
	"  /loop-goal [flags] -- <condition>    everything after -- is the condition, verbatim",
].join("\n");

/** Subcommands that take no argument: followed by more text, the word is just how a condition starts. */
const BARE_SUBCOMMANDS: Record<string, true> = { help: true, status: true, report: true, config: true, stop: true, clear: true, pause: true, resume: true };

/** Dispatch `/loop-goal ...`. Always returns text (the caller shows it). */
export async function handleLoopGoalCommand(args: string | undefined, ctx: CommandContext): Promise<string> {
	const raw = String(args ?? "").trim();
	if (!raw) return GOAL_USAGE;
	const [head] = raw.split(/\s+/);
	const tail = raw.slice(head.length).trim();
	const sub = head.toLowerCase();
	if (tail && BARE_SUBCOMMANDS[sub] === true) return await startCombined(ctx, raw, false);

	switch (sub) {
		case "help":
		case "-h":
		case "--help":
			return GOAL_USAGE;
		case "status":
			return statusReport({
				cfg: ctx.cfg,
				cfgPath: ctx.cfgPath,
				stateDir: ctx.stateDir,
				goal: ctx.goal.goal,
				loopGoal: ctx.loopGoal.get(),
				loops: ctx.loops.active,
				ticker: projectTicker(ctx.branch()),
				judgeUnavailable: ctx.judgeUnavailable(),
				sessionId: ctx.sessionId(),
				now: ctx.now(),
			});
		case "report":
			return runReport(
				{
					cfg: ctx.cfg,
					cfgPath: ctx.cfgPath,
					stateDir: ctx.stateDir,
					goal: ctx.goal.goal,
					loopGoal: ctx.loopGoal.get(),
					loops: ctx.loops.active,
					judgeUnavailable: ctx.judgeUnavailable(),
					sessionId: ctx.sessionId(),
					now: ctx.now(),
				},
				{ files: touchedFiles(ctx.branch()) },
			);
		case "config":
			return [`effective config (${ctx.cfgPath})`, JSON.stringify(ctx.cfg, null, 2), `state dir: ${ctx.stateDir}`].join("\n");
		case "stop":
			return stopEverything(ctx, "the user ran /loop-goal stop");
		case "clear":
			return clearGoal(ctx);
		case "pause":
			return pauseGoal(ctx);
		case "resume":
			return resumeGoal(ctx);
		case "goal":
			return await startGateOnly(ctx, tail);
		case "loop":
			return handleLoopCommand(tail, ctx);
		case "new":
			return await startCombined(ctx, tail, true);
		default:
			// One bare word is far more often a mistyped subcommand than a condition worth a run.
			if (!tail && !head.startsWith("-")) return `Unknown subcommand "${head}". To use it as the condition: /loop-goal -- ${head}\n\n${GOAL_USAGE}`;
			return await startCombined(ctx, raw, false);
	}
}

interface Flags {
	condition: string;
	autonomous: boolean;
	maxIterations?: number;
	budget?: number;
	errors: string[];
}

/** Split `--flag value` pairs out of the argument string; a lone `--` ends them and the rest is the condition as typed. */
export function parseFlags(input: string): Flags {
	const errors: string[] = [];
	let autonomous = false;
	let maxIterations: number | undefined;
	let budget: number | undefined;
	const words: string[] = [];
	const text = String(input ?? "");
	const end = /(?:^|\s)--(?=\s|$)/.exec(text);
	const literal = end ? text.slice(end.index + end[0].length).trim() : "";
	const tokens = (end ? text.slice(0, end.index) : text).split(/\s+/).filter(Boolean);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--autonomous") {
			autonomous = true;
			continue;
		}
		if (token === "--max-iterations" || token === "--max") {
			const value = tokens[++i];
			const n = Number(value);
			if (!Number.isFinite(n) || n < 1) errors.push(`--max-iterations needs a positive number (got ${value ?? "nothing"})`);
			else maxIterations = Math.round(n);
			continue;
		}
		if (token === "--budget") {
			const value = tokens[++i];
			const n = Number(value);
			if (!Number.isFinite(n) || n < 1) errors.push(`--budget needs a positive number (got ${value ?? "nothing"})`);
			else budget = Math.round(n);
			continue;
		}
		words.push(token);
	}
	if (literal) words.push(literal);
	return { condition: words.join(" ").trim(), autonomous, maxIterations, budget, errors };
}

async function startCombined(ctx: CommandContext, raw: string, force: boolean): Promise<string> {
	const flags = parseFlags(raw);
	if (flags.errors.length) return flags.errors.join("\n");
	const existing = ctx.loopGoal.get();
	if (existing && existing.phase === "running" && !force)
		return `A loop-goal run is already active (${existing.iteration}/${existing.maxIterations}, score ${existing.lastScore ?? "—"}/4).\nRun /loop-goal status, /loop-goal new <condition> to replace it, or /loop-goal stop.`;
	const autonomous = flags.autonomous || ctx.cfg.loop.autonomous;
	const started = await ctx.loopGoal.start(flags.condition, {
		autonomous,
		maxIterations: flags.maxIterations ?? ctx.cfg.loopGoal.maxIterations,
		budget: flags.budget,
	});
	if (!started.ok) return started.error;
	ctx.updateStatus();
	const goal = ctx.goal.goal;
	const parts = [`Loop goal started${autonomous ? " (autonomous: ticks carry the unattended-work rules)" : ""}.`];
	if (flags.budget) parts.push(`Token budget: ${flags.budget} (input, output and cache writes, counted from now)`);
	if (goal) parts.push(`Stop gate: ${goal.condition}`);
	parts.push(`Iteration cap: ${flags.maxIterations ?? ctx.cfg.loopGoal.maxIterations} · success at score ${ctx.cfg.loopGoal.successScore}/4`);
	parts.push("Working now; each turn is verified by the judge before the next one is scheduled.");
	return parts.join("\n");
}

async function startGateOnly(ctx: CommandContext, tail: string): Promise<string> {
	const flags = parseFlags(tail);
	if (flags.errors.length) return flags.errors.join("\n");
	const result = await ctx.goal.activate(flags.condition, { maxIterations: flags.maxIterations, budget: flags.budget });
	if (!result.ok) return result.error;
	// Arm and start working in the same turn: a gate nobody works against is pure friction.
	ctx.sendVisibleTurn(
		fill(
			"Goal set: {{condition}}\n\nA session-scoped stop gate is now active. Briefly acknowledge the goal, then immediately start working toward it — treat the condition itself as your directive and do not pause to ask the user what to do. The gate blocks stopping until the condition holds, and it clears itself once it does.",
			{ condition: result.goal.condition },
		),
	);
	return "";
}

function stopEverything(ctx: CommandContext, reason: string): string {
	const hadGoal = Boolean(ctx.goal.goal && ctx.goal.goal.status === "active");
	ctx.loops.stopAll(reason);
	ctx.loopGoal.stop(reason);
	if (hadGoal) {
		ctx.goal.clear();
		ctx.endNativeGoal("drop");
	}
	ctx.updateStatus();
	return "Stopped: the loop schedule, loop-goal run and stop gate are all cleared.";
}

function clearGoal(ctx: CommandContext): string {
	const goal = ctx.goal.clear();
	if (!goal) return "No goal is set in this session.";
	ctx.endNativeGoal("drop");
	ctx.updateStatus();
	ctx.sendVisible("Goal cleared.");
	return "";
}

function pauseGoal(ctx: CommandContext): string {
	const goal = ctx.goal.pause();
	if (!goal) return "No goal is set in this session.";
	ctx.endNativeGoal("pause");
	ctx.updateStatus();
	return "Goal paused: the stop gate no longer blocks finishing.";
}

function resumeGoal(ctx: CommandContext): string {
	const goal = ctx.goal.resume();
	if (!goal) return ctx.goal.goal ? `Goal is ${ctx.goal.goal.status}, not paused.` : "No goal is set in this session.";
	ctx.endNativeGoal("resume");
	ctx.updateStatus();
	// Resuming means working again: unlike a status line, this one starts a turn.
	ctx.sendVisibleTurn("Goal resumed.");
	return "";
}

/** `/loop [interval] <prompt>` — Claude's loop, independent of any stop gate. */
export async function handleLoopCommand(args: string | undefined, ctx: CommandContext): Promise<string> {
	const raw = String(args ?? "").trim();
	if (!raw) return [
		"Usage: /loop [interval] <prompt>",
		"",
		"  5m /babysit-prs              every 5 minutes",
		"  check the deploy every 20m   every 20 minutes",
		"  check the deploy             self-paced: the model picks the delay",
		"  /loop stop | list | status",
	].join("\n");
	// `stop`, `list` and `status` are subcommands only on their own: "stop the server when idle" is a prompt.
	const sub = /\s/.test(raw) ? "" : raw.toLowerCase();
	if (sub === "stop") {
		if (!ctx.loops.active.length) return "No loop is scheduled in this session.";
		ctx.loops.stopAll("the user ran /loop stop");
		return "All loops stopped.";
	}
	if (sub === "list" || sub === "status") {
		const loops = ctx.loops.active;
		if (!loops.length) return "No loop is scheduled in this session.";
		return loops
			.map((loop: LoopRecord) => `${loop.id} · ${loop.kind} · ${loop.cadence} · next ${loop.nextFireAt ? humanDelta(loop.nextFireAt - ctx.now()) : "after this turn"} · ${truncate(loop.prompt, 80)}`)
			.join("\n");
	}
	const parsed = parseLoop(raw);
	if (!parsed) return "Usage: /loop [interval] <prompt>";
	// A loop that cannot be woken would run once and then sit there claiming to be scheduled. Run
	// the prompt once and say so; the model is told too, since some hosts show only its reply.
	if (!ctx.canWake()) {
		ctx.sendVisibleTurn(`${parsed.prompt}\n\n(This was asked for as a repeating loop, but this session cannot be woken on a schedule: it runs once and will not repeat. Say so in your reply.)`);
		return "This session cannot be woken on a schedule: the prompt runs once and no loop was started.";
	}
	const started = ctx.loops.start(parsed, { autonomous: ctx.cfg.loop.autonomous });
	if (!started.ok) return started.error;
	const lines = [`Loop started: ${parsed.cron ? `${parsed.cadence} (cron ${parsed.cron})` : "self-paced"}`];
	if (parsed.roundNote) lines.push(`Note: ${parsed.roundNote}`);
	lines.push(parsed.cron ? `Runs now, then on the cron grid. Auto-expires after ${ctx.cfg.loop.expiryDays} days; stop with /loop stop.` : "Ran now. The model schedules the next wakeup; stop with /loop stop.");
	return lines.join("\n");
}
