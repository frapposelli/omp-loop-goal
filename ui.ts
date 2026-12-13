// Status-line chip, message rendering and text reports. Pure formatting over plain data.

import type { LoopGoalConfig } from "./config.ts";
import type { GoalRecord, LoopGoalRecord, LoopRecord, TickerRecord } from "./types.ts";

export interface ChipState {
	goal?: { iterations: number; max: number; status: string };
	loop?: { nextFireAt: number; cadence: string; ticks: number };
	loopGoal?: { iteration: number; max: number; score: number | null; phase: string };
	ticker?: { confirmed: number; open: number };
	now: number;
}

const glyph = "◈";

/** One compact status-line segment; `undefined` when nothing is active. */
export function renderChip(state: ChipState): string | undefined {
	const parts: string[] = [];
	if (state.loopGoal) {
		const lg = state.loopGoal;
		parts.push(`${glyph} loop-goal ${lg.iteration}/${lg.max}${lg.score === null ? "" : ` · ${lg.score}/4`}${lg.phase === "running" ? "" : ` · ${lg.phase}`}`);
	}
	if (state.goal) parts.push(`${glyph} goal ${state.goal.iterations}/${state.goal.max}${state.goal.status === "active" ? "" : ` · ${state.goal.status}`}`);
	if (state.loop) {
		const wait = state.loop.nextFireAt > 0 ? humanDelta(state.loop.nextFireAt - state.now) : "next turn";
		parts.push(`${glyph} loop ${state.loop.cadence} · ${wait}`);
	}
	if (state.ticker && state.ticker.confirmed > 0) parts.push(`${glyph} ${state.ticker.confirmed} done`);
	return parts.length ? parts.join("  ") : undefined;
}

/** `in 4m`, `in 2h`, `now`. */
export function humanDelta(ms: number): string {
	if (ms <= 0) return "now";
	const s = Math.round(ms / 1000);
	if (s < 90) return `in ${s}s`;
	const m = Math.round(s / 60);
	if (m < 90) return `in ${m}m`;
	const h = Math.round(m / 60);
	if (h < 48) return `in ${h}h`;
	return `in ${Math.round(h / 24)}d`;
}

export function formatClock(epochMs: number): string {
	if (!epochMs) return "—";
	const d = new Date(epochMs);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface ReportInput {
	cfg: LoopGoalConfig;
	cfgPath: string;
	stateDir: string;
	goal?: GoalRecord;
	loopGoal?: LoopGoalRecord;
	loops: LoopRecord[];
	ticker?: TickerRecord;
	judgeUnavailable: boolean;
	sessionId: string;
	now: number;
}

/** `/loop-goal status` text. */
export function statusReport(input: ReportInput): string {
	const lines: string[] = [];
	lines.push(`loop-goal · judge ${input.cfg.judge.model.join(", ")}${input.judgeUnavailable ? " (unavailable)" : ""}`);
	lines.push(`config ${input.cfgPath}`);
	lines.push(`state  ${input.stateDir}`);

	const goal = input.goal;
	if (!goal || goal.status === "cleared") lines.push("\ngoal: none active");
	else {
		lines.push("");
		lines.push(`goal ${goal.status}: ${goal.condition}`);
		lines.push(`  iterations ${goal.iterations}/${goal.maxIterations} · judge errors ${goal.judgeErrors}`);
		if (goal.lastReason) lines.push(`  last judge: ${goal.lastReason}`);
	}

	if (input.loopGoal) {
		const lg = input.loopGoal;
		lines.push("");
		lines.push(`loop-goal ${lg.phase}: ${lg.condition}`);
		lines.push(`  iteration ${lg.iteration}/${lg.maxIterations} · score ${lg.lastScore ?? "—"}/4 · escalations ${lg.escalations}`);
		if (lg.lastReason) lines.push(`  verifier: ${lg.lastReason}`);
		if (lg.stopReason) lines.push(`  stop reason: ${lg.stopReason}`);
	}

	if (!input.loops.length) lines.push("\nloops: none scheduled");
	else {
		lines.push("");
		lines.push(`loops (${input.loops.length}):`);
		for (const loop of input.loops) {
			const next = loop.nextFireAt ? `${formatClock(loop.nextFireAt)} (${humanDelta(loop.nextFireAt - input.now)})` : "after this turn";
			lines.push(`  ${loop.id} · ${loop.kind} · ${loop.cadence} · next ${next} · ${loop.ticks} tick(s)${loop.noopStreak ? ` · ${loop.noopStreak} quiet` : ""}`);
			lines.push(`    prompt: ${truncate(loop.prompt, 120)}`);
		}
	}

	const items = Object.values(input.ticker?.items ?? {});
	if (items.length) {
		const done = items.filter((i) => i.doneStreak >= input.cfg.ticker.debounceTicks).length;
		lines.push("");
		lines.push(`ticker: ${done}/${items.length} item(s) judged done`);
		for (const item of items.slice(-10)) lines.push(`  ${item.doneStreak >= input.cfg.ticker.debounceTicks ? "[x]" : "[ ]"} ${truncate(item.content, 90)} (${item.evidence})`);
	}
	lines.push("");
	lines.push(`session ${input.sessionId}`);
	return lines.join("\n");
}

/** `/loop-goal report` text: the last run's shape. */
export function runReport(input: ReportInput, extra: { files: string[] }): string {
	const lg = input.loopGoal;
	const lines: string[] = [];
	if (!lg) return "No loop-goal run recorded in this session.";
	lines.push(`loop-goal ${lg.phase} · ${lg.iteration} iteration(s) · ${lg.escalations} escalation(s)`);
	lines.push(`condition: ${lg.condition}`);
	lines.push(`final score: ${lg.lastScore ?? "—"}/4 (needs ${lg.successScore})`);
	lines.push(`verifier: ${lg.lastReason || "—"}`);
	if (lg.stopReason) lines.push(`stop reason: ${lg.stopReason}`);
	if (extra.files.length) {
		lines.push(`files touched (${extra.files.length}):`);
		for (const file of extra.files.slice(0, 25)) lines.push(`  ${file}`);
	}
	return lines.join("\n");
}

export function truncate(text: string, max: number): string {
	const t = String(text ?? "").replace(/\s+/g, " ").trim();
	return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1))}…`;
}
