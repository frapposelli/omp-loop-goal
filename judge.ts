// Judge transport and question builders: wraps `omp auth-gateway stdio` (/v1/systemone).
// Pure module apart from the gateway child process; the transport is injectable for tests.

import type { GatewayTransport } from "./gateway.ts";
import { GatewayUnavailableError } from "./gateway.ts";
import { JUDGE_STATE_PREAMBLE, Q } from "./prompts.ts";
import { isRecord } from "./textutil.ts";
import type { JudgeAnswer, JudgeResponse, JudgeState, Question, Questions } from "./types.ts";

/** How long the gateway is skipped after it could not answer at all (no judge, no credential). */
export const JUDGE_BACKOFF_MS = 5 * 60_000;

export class JudgeError extends Error {
	constructor(
		/** `unavailable`/`config` mean no judge can answer at all; `timeout`/`http`/`invalid` are per-call. */
		readonly code: "http" | "invalid" | "timeout" | "config" | "unavailable",
		message: string,
		readonly status?: number,
		/** Set when the call was skipped inside a backoff window: the same outage, not a new failure. */
		readonly retryAt?: number,
	) {
		super(message);
		this.name = "JudgeError";
	}
}

export interface JudgeOptions {
	/** Ordered selectors, joined for the gateway (`@judge` or `provider/id`). */
	model: string[];
	timeoutMs: number;
}

export interface JudgeResult {
	answers: Record<string, JudgeAnswer>;
	model?: string;
	latencyMs: number;
}

/** The judge client: one request per call, single-flight per (selector, state, questions). */
export class JudgeClient {
	private backoffUntil = 0;
	private backoffReason = "";

	constructor(
		private readonly gateway: GatewayTransport,
		private readonly now: () => number = Date.now,
	) {}


	close(): void {
		try {
			this.gateway.close();
		} catch {
			// Closing a dead child must never throw into a shutdown path.
		}
	}

	/** Ask one or more questions about one state. */
	async ask(state: JudgeState, questions: Questions, opts: JudgeOptions, signal?: AbortSignal): Promise<JudgeResult> {
		const left = this.backoffUntil - this.now();
		if (left > 0) throw new JudgeError("unavailable", `${this.backoffReason} (retry in ${Math.ceil(left / 1000)}s)`, undefined, this.backoffUntil);
		const started = this.now();
		const body = {
			model: opts.model.join(","),
			state: {
				system: state.system || JUDGE_STATE_PREAMBLE,
				original_task: state.original_task,
				current_task: state.current_task,
				recent_messages: state.recent_messages,
				message_count: state.message_count,
				tool_count: state.tool_count,
				context_is_excerpt: state.context_is_excerpt,
				facts: state.facts,
			},
			questions,
		};
		let res: { status: number; body: unknown };
		try {
			res = await this.gateway.request("/v1/systemone", body, { timeoutMs: opts.timeoutMs, signal });
		} catch (err) {
			if (err instanceof GatewayUnavailableError) throw this.backOff(new JudgeError("unavailable", err.message));
			if (signal?.aborted) throw err;
			throw new JudgeError("timeout", `judge timed out after ${opts.timeoutMs}ms`);
		}
		if (res.status !== 200) {
			const error = isRecord(res.body) && isRecord(res.body.error) ? res.body.error : undefined;
			const message = `judge ${opts.model.join(",")}: ${typeof error?.message === "string" ? error.message : `HTTP ${res.status}`}`;
			// No credential, no matching judge: this backend cannot answer at all for a while.
			if (res.status === 401 || res.status === 403 || res.status === 404) throw this.backOff(new JudgeError("config", message, res.status));
			throw new JudgeError("http", message, res.status);
		}
		const parsed = parseJudgeResponse(res.body, questions);
		return { ...parsed, latencyMs: this.now() - started };
	}

	/** Boolean-ish answer; `true` when the judge's probability clears the threshold. */
	async judgeBool(
		state: JudgeState,
		name: string,
		question: Question,
		opts: JudgeOptions & { threshold: number },
		signal?: AbortSignal,
	): Promise<{ value: boolean; probability: number; confidence: number; model?: string; latencyMs: number }> {
		const res = await this.ask(state, { [name]: question }, opts, signal);
		const answer = res.answers[name];
		if (!answer || answer.type !== "noul") throw new JudgeError("invalid", `judge returned no boolean answer for "${name}"`);
		return {
			value: answer.noul >= opts.threshold,
			probability: answer.noul,
			confidence: answer.confidence,
			model: res.model,
			latencyMs: res.latencyMs,
		};
	}

