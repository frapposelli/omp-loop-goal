import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord } from "./textutil.ts";

export interface LoopGoalConfig {
	enabled: boolean;
	judge: {
		/** Ordered selectors: `provider/id` or `@role` (e.g. `@judge`). */
		model: string[];
		timeoutMs: number;
		maxStateChars: number;
		/** Below this probability a `noul` answer counts as false. */
		boolThreshold: number;
	};
	goal: {
		maxIterations: number;
		conditionCharCap: number;
		/** A broken judge must never trap the user: allow the stop instead. */
		failOpenOnJudgeError: boolean;
		/** Consecutive judge failures before the gate disables itself with a warning. */
		disableAfterJudgeErrors: number;
		/** Whether to drive omp's native goal mode alongside the extension gate. */
		useNativeGoal: boolean;
	};
	loop: {
		defaultDelaySeconds: number;
		minDelaySeconds: number;
		maxDelaySeconds: number;
		maxJobs: number;
		expiryDays: number;
		autonomous: boolean;
		/** A tick with no agent_end within this window is treated as lost. */
		stallMinutes: number;
	};
	loopGoal: {
		maxIterations: number;
		successScore: number;
		escalateAfterStalledTicks: number;
		tiers: string[];
	};
	ticker: {
		enabled: boolean;
		debounceTicks: number;
		maxMessages: number;
	};
	logging: {
		decisions: boolean;
	};
}

export const DEFAULT_CONFIG: LoopGoalConfig = {
	enabled: true,
	judge: { model: ["@judge"], timeoutMs: 30_000, maxStateChars: 24_000, boolThreshold: 0.5 },
	goal: { maxIterations: 25, conditionCharCap: 4000, failOpenOnJudgeError: true, disableAfterJudgeErrors: 3, useNativeGoal: true },
	loop: {
		defaultDelaySeconds: 1200,
		minDelaySeconds: 60,
		maxDelaySeconds: 3600,
		maxJobs: 50,
		expiryDays: 30,
		autonomous: false,
		stallMinutes: 30,
	},
	loopGoal: { maxIterations: 30, successScore: 3, escalateAfterStalledTicks: 3, tiers: [] },
	ticker: { enabled: true, debounceTicks: 2, maxMessages: 40 },
	logging: { decisions: true },
};

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.OMP_LOOP_GOAL_CONFIG || path.join(os.homedir(), ".config", "omp-loop-goal", "config.json");
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.OMP_LOOP_GOAL_STATE || path.join(os.homedir(), ".local", "state", "omp-loop-goal");
}

/** Deep-merge a user document over the defaults. Arrays replace wholesale. */
export function deepMerge<T>(base: T, over: unknown): T {
	if (!isRecord(over) || !isRecord(base)) return (over === undefined ? base : (over as T));
	const out: Record<string, unknown> = { ...(base as unknown as Record<string, unknown>) };
	for (const [k, v] of Object.entries(over)) {
		const prev = out[k];
		out[k] = isRecord(prev) && isRecord(v) ? deepMerge(prev, v) : v;
	}
	return out as T;
}

const clampNum = (v: unknown, def: number, min: number, max: number): number => {
	const n = typeof v === "number" && Number.isFinite(v) ? v : def;
	return Math.min(max, Math.max(min, Math.round(n)));
};

