// Shared wire/storage types for the loop-goal extension.
// Pure module: no host imports, safe to unit-test outside omp.

// ── judge wire (System One contract, `omp auth-gateway stdio` /v1/systemone) ─────────────────

export interface RecentMessage {
	role: string;
	content: string;
}

/** The bounded `state` object the judge sees. */
export interface JudgeState {
	system: string;
	original_task: string;
	current_task: string;
	recent_messages: RecentMessage[];
	message_count: number;
	tool_count: number;
	context_is_excerpt: boolean;
	/** Extra structured facts (todos, scores, iteration counters) rendered as JSON text. */
	facts?: string;
}

/** Boolean-ish question: omp's judge API calls this `noul` (a yes/no coefficient). */
export interface QuestionBool {
	type: "noul";
	instructions: string;
	criteria: { true: string; false: string };
}

export interface QuestionScore {
	type: "score";
	instructions: string;
	/** Ordered levels. The gateway rejects a score question whose criteria is a map. */
	criteria: Array<{ level: number; description: string }>;
}

export type Question = QuestionBool | QuestionScore;
export type Questions = Record<string, Question>;

export interface JudgeAnswerBool {
	type: "noul";
	/** Probability of `true`, 0..1. */
	noul: number;
	confidence: number;
}

export interface JudgeAnswerScore {
	type: "score";
	/** The judge's raw score; its scale varies (normalized 0..1 or the raw level). */
	score: number;
	confidence: number;
	/** Per-level distribution keyed by level, when the judge shipped one. */
	probabilities?: Record<string, number>;
}

export type JudgeAnswer = JudgeAnswerBool | JudgeAnswerScore;

export interface JudgeResponse {
	answers: Record<string, JudgeAnswer>;
	model?: string;
}

// ── extension state ─────────────────────────────────────────────────────────────────────────

export type GoalStatus = "active" | "paused" | "met" | "impossible" | "capped" | "cleared";

export interface GoalRecord {
	id: string;
	condition: string;
	status: GoalStatus;
	createdAt: number;
	updatedAt: number;
	lastReason: string;
	iterations: number;
	maxIterations: number;
	/** Judge calls that failed (timeout/transport); used for "unavailable" backoff. */
	judgeErrors: number;
}

export type LoopKind = "fixed" | "dynamic";

export interface LoopRecord {
	id: string;
	kind: LoopKind;
	/** Cron expression for fixed loops; empty for dynamic. */
	cron: string;
	/** Human cadence, e.g. every 5 minutes. */
	cadence: string;
	prompt: string;
	/** Repeat until stopped (fixed = recurring cron rows, dynamic = re-armed wakeups). */
	recurring: boolean;
	createdAt: number;
	nextFireAt: number;
	expiresAt: number;
	sessionId: string;
	cwd: string;
	autonomous: boolean;
	/** Consecutive `noop: true` wakeups, for UI collapsing. */
	noopStreak: number;
	/** Ticks fired so far. */
	ticks: number;
	/** Pending wakeup delay for dynamic loops (seconds). */
	delaySeconds: number;
	/** Reason the model gave for its chosen delay. */
	delayReason: string;
	/** True while the armed wakeup is one the model chose, not a default the extension armed. */
	pacedByModel?: boolean;
	/** `Loop stopped` bookkeeping. */
	stoppedAt?: number;
	stopReason?: string;
}

export type LoopGoalPhase = "running" | "succeeded" | "exhausted" | "stalled" | "stopped";

export interface LoopGoalRecord {
	id: string;
	condition: string;
	createdAt: number;
	updatedAt: number;
	phase: LoopGoalPhase;
	iteration: number;
	maxIterations: number;
	successScore: number;
	/** Last strong-result score, 0..4. */
	lastScore: number | null;
	lastReason: string;
	/** Tool traffic seen at the last verification; a turn that adds none did no work. */
	lastActivity?: number;
	/** Consecutive verified turns with no score gain and no new tool activity. */
	stalledTicks: number;
	escalations: number;
	autonomous: boolean;
	/** Tokens the run may spend (input, output and cache writes; cache reads are not counted). */
	tokenBudget: number | null;
	/** The session's spend when the run started; the budget counts from here. */
	tokenBase?: number;
	stopReason: string;
}

export interface TickerItem {
	content: string;
	/** Stable identity: phase name + content. */
	key: string;
	/** Consecutive ticks the judge said "done"; flips the status at the debounce value. */
	doneStreak: number;
	/** Consecutive ticks the judge said "not done". */
	notDoneStreak: number;
	/** What the judge marked last, before debounce. */
	lastJudged: boolean;
	evidence: string;
}

export interface TickerRecord {
	updatedAt: number;
	items: Record<string, TickerItem>;
}

export interface DecisionRecord {
	v: 1;
	ts: number;
	kind: "goal-gate" | "goal-impossible" | "judge-error";
	sessionId: string;
	goalId: string | null;
	loopId: string | null;
	judgeModel: string | null;
	verdict: string;
	reason: string;
	latencyMs: number;
	iteration: number;
}

// ── Claude-parity `/loop` parsing ───────────────────────────────────────────────────────────

export interface ParsedLoop {
	/** `5m`, `2h`, `every 20m` → normalized points; empty for dynamic mode. */
	interval: string;
	cron: string;
	cadence: string;
	/** The prompt after the interval/`every` clause is stripped. */
	prompt: string;
	rounded: boolean;
	roundNote: string;
}