	async judgeChoice(
		state: JudgeState,
		name: string,
		question: Question,
		opts: JudgeOptions,
		signal?: AbortSignal,
	): Promise<{ choice: string; confidence: number; model?: string; latencyMs: number }> {
		const res = await this.ask(state, { [name]: question }, opts, signal);
		const answer = res.answers[name];
		if (!answer || answer.type !== "choice") throw new JudgeError("invalid", `judge returned no choice answer for "${name}"`);
		return { choice: answer.choice, confidence: answer.confidence, model: res.model, latencyMs: res.latencyMs };
	}

	/** Score answer normalized to the question's own 0..N level ladder. */
	async judgeScore(
		state: JudgeState,
		name: string,
		question: Question,
		opts: JudgeOptions,
		signal?: AbortSignal,
	): Promise<{ score: number; confidence: number; model?: string; latencyMs: number }> {
		const res = await this.ask(state, { [name]: question }, opts, signal);
		const answer = res.answers[name];
		if (!answer || answer.type !== "score") throw new JudgeError("invalid", `judge returned no score answer for "${name}"`);
		const levels = question.type === "score" ? question.criteria.length : 5;
		const maxLevel = Math.max(0, levels - 1);
		return {
			score: levelFromScore(answer.score, answer.probabilities, maxLevel),
			confidence: answer.confidence,
			model: res.model,
			latencyMs: res.latencyMs,
		};
	}

	/** Several independent questions about one state, in one request. */
	async judgeBatch(
		state: JudgeState,
		questions: Questions,
		opts: JudgeOptions,
		signal?: AbortSignal,
	): Promise<{ answers: Record<string, JudgeAnswer>; model?: string; latencyMs: number }> {
		const res = await this.ask(state, questions, opts, signal);
		const missing = Object.keys(questions).filter((k) => res.answers[k] === undefined);
		if (missing.length === Object.keys(questions).length) throw new JudgeError("invalid", `judge answered none of: ${missing.join(", ")}`);
		return res;
	}

	private backOff(err: JudgeError): JudgeError {
		this.backoffUntil = this.now() + JUDGE_BACKOFF_MS;
		this.backoffReason = err.message;
		this.close();
		return err;
	}
}

/**
 * The judge's own scale varies between calls: sometimes normalized 0..1, sometimes the raw
 * level. Its per-level distribution is the reliable signal, so prefer its expectation.
 */
export function levelFromScore(score: number, probabilities: Record<string, number> | undefined, maxLevel: number): number {
	if (probabilities) {
		let expected = 0;
		let mass = 0;
		for (const [key, p] of Object.entries(probabilities)) {
			const level = Number(key);
			if (!Number.isFinite(level) || level > maxLevel) continue;
			expected += level * p;
			mass += p;
		}
		if (mass > 0) return Math.min(maxLevel, Math.max(0, Math.round(expected / mass)));
	}
	if (score <= 1) return Math.round(Math.min(1, Math.max(0, score)) * maxLevel);
	return Math.round(Math.min(maxLevel, Math.max(0, score)));
}

const isProb = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Per-level probabilities, when the judge shipped a distribution keyed by level. */
function scoreProbabilities(raw: unknown): Record<string, number> | undefined {
	if (!isRecord(raw)) return undefined;
	const out: Record<string, number> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!isProb(value) || !/^\d+$/.test(key)) return undefined;
		out[key] = value;
	}
	return Object.keys(out).length ? out : undefined;
}

/** Validate the System One answer envelope; unknown or malformed answers are dropped. */
export function parseJudgeResponse(payload: unknown, questions: Questions): JudgeResponse {
	if (!isRecord(payload) || !isRecord(payload.answers)) throw new JudgeError("invalid", "judge response has no answers object");
	const answers: Record<string, JudgeAnswer> = {};
	for (const [id, question] of Object.entries(questions)) {
		const raw = payload.answers[id];
		if (!isRecord(raw)) continue;
		if (question.type === "noul" && isProb(raw.noul)) {
			answers[id] = { type: "noul", noul: raw.noul, confidence: isProb(raw.confidence) ? raw.confidence : raw.noul };
		} else if (question.type === "choice" && typeof raw.choice === "string" && raw.choice in question.criteria) {
			answers[id] = { type: "choice", choice: raw.choice, confidence: isProb(raw.confidence) ? raw.confidence : 0.5 };
		} else if (question.type === "score" && isFiniteNumber(raw.score)) {
			answers[id] = {
				type: "score",
				score: raw.score,
				confidence: isProb(raw.confidence) ? raw.confidence : 0.5,
				probabilities: scoreProbabilities(raw.probabilities),
			};
		}
	}
	if (Object.keys(answers).length === 0) throw new JudgeError("invalid", "judge response contained no usable answer");
	return { answers, model: typeof payload.model === "string" ? payload.model : undefined };
}

export { Q };