/** Validate a merged config; returns the cleaned config plus human-readable warnings. */
export function validateConfig(raw: LoopGoalConfig): { config: LoopGoalConfig; warnings: string[] } {
	const warnings: string[] = [];
	const d = DEFAULT_CONFIG;
	const c: LoopGoalConfig = {
		enabled: raw.enabled !== false,
		judge: {
			model: Array.isArray(raw.judge?.model) && raw.judge.model.length && raw.judge.model.every((m) => typeof m === "string" && m.trim())
				? raw.judge.model.map((m) => m.trim())
				: (warnings.push("judge.model must be a non-empty array of model selectors; using defaults"), d.judge.model.slice()),
			timeoutMs: clampNum(raw.judge?.timeoutMs, d.judge.timeoutMs, 1000, 300_000),
			maxStateChars: clampNum(raw.judge?.maxStateChars, d.judge.maxStateChars, 2000, 400_000),
			boolThreshold: (() => {
				const v = typeof raw.judge?.boolThreshold === "number" ? raw.judge.boolThreshold : d.judge.boolThreshold;
				return Number.isFinite(v) && v > 0 && v < 1 ? v : d.judge.boolThreshold;
			})(),
		},
		goal: {
			maxIterations: clampNum(raw.goal?.maxIterations, d.goal.maxIterations, 1, 500),
			conditionCharCap: clampNum(raw.goal?.conditionCharCap, d.goal.conditionCharCap, 40, 100_000),
			failOpenOnJudgeError: raw.goal?.failOpenOnJudgeError !== false,
			disableAfterJudgeErrors: clampNum(raw.goal?.disableAfterJudgeErrors, d.goal.disableAfterJudgeErrors, 1, 100),
			useNativeGoal: raw.goal?.useNativeGoal !== false,
		},
		loop: {
			defaultDelaySeconds: clampNum(raw.loop?.defaultDelaySeconds, d.loop.defaultDelaySeconds, 60, 86_400),
			minDelaySeconds: clampNum(raw.loop?.minDelaySeconds, d.loop.minDelaySeconds, 10, 3600),
			maxDelaySeconds: clampNum(raw.loop?.maxDelaySeconds, d.loop.maxDelaySeconds, 60, 86_400),
			maxJobs: clampNum(raw.loop?.maxJobs, d.loop.maxJobs, 1, 500),
			expiryDays: clampNum(raw.loop?.expiryDays, d.loop.expiryDays, 1, 365),
			autonomous: raw.loop?.autonomous === true,
			stallMinutes: clampNum(raw.loop?.stallMinutes, d.loop.stallMinutes, 1, 1440),
		},
		loopGoal: {
			maxIterations: clampNum(raw.loopGoal?.maxIterations, d.loopGoal.maxIterations, 1, 500),
			successScore: clampNum(raw.loopGoal?.successScore, d.loopGoal.successScore, 0, 4),
			escalateAfterStalledTicks: clampNum(raw.loopGoal?.escalateAfterStalledTicks, d.loopGoal.escalateAfterStalledTicks, 1, 50),
			tiers: Array.isArray(raw.loopGoal?.tiers) ? raw.loopGoal.tiers.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim()) : [],
		},
		ticker: {
			enabled: raw.ticker?.enabled !== false,
			debounceTicks: clampNum(raw.ticker?.debounceTicks, d.ticker.debounceTicks, 1, 20),
			maxMessages: clampNum(raw.ticker?.maxMessages, d.ticker.maxMessages, 4, 400),
		},
		logging: { decisions: raw.logging?.decisions !== false },
	};
	if (c.loop.minDelaySeconds > c.loop.maxDelaySeconds) {
		warnings.push("loop.minDelaySeconds exceeds loop.maxDelaySeconds; clamping min to max");
		c.loop.minDelaySeconds = c.loop.maxDelaySeconds;
	}
	if (c.loop.defaultDelaySeconds < c.loop.minDelaySeconds || c.loop.defaultDelaySeconds > c.loop.maxDelaySeconds) {
		warnings.push("loop.defaultDelaySeconds out of range; clamping");
		c.loop.defaultDelaySeconds = Math.min(c.loop.maxDelaySeconds, Math.max(c.loop.minDelaySeconds, c.loop.defaultDelaySeconds));
	}
	return { config: c, warnings };
}

/** Read the user document; a missing file is not an error, a broken one is a warning. */
export function readUserConfig(file: string): { doc: Record<string, unknown>; warning?: string } {
	try {
		const text = fs.readFileSync(file, "utf8");
		const parsed: unknown = JSON.parse(text);
		if (!isRecord(parsed)) return { doc: {}, warning: `${file}: expected a JSON object; using defaults` };
		return { doc: parsed };
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { doc: {} };
		return { doc: {}, warning: `${file}: ${(err as Error).message}; using defaults` };
	}
}

export interface LoadedConfig {
	config: LoopGoalConfig;
	warnings: string[];
	path: string;
	stateDir: string;
	disabled: boolean;
}

export function loadConfig(file: string = configPath(), env: NodeJS.ProcessEnv = process.env): LoadedConfig {
	const { doc, warning } = readUserConfig(file);
	const merged = validateConfig(deepMerge(DEFAULT_CONFIG, doc));
	const warnings = warning ? [warning, ...merged.warnings] : merged.warnings;
	// Same kill switch shape as the autorouter: env beats file.
	const disabled = env.OMP_LOOP_GOAL_DISABLED === "1";
	return {
		config: disabled ? { ...merged.config, enabled: false } : merged.config,
		warnings,
		path: file,
		stateDir: stateDir(env),
		disabled,
	};
}
