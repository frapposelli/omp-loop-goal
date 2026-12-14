// Self-contained test runner (no deps). Run with:
//   BUN_BE_BUN=1 omp test/run.ts
// Every test is offline: the judge transport and the host `pi` object are injected seams.

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG, configPath, deepMerge, loadConfig, stateDir, validateConfig, type LoopGoalConfig } from "../config.ts";
import { registerLoopGoal } from "../index.ts";
import { handleLoopCommand, handleLoopGoalCommand, parseFlags, type CommandContext } from "../commands.ts";
import { GoalController, buildGoalState, checkCondition, displayLength, type GoalHost } from "../goal.ts";
import type { GatewayResponse, GatewayTransport } from "../gateway.ts";
import { GatewayUnavailableError } from "../gateway.ts";
import { JUDGE_BACKOFF_MS, TRANSPORT_BACKOFF_MS, JudgeClient, JudgeError, levelFromScore, parseJudgeResponse } from "../judge.ts";
import { KEEPALIVE_MAX_BLOCKS, MAX_TIMER_MS, LoopScheduler, compileCron, cronMatches, cronOf, nextCronFire, parseLoop, type LoopHost } from "../loop.ts";
import { LoopGoalRun, type LoopGoalHost } from "../loopgoal.ts";
import {
	AUTONOMOUS_PREAMBLE,
	AUTONOMOUS_TICK,
	GOAL_ARM_INSTRUCTION,
	GOAL_GATE_QUESTION,
	LOOP_GOAL_SENTINEL,
	LOOP_GOAL_TICK,
	Q,
	STRONG_RESULT_QUESTION,
	TICKER_QUESTION,
	buildObjective,
	fill,
	goalGateQuestion,
	goalImpossibleQuestion,
	isSentinel,
	strongResultQuestion,
} from "../prompts.ts";
import { FINAL_REPORT_DELIVERED_ENTRY, FINAL_REPORT_ENTRY, projectGoal, projectLoopGoal, projectTodos, openTodoItems, readTranscript, tokensSpent, touchedFiles, undeliveredFinalReport, GOAL_ENTRY, type BranchEntryLike } from "../state.ts";
import { runTicker, tickerCommitPrompt, TICKER_QUESTION_PREFIX } from "../ticker.ts";
import { humanDelta, renderChip, statusReport } from "../ui.ts";
import type { JudgeAnswer, JudgeState, LoopGoalRecord, LoopRecord, Questions, TickerRecord } from "../types.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loop-goal-test-"));
process.env.OMP_LOOP_GOAL_STATE = path.join(tmp, "state");
process.env.OMP_LOOP_GOAL_CONFIG = path.join(tmp, "config.json");

const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

const cfgWith = (over: unknown): LoopGoalConfig => validateConfig(deepMerge(structuredClone(DEFAULT_CONFIG), over)).config;

// ── fakes ───────────────────────────────────────────────────────────────────────────────────

interface FakeGateway extends GatewayTransport {
	requests: Array<{ body: unknown }>;
	respond(body: unknown, status?: number): void;
	fail(error: Error): void;
}

function fakeGateway(): FakeGateway {
	const pending: Array<{ body: unknown; resolve: (r: GatewayResponse) => void; reject: (e: Error) => void }> = [];
	const gw: FakeGateway = {
		requests: [],
		request(_path, body, opts) {
			gw.requests.push({ body });
			const { promise, resolve, reject } = Promise.withResolvers<GatewayResponse>();
			pending.push({ body, resolve, reject });
			// Emulate the real transport's deadline: an unanswered request rejects when it expires.
			if (opts.timeoutMs > 0 && opts.timeoutMs <= 50)
				setTimeout(() => {
					const index = pending.findIndex((p) => p.resolve === resolve);
					if (index >= 0) {
						pending.splice(index, 1);
						reject(new Error("request deadline exceeded"));
					}
				}, opts.timeoutMs).unref?.();
			return promise;
		},
		close() {},
		respond(body, status = 200) {
			const next = pending.shift();
			if (!next) throw new Error("no pending judge request");
			next.resolve({ status, body });
		},
		fail(error) {
			const next = pending.shift();
			if (!next) throw new Error("no pending judge request");
			next.reject(error);
		},
	};
	return gw;
}

/** Let the gateway's queued request reach the fake transport. */
const flush = () => new Promise((r) => setTimeout(r, 0));

function answers(map: Record<string, JudgeAnswer>, model = "fake-judge") {
	return { model, answers: map };
}

const boolAnswer = (p: number): JudgeAnswer => ({ type: "noul", noul: p, confidence: Math.max(p, 1 - p) });
const scoreAnswer = (p: number): JudgeAnswer => ({ type: "score", score: p, confidence: 0.9 });
/** A run's one verification request: the score (0..1 of the 0–4 ladder) and the gate's probability. */
const verified = (score: number, gate = 0.05) => answers({ [Q.score]: scoreAnswer(score), [Q.gate]: boolAnswer(gate) });

function fakeGoalHost() {
	/** `native` records what the controller asked of omp's own goal mode, in order. */
	const log: { native: string[]; visible: string[]; notified: string[] } = { native: [], visible: [], notified: [] };
	/** Whether the fake host reports omp's own goal mode as running. */
	const nativeActive = { on: false };
	const persisted: Array<Record<string, unknown>> = [];
	const decisions: unknown[] = [];
	const host: GoalHost = {
		sendVisible: (t) => log.visible.push(t),
		sendVisibleTurn: (t) => log.visible.push(t),
		armNativeGoal: async (objective) => {
			log.native.push(`arm ${objective.split("\n")[1]}`);
			return true;
		},
		endNativeGoal: (action) => void log.native.push(action),
		nativeGoalActive: () => nativeActive.on,
		persist: (r) => persisted.push(r as unknown as Record<string, unknown>),
		log: (r) => decisions.push(r),
		notify: (t) => log.notified.push(t),
		updateStatus: () => {},
	};
	return { host, log, persisted, decisions, nativeActive };
}

function fakeLoopHost() {
	const fired: string[] = [];
	const visible: string[] = [];
	const persisted = new Map<string, LoopRecord>();
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let nextTimer = 1;
	/** Whether the fake host reports a turn in progress. */
	const turn = { running: false };
	const host: LoopHost = {
		fire: (prompt) => fired.push(prompt),
		sendVisible: (t) => visible.push(t),
		notify: () => {},
		updateStatus: () => {},
		persist: (r) => persisted.set(r.id, r),
		drop: (r) => persisted.delete(r.id),
		setTimer: (fn, ms) => {
			const id = nextTimer++;
			timers.set(id, { fn, ms });
			return id;
		},
		clearTimer: (handle) => timers.delete(handle as number),
		sessionId: () => "session-1",
		cwd: () => "/work",
		isIdle: () => !turn.running,
	};
	return { host, fired, visible, persisted, timers, turn };
}

// ── config ──────────────────────────────────────────────────────────────────────────────────
test("default config validates without warnings", () => {
	const { warnings } = validateConfig(structuredClone(DEFAULT_CONFIG));
	assert.deepEqual(warnings, []);
});
test("config clamps out-of-range values and keeps a usable judge", () => {
	const { config, warnings } = validateConfig(
		deepMerge(structuredClone(DEFAULT_CONFIG), {
			judge: { model: [], timeoutMs: 5, maxStateChars: 1 },
			goal: { maxIterations: 0 },
			loop: { minDelaySeconds: 900, maxDelaySeconds: 600, defaultDelaySeconds: 5 },
		}),
	);
	assert.deepEqual(config.judge.model, ["@judge"]);
	assert.equal(config.judge.timeoutMs, 1000);
	assert.equal(config.judge.maxStateChars, 2000);
	assert.equal(config.goal.maxIterations, 1);
	assert.ok(config.loop.minDelaySeconds <= config.loop.maxDelaySeconds);
	assert.ok(config.loop.defaultDelaySeconds >= config.loop.minDelaySeconds);
	assert.ok(warnings.length >= 3);
});
test("config deep-merges partial documents over the defaults", () => {
	const { config } = validateConfig(deepMerge(DEFAULT_CONFIG, { loopGoal: { successScore: 4 }, ticker: { enabled: false } }));
	assert.equal(config.loopGoal.successScore, 4);
	assert.equal(config.ticker.enabled, false);
	assert.equal(config.ticker.debounceTicks, DEFAULT_CONFIG.ticker.debounceTicks);
	assert.deepEqual(config.loopGoal.tiers, []);
});
test("config paths honor env overrides and the kill switch", () => {
	process.env.OMP_LOOP_GOAL_CONFIG = path.join(tmp, "custom.json");
	process.env.OMP_LOOP_GOAL_STATE = path.join(tmp, "custom-state");
	assert.equal(configPath(), path.join(tmp, "custom.json"));
	assert.equal(stateDir(), path.join(tmp, "custom-state"));
	process.env.OMP_LOOP_GOAL_DISABLED = "1";
	assert.equal(loadConfig().config.enabled, false);
	delete process.env.OMP_LOOP_GOAL_DISABLED;
	process.env.OMP_LOOP_GOAL_CONFIG = path.join(tmp, "config.json");
	process.env.OMP_LOOP_GOAL_STATE = path.join(tmp, "state");
});
test("a broken config file warns instead of throwing", () => {
	const file = path.join(tmp, "broken.json");
	fs.writeFileSync(file, "{nope");
	const loaded = loadConfig(file);
	assert.equal(loaded.config.enabled, true);
	assert.match(loaded.warnings[0] ?? "", /using defaults/);
});

// ── prompts ─────────────────────────────────────────────────────────────────────────────────
test("sentinel detection and autonomous preamble survive verbatim", () => {
	assert.equal(isSentinel(LOOP_GOAL_SENTINEL), true);
	assert.equal(isSentinel("check the deploy"), false);
	assert.match(AUTONOMOUS_PREAMBLE, /^# Autonomous loop check/);
	assert.match(AUTONOMOUS_PREAMBLE, /A loop that quits the moment work goes quiet is less useful/);
	assert.equal(AUTONOMOUS_PREAMBLE.includes("disableAutoMode"), false, "host contamination must not leak into the preamble");
});
test("fill replaces known keys and blanks unknown ones", () => {
	assert.equal(fill("a {{x}} b {{y}}", { x: 1 }), "a 1 b ");
	assert.ok(fill(GOAL_ARM_INSTRUCTION, { budgetClause: "", objective: "OBJ" }).includes("OBJ"));
	assert.ok(fill(LOOP_GOAL_TICK, { condition: "C", iteration: 1, maxIterations: 5, minDelay: 60, maxDelay: 3600, feedbackBlock: "" }).includes("<stop_condition>\nC\n</stop_condition>"));
});
test("the objective uses omp's ordered guided-goal headings", () => {
	const objective = buildObjective("DONE.txt exists");
	for (const heading of ["## Objective", "## Success criteria", "## Verification", "## Boundaries", "## Stop conditions"]) assert.ok(objective.includes(heading), heading);
});
test("the condition travels in the question, never in the task fields the judge reads as evidence", () => {
	const condition = "the file /tmp/NEVER.txt exists with the text OK";
	const state = buildGoalState({ condition, messages: [{ role: "assistant", content: "not yet" }], maxChars: 4000, maxMessages: 5 });
	assert.equal(state.original_task.includes(condition), false, "a condition in original_task reads as evidence to the judge");
	assert.equal(state.current_task.includes(condition), false);
	assert.match(goalGateQuestion(condition).instructions, /<stop_condition>/);
	assert.ok(goalGateQuestion(condition).instructions.includes(condition));
	assert.ok(strongResultQuestion(condition).instructions.includes(condition));
	assert.ok(goalImpossibleQuestion(condition).instructions.includes(condition));
});
test("score levels survive the judge's mixed scale", () => {
	assert.equal(levelFromScore(3.58, undefined, 4), 4, "a raw-level score keeps its level");
	assert.equal(levelFromScore(0.5, undefined, 4), 2, "a normalized score maps onto the ladder");
	assert.equal(levelFromScore(1, { "0": 0.05, "1": 0.05, "2": 0.1, "3": 0.7, "4": 0.1 }, 4), 3, "the distribution wins over the scalar");
	assert.equal(levelFromScore(0.2, { "0": 0.9, "1": 0.1 }, 4), 0);
	assert.equal(levelFromScore(9, undefined, 4), 4, "out-of-range scores clamp");
});
test("score question criteria are an ordered level list (the gateway rejects a map)", () => {
	assert.ok(Array.isArray(STRONG_RESULT_QUESTION.criteria));
	assert.deepEqual(STRONG_RESULT_QUESTION.criteria.map((c) => c.level), [0, 1, 2, 3, 4]);
	assert.equal(GOAL_GATE_QUESTION.type, "noul");
	assert.equal(STRONG_RESULT_QUESTION.type, "score");
	assert.equal(TICKER_QUESTION.instructions.includes("A check mark is a promise"), true);
	assert.ok(Q.score && Q.gate && Q.impossible);
});

// ── state projection ───────────────────────────────────────────────────────────────────────
const msg = (role: string, text: string, extra: Record<string, unknown> = {}): BranchEntryLike => ({
	type: "message",
	message: { role, content: [{ type: "text", text }], ...extra },
});
const custom = (customType: string, data: unknown): BranchEntryLike => ({ type: "custom", customType, data });

test("goal and loop-goal projections take the newest entry", () => {
	const branch = [
		custom(GOAL_ENTRY, { id: "g1", condition: "a", status: "active" }),
		custom(GOAL_ENTRY, { id: "g1", condition: "a", status: "met" }),
	];
	assert.equal(projectGoal(branch)?.status, "met");
	assert.equal(projectLoopGoal(branch), undefined);
});
test("todos project from the last committed todo result, ignoring views and errors", () => {
	const phases = [{ name: "Work", tasks: [{ content: "one", status: "pending" }] }];
	const branch: BranchEntryLike[] = [
		{ type: "message", message: { role: "toolResult", details: { op: "write", phases } } },
		{ type: "message", message: { role: "toolResult", details: { op: "view", phases: [] } } },
		{ type: "message", message: { role: "toolResult", isError: true, details: { op: "write", phases: [] } } },
		{ type: "message", message: { role: "toolResult", details: { op: "write", phases: [{ name: "Bad", tasks: [{ content: "x", status: "nope" }] }] } } },
	];
	assert.deepEqual(projectTodos(branch), phases);
	assert.deepEqual(openTodoItems(projectTodos(branch)).map((i) => i.key), ["Work::one"]);
});
test("transcript and touched files come from the branch", () => {
	const branch: BranchEntryLike[] = [
		msg("user", "please fix it"),
		msg("assistant", "done", { content: [{ type: "text", text: "done" }, { type: "toolCall", name: "write", arguments: { path: "src/a.ts" } }] }),
		{ type: "message", message: { role: "toolResult" } },
	];
	const t = readTranscript(branch);
	assert.deepEqual(t.messages.map((m) => m.role), ["user", "assistant", "tool"]);
	assert.equal(t.toolCount, 2);
	assert.deepEqual(touchedFiles(branch), ["src/a.ts"]);
});
test("touched files come from write and edit calls in every edit payload form, not from reads", () => {
	const call = (name: string, args: Record<string, unknown>) => msg("assistant", "", { content: [{ type: "toolCall", name, arguments: args }] });
	const branch: BranchEntryLike[] = [
		call("read", { path: "README.md" }),
		call("write", { path: "src/new.ts", content: "x" }),
		call("edit", { input: "@@:open src/a.ts\n@@:find\nold\n@@:rep\nnew\n@@:open src/b.ts\n@@:find\nx\n@@:rep\n" }),
		call("edit", { input: "[src/c.ts#1a2b]\nreplace 3\n" }),
		call("edit", { input: "*** Begin Patch\n*** Update File: src/d.ts\n@@\n-a\n+b\n*** End Patch" }),
		call("edit", { path: "src/e.ts", old_string: "a", new_string: "b" }),
		call("bash", { command: "echo '@@:open not/a/file' > /dev/null" }),
		call("write", { path: "src/a.ts", content: "again" }),
	];
	assert.deepEqual(touchedFiles(branch), ["src/new.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/a.ts"]);
});

test("a final report is delivered once, not on every session start", () => {
	const report = custom(FINAL_REPORT_ENTRY, { id: "r1", text: "Loop goal reached", ts: 1 });
	// Fresh: still owed to the transcript.
	assert.deepEqual(undeliveredFinalReport([report]), { id: "r1", text: "Loop goal reached" });
	// After delivery the marker suppresses it, even though the entry stays in the branch.
	const delivered = custom(FINAL_REPORT_DELIVERED_ENTRY, { ref: "r1", ts: 2 });
	assert.equal(undeliveredFinalReport([report, delivered]), undefined);
	// A newer report is owed again; an older one stays suppressed.
	const newer = custom(FINAL_REPORT_ENTRY, { id: "r2", text: "Second run", ts: 3 });
	assert.deepEqual(undeliveredFinalReport([report, delivered, newer]), { id: "r2", text: "Second run" });
	assert.equal(undeliveredFinalReport([]), undefined);
});

// ── `/loop` parsing (Claude's documented examples) ────────────────────────────────────────
test("Claude's parsing examples all parse as documented", () => {
	const cases: Array<[string, string, string, string]> = [
		["5m /babysit-prs", "5m", "/babysit-prs", "*/5 * * * *"],
		["check the deploy every 20m", "20m", "check the deploy", "*/20 * * * *"],
		["run tests every 5 minutes", "5m", "run tests", "*/5 * * * *"],
		["check the deploy", "", "check the deploy", ""],
		["check every PR", "", "check every PR", ""],
		["2h summarize", "2h", "summarize", "0 */2 * * *"],
		["1d prune", "1d", "prune", "0 0 * * *"],
	];
	for (const [input, interval, prompt, cron] of cases) {
		const parsed = parseLoop(input);
		assert.ok(parsed, input);
		assert.equal(parsed.interval, interval, input);
		assert.equal(parsed.prompt, prompt, input);
		assert.equal(parsed.cron, cron, input);
	}
});
test("an empty prompt yields usage, not a loop", () => {
	assert.equal(parseLoop("5m"), undefined);
	assert.equal(parseLoop("   "), undefined);
	assert.equal(parseLoop("every 5m"), undefined);
});
test("intervals that cannot divide their unit are rounded with a note", () => {
	const seven = cronOf(7, "m");
	assert.equal(seven.cron, "*/6 * * * *");
	assert.equal(seven.rounded, true);
	assert.match(seven.roundNote, /does not divide an hour/);
	const ninety = cronOf(90, "m");
	assert.equal(ninety.cron, "0 */2 * * *");
	assert.equal(ninety.rounded, true);
	assert.match(ninety.roundNote, /fractional hours/);
	const thirtySeconds = cronOf(30, "s");
	assert.equal(thirtySeconds.cron, "* * * * *");
	assert.match(thirtySeconds.roundNote, /minimum granularity/);
	assert.equal(cronOf(5, "m").rounded, false);
	assert.equal(cronOf(5, "m").roundNote, "");
	assert.deepEqual([cronOf(59, "m").cron, cronOf(2, "h").cron, cronOf(3, "d").cron], ["0 * * * *", "0 */2 * * *", "0 0 */3 * *"]);
	assert.equal(cronOf(59, "m").rounded, true);
	assert.match(cronOf(59, "m").roundNote, /rounded to every 1 hour/);
});
test("cron evaluation finds the next slot and honors field ranges", () => {
	const from = new Date(2026, 0, 1, 0, 4, 30);
	const next = new Date(nextCronFire("*/5 * * * *", from));
	assert.equal(next.getMinutes(), 5);
	assert.equal(cronMatches("*/5 * * * *", new Date(2026, 0, 1, 0, 15, 0)), true);
	assert.equal(cronMatches("*/5 * * * *", new Date(2026, 0, 1, 0, 16, 0)), false);
	assert.equal(cronMatches("0 0 */3 * *", new Date(2026, 0, 4, 0, 0)), true, "dom steps count from the 1st");
	assert.equal(cronMatches("0 0 */3 * *", new Date(2026, 0, 3, 0, 0)), false);
	assert.equal(compileCron("nope"), undefined);
	assert.equal(compileCron("99 99 99 99 99"), undefined);
});

// ── gate ───────────────────────────────────────────────────────────────────────────────────
test("condition checks: empty rejected, cap enforced on display width", () => {
	assert.equal(checkCondition("  ", 4000).ok, false);
	assert.equal(checkCondition("x".repeat(4001), 4000).ok, false);
	assert.match(checkCondition("x".repeat(4001), 4000).error ?? "", /limited to 4000 characters \(got 4001\)/);
	assert.equal(checkCondition("x".repeat(4000), 4000).ok, true);
	assert.equal(displayLength("\t"), 4);
	assert.equal(displayLength("日本語"), 6);
});
test("the judge state is bounded and carries the condition", () => {
	const messages = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i} `.repeat(50) }));
	const state = buildGoalState({ condition: "tests pass", messages, lastAssistant: "final answer", maxChars: 3000, maxMessages: 10 });
	assert.ok(JSON.stringify(state).length < 6000, "state must stay near its budget");
	assert.equal(state.current_task.includes("tests pass"), false, "the condition never rides in a task field");
	assert.equal(state.recent_messages.at(-1)?.content, "final answer");
	assert.equal(state.context_is_excerpt, true);
});

test("the judge reads recorded tool output under its own role, apart from what the assistant claims", () => {
	const state = buildGoalState({
		condition: "tests pass",
		messages: [
			{ role: "user", content: "make the tests pass" },
			{ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "bun test" } }] },
			{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "3 pass\n1 fail" }] },
			{ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "token=sk-abcdefghijklmnopqrstuvwx" }] },
			{ role: "assistant", content: [{ type: "text", text: "All tests pass." }] },
		],
		lastAssistant: "All tests pass.",
		maxChars: 8000,
		maxMessages: 10,
	});
	assert.deepEqual(state.recent_messages.map((m) => m.role), ["user", "assistant", "tool", "tool", "assistant"]);
	assert.match(state.recent_messages[1].content, /\[tool call: bash\] \{"command":"bun test"\}/);
	assert.equal(state.recent_messages[2].content, "[tool result: bash]\n3 pass\n1 fail");
	assert.match(state.recent_messages[3].content, /^\[tool result: bash, failed\]/);
	assert.equal(state.recent_messages[3].content.includes("sk-abcdefghijklmnopqrstuvwx"), false, "tool output is redacted before it leaves the machine");
	assert.equal(state.tool_count, 2);
	assert.equal(state.message_count, 3);
	assert.match(goalGateQuestion("tests pass").instructions, /role `tool`/);
	assert.match(strongResultQuestion("tests pass").instructions, /role `tool`/);
});
test("a judge that says satisfied lets the stop through and completes the goal", async () => {
	const gw = fakeGateway();
	const { host, log, persisted } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	await goal.activate("DONE.txt exists");
	gw.requests.length = 0;

	const pending = goal.onStop({ messages: [msg("assistant", "created DONE.txt with OK")] });
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.97) }), 200);
	assert.equal(await pending, undefined);
	assert.equal(goal.goal?.status, "met");
	assert.ok(log.visible.some((t) => t.includes("Goal met")));
	assert.deepEqual(log.native, ["arm DONE.txt exists", "complete"]);
	assert.ok(persisted.length >= 1);
});
test("a judge that says not satisfied blocks the stop and counts an iteration", async () => {
	const gw = fakeGateway();
	const { host } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	await goal.activate("DONE.txt exists");

	const pending = goal.onStop({ messages: [msg("assistant", "I will do it next")] });
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.02) }));
	const decision = await pending;
	assert.equal(decision?.decision, "block");
	assert.match(decision?.reason ?? "", /not satisfied yet/);
	assert.equal(goal.goal?.iterations, 1);
});
test("an unachievable condition stops the gate without another turn", async () => {
	const gw = fakeGateway();
	const { host, log } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	await goal.activate("deploy needs a credential this session lacks");
	goal.goal!.iterations = 3;

	const pending = goal.onStop({ messages: [] });
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.01) }));
	await flush();
	gw.respond(answers({ [Q.impossible]: boolAnswer(0.93) }));
	assert.equal(await pending, undefined);
	assert.equal(goal.goal?.status, "impossible");
	assert.ok(log.visible.some((t) => t.includes("couldn't be achieved")));
	assert.equal(log.native.at(-1), "drop", "a gate that gave up takes omp's goal mode down with it");
});
test("a judge failure fails open so the user is never trapped", async () => {
	const gw = fakeGateway();
	const { host, log } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	await goal.activate("anything");

	const pending = goal.onStop({ messages: [] });
	await flush();
	gw.fail(new GatewayUnavailableError("no judge"));
	assert.equal(await pending, undefined);
	assert.equal(goal.goal?.status, "active");
	assert.ok(log.notified.some((t) => t.includes("allowed without a verdict")), "a stop let through unjudged is announced");
	assert.equal(goal.judgeUnavailable, false, "one dead gateway does not disable the gate for the session");
	assert.equal(goal.goal?.judgeErrors, 1);
});
test("stops skipped inside the judge's backoff window are one outage, not repeated failures", async () => {
	const gw = fakeGateway();
	let now = 1_000;
	const { host } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw, () => now), cfgWith({ goal: { disableAfterJudgeErrors: 3 } }));
	await goal.activate("anything");

	// The gateway dies twice running: one death is retried at once, the second starts a pause.
	for (let i = 0; i < 2; i++) {
		const pending = goal.onStop({ messages: [] });
		await flush();
		gw.fail(new GatewayUnavailableError("gateway exited"));
		await pending;
	}
	for (let i = 0; i < 5; i++) assert.equal(await goal.onStop({ messages: [] }), undefined);
	assert.equal(gw.requests.length, 2);
	assert.equal(goal.goal?.judgeErrors, 2);
	assert.equal(goal.judgeUnavailable, false);

	// The window passes and the judge answers: the gate is judging again.
	now += TRANSPORT_BACKOFF_MS + 1;
	const retried = goal.onStop({ messages: [] });
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.05) }));
	assert.equal((await retried)?.decision, "block");
	assert.equal(goal.goal?.judgeErrors, 0);
});
test("only consecutive judge failures disable the gate; a misconfigured judge disables it at once", async () => {
	const gw = fakeGateway();
	const { host } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({ judge: { timeoutMs: 1000 }, goal: { disableAfterJudgeErrors: 2 } }));
	await goal.activate("anything");
	const stopWith = async (answer: () => void) => {
		const pending = goal.onStop({ messages: [] });
		await flush();
		answer();
		return pending;
	};
	const timeout = () => gw.fail(new Error("request deadline exceeded"));
	const notMet = () => gw.respond(answers({ [Q.gate]: boolAnswer(0.05) }));

	await stopWith(timeout);
	await stopWith(notMet);
	await stopWith(timeout);
	assert.equal(goal.judgeUnavailable, false, "two failures with a verdict between them are not consecutive");
	await stopWith(timeout);
	assert.equal(goal.judgeUnavailable, true);

	const fresh = new GoalController(fakeGoalHost().host, new JudgeClient(gw), cfgWith({}));
	await fresh.activate("anything");
	const pending = fresh.onStop({ messages: [] });
	await flush();
	gw.respond({ error: { message: "no credential" } }, 401);
	await pending;
	assert.equal(fresh.judgeUnavailable, true);
});
test("an interrupt while the judge is answering is not a judge failure", async () => {
	const gw = fakeGateway();
	const { host, log } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	await goal.activate("anything");
	const interrupt = new AbortController();
	const pending = goal.onStop({ messages: [], signal: interrupt.signal });
	await flush();
	interrupt.abort();
	gw.fail(new Error("aborted"));
	assert.equal(await pending, undefined);
	assert.equal(goal.goal?.judgeErrors, 0);
	assert.deepEqual(log.notified, []);
});
test("the attempt cap opens the gate instead of blocking forever", async () => {
	const gw = fakeGateway();
	const { host, log } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	await goal.activate("never true", { maxIterations: 2 });
	goal.goal!.iterations = 2;

	assert.equal(await goal.onStop({ messages: [] }), undefined);
	assert.equal(goal.goal?.status, "capped");
	assert.ok(log.notified.some((t) => t.includes("attempt cap")));
	assert.equal(log.native.at(-1), "pause", "or goal mode would go on starting turns the gate no longer asks for");
	assert.equal(gw.requests.length, 0, "a capped gate must not spend judge calls");
});
test("pause, resume, clear and re-arm transitions", async () => {
	const gw = fakeGateway();
	const { host, log } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	assert.equal(goal.resume(), undefined);
	await goal.activate("x");
	assert.equal(goal.goal?.status, "active");
	assert.equal(goal.pause()?.status, "paused");
	assert.equal(goal.resume()?.status, "active");
	const firstId = goal.goal?.id;
	await goal.activate("x");
	assert.equal(goal.goal?.id, firstId, "the same condition keeps its goal id");
	await goal.activate("y");
	assert.notEqual(goal.goal?.id, firstId, "a new condition re-arms the goal");
	assert.equal(goal.clear()?.status, "cleared");
	assert.deepEqual(log.native, ["arm x", "arm y"], "a new condition re-arms goal mode; the same one does not");
});
test("a paused or cleared gate never blocks a stop", async () => {
	const gw = fakeGateway();
	const { host } = fakeGoalHost();
	const goal = new GoalController(host, new JudgeClient(gw), cfgWith({}));
	await goal.activate("x");
	goal.pause();
	assert.equal(await goal.onStop({ messages: [] }), undefined);
	goal.resume();
	goal.clear();
	assert.equal(await goal.onStop({ messages: [] }), undefined);
	assert.equal(gw.requests.length, 0);
});

// ── judge transport ───────────────────────────────────────────────────────────────────────
test("judge responses are validated; malformed answers are rejected", () => {
	const questions: Questions = { [Q.gate]: goalGateQuestion("cond"), [Q.score]: strongResultQuestion("cond") };
	const good = parseJudgeResponse(answers({ [Q.gate]: boolAnswer(0.6), [Q.score]: scoreAnswer(0.8) }), questions);
	assert.equal((good.answers[Q.gate] as { noul: number }).noul, 0.6);
	assert.equal((good.answers[Q.score] as { score: number }).score, 0.8);
	assert.throws(() => parseJudgeResponse({ answers: {} }, questions), JudgeError);
	assert.throws(() => parseJudgeResponse({ nope: 1 }, questions), JudgeError);
	assert.throws(() => parseJudgeResponse({ answers: { [Q.gate]: { type: "noul", noul: "high" } } }, questions), JudgeError);
	const mixed = parseJudgeResponse({ answers: { [Q.gate]: boolAnswer(0.6), [Q.score]: { type: "score", score: "high" } } }, questions);
	assert.equal(mixed.answers[Q.score], undefined);
	assert.equal((mixed.answers[Q.gate] as { noul: number }).noul, 0.6);
});
test("judgeBool applies the threshold", async () => {
	const gw = fakeGateway();
	const client = new JudgeClient(gw);
	const opts = { model: ["@judge"], timeoutMs: 1000, threshold: 0.5 };
	const state: JudgeState = { system: "", original_task: "", current_task: "", recent_messages: [], message_count: 0, tool_count: 0, context_is_excerpt: true };

	const boolPending = client.judgeBool(state, Q.gate, goalGateQuestion("cond"), opts);
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.4) }));
	assert.equal((await boolPending).value, false);
});
test("judge timeouts and HTTP errors surface as typed errors", async () => {
	const gw = fakeGateway();
	const client = new JudgeClient(gw);
	const state: JudgeState = { system: "", original_task: "", current_task: "", recent_messages: [], message_count: 0, tool_count: 0, context_is_excerpt: true };
	const opts = { model: ["@judge"], timeoutMs: 10, threshold: 0.5 };

	await assert.rejects(client.judgeBool(state, Q.gate, goalGateQuestion("cond"), opts).catch((e) => Promise.reject(e)), (err: unknown) => err instanceof JudgeError && err.code === "timeout");

	const ahead = fakeGateway();
	const aheadClient = new JudgeClient(ahead);
	const pending = aheadClient.judgeBool(state, Q.gate, goalGateQuestion("cond"), opts);
	await flush();
	ahead.respond({ error: { message: "boom" } }, 500);
	await assert.rejects(pending, (err: unknown) => err instanceof JudgeError && err.code === "http" && /boom/.test(err.message));
});
test("a missing judge backs off instead of retrying every turn", async () => {
	const gw = fakeGateway();
	let now = 1_000;
	const client = new JudgeClient(gw, () => now);
	const state: JudgeState = { system: "", original_task: "", current_task: "", recent_messages: [], message_count: 0, tool_count: 0, context_is_excerpt: true };
	const opts = { model: ["@judge"], timeoutMs: 1000, threshold: 0.5 };

	const pending = client.judgeBool(state, Q.gate, goalGateQuestion("cond"), opts);
	await flush();
	gw.respond({ error: { message: "no credential" } }, 404);
	await assert.rejects(pending, (err: unknown) => err instanceof JudgeError && err.code === "config");
	const blocked = client.judgeBool(state, Q.gate, goalGateQuestion("cond"), opts);
	await assert.rejects(blocked, (err: unknown) => err instanceof JudgeError && err.code === "unavailable");
	assert.equal(gw.requests.length, 1);
	now += JUDGE_BACKOFF_MS + 1;
	// The backoff expired: the next call reaches the transport again instead of short-circuiting.
	const retried = client.judgeBool(state, Q.gate, goalGateQuestion("cond"), opts);
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.5) }));
	assert.equal((await retried).value, true);
	assert.equal(gw.requests.length, 2);
});

test("one gateway death is retried on the next call; repeated deaths back off, doubling", async () => {
	const gw = fakeGateway();
	let now = 1_000;
	const client = new JudgeClient(gw, () => now);
	const state: JudgeState = { system: "", original_task: "", current_task: "", recent_messages: [], message_count: 0, tool_count: 0, context_is_excerpt: true };
	const opts = { model: ["@judge"], timeoutMs: 1000, threshold: 0.5 };
	const call = () => client.judgeBool(state, Q.gate, goalGateQuestion("cond"), opts);
	const die = async () => {
		const pending = call();
		await flush();
		gw.fail(new GatewayUnavailableError("gateway exited"));
		await assert.rejects(pending, (err: unknown) => err instanceof JudgeError && err.code === "unavailable" && err.retryAt === undefined);
	};
	const skipped = () => assert.rejects(call(), (err: unknown) => err instanceof JudgeError && err.retryAt !== undefined);

	await die();
	await die();
	assert.equal(gw.requests.length, 2, "the first death cost no pause: the gateway restarts in about a second");
	await skipped();
	now += TRANSPORT_BACKOFF_MS + 1;
	await die();
	now += TRANSPORT_BACKOFF_MS + 1;
	await skipped();
	now += TRANSPORT_BACKOFF_MS;
	// An answer of any kind means the process is back; the next death is a first one again.
	const answered = call();
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.9) }));
	assert.equal((await answered).value, true);
	await die();
	await die();
	assert.equal(gw.requests.length, 6);
});

// ── loop scheduler ───────────────────────────────────────────────────────────────────────
test("a fixed loop fires now, arms the cron grid, and stops cleanly", () => {
	const { host, fired, timers, visible } = fakeLoopHost();
	let now = Date.parse("2026-01-01T00:00:00");
	const loops = new LoopScheduler(host, cfgWith({}), () => now);
	const started = loops.start(parseLoop("5m ping")!);
	assert.equal(started.ok, true);
	assert.equal(fired.length, 1, "the first run happens immediately");
	assert.equal(fired[0], "ping", "the first run delivers the loop's own prompt verbatim");
	assert.equal(loops.active[0].ticks, 1);
	assert.equal(loops.active[0].kind, "fixed");
	assert.equal([...timers.values()][0].ms, 5 * 60_000);

	// A cron fire re-arms itself.
	const id = loops.active[0].id;
	now += 5 * 60_000;
	loops.tick(id);
	assert.equal(fired.length, 2);
	assert.match(fired[1], /Loop iteration 2 — prompt: ping/);
	assert.equal(loops.get(id)?.nextFireAt, Date.parse("2026-01-01T00:10:00"));
	loops.stop(id, "done");
	assert.equal(loops.active.length, 0);
	assert.ok(visible.some((t) => t.includes("Loop stopped")));
});
test("a dynamic loop waits for loop_schedule and clamps the delay", () => {
	const { host, fired } = fakeLoopHost();
	let now = 0;
	const loops = new LoopScheduler(host, cfgWith({}), () => now);
	loops.start(parseLoop("check the deploy")!);
	const record = loops.dynamicLoop();
	assert.ok(record);
	assert.equal(fired.length, 1);
	assert.equal(record.nextFireAt, 1200 * 1000, "the default delay is armed after the first run");

	const tooShort = loops.schedule({ delaySeconds: 1, reason: "test" });
	assert.equal(tooShort.ok, true);
	assert.equal(loops.get(record.id)?.delaySeconds, 60, "clamped to the configured minimum");
	assert.match(tooShort.text, /clamped from 1s to 60s/);
	const tooLong = loops.schedule({ delaySeconds: 99_999, reason: "test" });
	assert.equal(loops.get(record.id)?.delaySeconds, 3600);
	assert.equal(loops.schedule({ delaySeconds: 100 }).ok, false, "a reason is required");
	assert.match(loops.schedule({ delaySeconds: 100 }).text, /reason/);
});
test("only one self-paced loop may be active per session", () => {
	const { host } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	assert.equal(loops.start(parseLoop("one")!).ok, true);
	const second = loops.start(parseLoop("two")!);
	assert.equal(second.ok, false);
	assert.match(second.ok === false ? second.error : "", /already active/);
});
test("stop:true from the model stops the loop and suppresses the keepalive", () => {
	const { host, fired } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	loops.start(parseLoop("work")!);
	assert.equal(fired.length, 1);
	assert.ok(loops.keepalive(), "an unsettled dynamic tick is kept alive");
	assert.equal(loops.schedule({ stop: true }).ok, true);
	assert.equal(loops.dynamicLoop(), undefined);
	assert.equal(loops.keepalive(), undefined, "a model-requested stop is never blocked");
});
test("the keepalive only fires while a dynamic tick is unsettled", () => {
	const { host } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	loops.start(parseLoop("work")!);
	assert.ok(loops.keepalive());
	loops.schedule({ delaySeconds: 120, reason: "waiting" });
	loops.settle();
	assert.equal(loops.keepalive(), undefined);
});
test("the keepalive gives up after its reminders and arms the wakeup itself", () => {
	const { host, timers } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	loops.start(parseLoop("work")!);
	for (let i = 0; i < KEEPALIVE_MAX_BLOCKS; i++) assert.equal(loops.keepalive()?.decision, "block");
	assert.equal(loops.keepalive(), undefined, "a model that never schedules cannot hold the session forever");
	const loop = loops.dynamicLoop()!;
	assert.match(loop.delayReason, /did not call loop_schedule/);
	assert.equal(loop.nextFireAt, cfgWith({}).loop.defaultDelaySeconds * 1000, "the loop stays alive");

	// The next tick gets its own reminders.
	[...timers.values()].at(-1)!.fn();
	assert.equal(loops.keepalive()?.decision, "block");
});
test("the keepalive never blocks a turn that ended in an error", () => {
	const { host } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	loops.start(parseLoop("work")!);
	assert.equal(loops.keepalive(true), undefined);
	assert.match(loops.dynamicLoop()!.delayReason, /ended in an error/);
	assert.ok(loops.dynamicLoop()!.nextFireAt > 0, "the loop is re-armed rather than retried at once");
});
test("an autonomous loop keeps the user's prompt inside the unattended framing, on every tick", () => {
	for (const loops of [new LoopScheduler(fakeLoopHost().host, cfgWith({}), () => 0), new LoopScheduler(fakeLoopHost().host, cfgWith({ loop: { autonomous: true } }), () => 0)]) {
		const started = loops.start(parseLoop("maintain the PR and roll back if red")!, { autonomous: true });
		assert.equal(started.ok, true);
		const record = loops.dynamicLoop()!;
		assert.equal(record.prompt, "maintain the PR and roll back if red");
		const first = loops.resolvePrompt(record, { iteration: 1 });
		assert.match(first, /# Autonomous loop check/);
		assert.match(first, /## This loop's prompt\n\nmaintain the PR and roll back if red/);
		const later = loops.resolvePrompt(record, { iteration: 2 });
		assert.match(later, /# Autonomous loop tick/);
		assert.match(later, /Original task: maintain the PR and roll back if red/);
		assert.equal(later.includes("# Autonomous loop check"), false);
	}
});
test("only a self-paced loop is told to call loop_schedule; a fixed one would only get an error back", () => {
	const { host, fired, timers } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	loops.start(parseLoop("5m check the deploy")!);
	[...timers.values()].at(-1)!.fn();
	assert.match(fired[1], /^Loop iteration 2 — prompt: check the deploy/);
	assert.match(fired[1], /runs every 5 minutes on its own schedule/);
	assert.equal(/Finish the turn with `loop_schedule`|calling `loop_schedule`/.test(fired[1]), false);

	const fixedAuto = new LoopScheduler(fakeLoopHost().host, cfgWith({}), () => 0);
	fixedAuto.start(parseLoop("5m check the deploy")!, { autonomous: true });
	const record = fixedAuto.active[0];
	for (const iteration of [1, 2]) assert.equal(/calling `loop_schedule`/.test(fixedAuto.resolvePrompt(record, { iteration })), false);

	const paced = new LoopScheduler(fakeLoopHost().host, cfgWith({}), () => 0);
	paced.start(parseLoop("check the deploy")!);
	assert.match(paced.resolvePrompt(paced.dynamicLoop()!, { iteration: 2 }), /Finish the turn with `loop_schedule` \(60–3600 seconds\)/);
});
test("a fire time further out than one timer can hold is reached in hops, not fired at once", () => {
	const { host, fired, timers } = fakeLoopHost();
	let now = new Date(2026, 0, 1, 0, 30).getTime();
	const loops = new LoopScheduler(host, cfgWith({ loop: { expiryDays: 365 } }), () => now);
	loops.start(parseLoop("30d rotate the keys")!);
	assert.equal(fired.length, 1, "the loop ran once when it started");
	const due = loops.active[0].nextFireAt;
	assert.ok(due - now > MAX_TIMER_MS, "the next slot (the 31st) is beyond a 32-bit timer");

	const hop = [...timers.values()].at(-1)!;
	assert.equal(hop.ms, MAX_TIMER_MS);
	now += hop.ms;
	hop.fn();
	assert.equal(fired.length, 1, "the hop re-arms; it does not run the loop");
	const last = [...timers.values()].at(-1)!;
	assert.equal(last.ms, due - now);
	now = due;
	last.fn();
	assert.equal(fired.length, 2);
});
test("loop-goal tick text escalates from a first directive to reminder plus feedback", () => {
	const { host } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	const record = { prompt: LOOP_GOAL_SENTINEL, ticks: 0 } as LoopRecord;
	const first = loops.resolvePrompt(record, { condition: "tests pass", iteration: 1, maxIterations: 5 });
	assert.match(first, /Work autonomously toward this stop condition/);
	const later = loops.resolvePrompt(record, { condition: "tests pass", iteration: 3, maxIterations: 5, lastScore: 1, lastReason: "tests still fail" });
	assert.match(later, /Still running toward the stop condition/);
	assert.match(later, /What the verifier still wants: tests still fail/);
});
test("restore re-arms only this session/cwd and runs a missed fire once", () => {
	const { host, fired } = fakeLoopHost();
	let now = 10_000;
	const loops = new LoopScheduler(host, cfgWith({}), () => now);
	const mine = { id: "a", kind: "fixed", cron: "*/5 * * * *", cadence: "every 5 minutes", prompt: "p", recurring: true, createdAt: 0, nextFireAt: now + 60_000, expiresAt: now + 1e9, sessionId: "session-1", cwd: "/work", autonomous: false, noopStreak: 0, ticks: 0, delaySeconds: 60, delayReason: "" } as LoopRecord;
	const other = { ...mine, id: "b", sessionId: "other" } as LoopRecord;
	const missed = { ...mine, id: "c", nextFireAt: now - 1 } as LoopRecord;
	const result = loops.restore([mine, other, missed]);
	assert.deepEqual([result.armed, result.skipped, result.firedLate], [2, 1, 1]);
	assert.equal(fired.length, 1);
});

// ── combined run ─────────────────────────────────────────────────────────────────────────
function loopGoalHarness(over: unknown = {}) {
	const gw = fakeGateway();
	const cfg = cfgWith(over);
	const { host: goalHost, log, persisted, nativeActive } = fakeGoalHost();
	const { host: loopHost, fired, visible, timers, turn } = fakeLoopHost();
	const client = new JudgeClient(gw);
	const goal = new GoalController(goalHost, client, cfg);
	const loops = new LoopScheduler(loopHost, cfg, () => 0);
	const escalations: string[] = [];
	let record: LoopGoalRecord | undefined;
	/** Tool traffic the fake transcript reports; a test bumps it to simulate a turn that did work. */
	const work = { activity: 0, tokens: 0, canWake: true };
	const runHost: LoopGoalHost = {
		sendVisible: (t) => visible.push(t),
		report: (t) => visible.push(t),
		notify: () => {},
		updateStatus: () => {},
		persist: (r) => {
			record = r;
			persisted.push(r as unknown as Record<string, unknown>);
		},
		scheduleTick: (delay, reason) => loops.schedule({ delaySeconds: delay, reason, prompt: LOOP_GOAL_SENTINEL, fallback: true }).ok,
		stopLoops: (reason) => loops.stopAll(reason),
		fireTick: (prompt) => fired.push(prompt),
		escalate: async (tier) => {
			escalations.push(tier);
			return true;
		},
		restoreModel: () => void escalations.push("restore"),
		canWake: () => work.canWake,
		tokensSpent: () => work.tokens,
		stateFor: (r) => ({ messages: [{ role: "assistant", content: `working on ${r.condition}` }, { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "1 fail" }] }], facts: "no files", activity: work.activity }),
	};
	const run = new LoopGoalRun(runHost, client, goal, loops, cfg, () => 0);
	return { gw, cfg, goal, loops, run, fired, visible, escalations, log, work, timers, turn, nativeActive, get record() { return record; } };
}

/** One `session_stop` scoring pass answered with a normalized score (0..1 of the 0–4 ladder). */
async function scoreTick(h: { run: LoopGoalRun; gw: FakeGateway }, score: number): Promise<unknown> {
	const pending = h.run.afterTick();
	await flush();
	h.gw.respond(verified(score));
	await pending;
}

test("a combined run starts the gate, fires the first tick, and reports success at the threshold", async () => {
	const h = loopGoalHarness();
	const started = await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	assert.equal(started.ok, true);
	assert.equal(h.goal.goal?.status, "active");
	assert.equal(h.fired.length, 1, "the first iteration starts immediately");
	assert.match(h.fired[0], /Work autonomously toward this stop condition/);
	assert.equal(h.record?.iteration, 1);

	// One request carries both questions; gate satisfied and 4/4: the run finishes and reports.
	const verifyPending = h.run.afterTick();
	await flush();
	h.gw.respond(verified(1, 0.95));
	const outcome = await verifyPending;
	const verdict = outcome && "verdict" in outcome ? outcome.verdict : undefined;

	assert.equal(h.gw.requests.length, 1);
	// The fake gateway records the request the client built.
	const asked = h.gw.requests[0].body as { questions: Questions };
	assert.deepEqual(Object.keys(asked.questions).sort(), [Q.gate, Q.score].sort());
	assert.equal(verdict?.value, true);
	assert.equal(h.record?.phase, "succeeded");
	assert.equal(h.record?.lastScore, 4);
	assert.equal(h.goal.goal?.status, "met");
	assert.ok(h.visible.some((t) => t.includes("Loop goal reached")));
	assert.equal(h.log.native.at(-1), "complete", "native goal mode is told the goal is complete");
	assert.equal(h.loops.active.length, 0);
	assert.equal(await h.goal.onStop({ messages: [] }, verdict), undefined);
	assert.equal(h.gw.requests.length, 1, "the gate does not ask the judge again");
});
test("the run and the gate act on one verdict: neither half alone is met", async () => {
	// [score, gate probability]: the gate question passes but the score is short, and the reverse.
	for (const [score, gate] of [[0.5, 0.93], [1, 0.1]] as const) {
		const h = loopGoalHarness();
		await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 10 });
		const verifyPending = h.run.afterTick();
		await flush();
		h.gw.respond(verified(score, gate));
		const outcome = await verifyPending;
		const verdict = outcome && "verdict" in outcome ? outcome.verdict : undefined;
		assert.equal(verdict?.value, false);

		const decision = await h.goal.onStop({ messages: [] }, verdict);
		assert.equal(h.gw.requests.length, 1, "one judge request decides the stop");
		assert.equal(decision?.decision, "block", "the session does not stop while the run is unverified");
		assert.match(decision?.reason ?? "", /Not verified yet: verifier scored \d\/4 \(needs 3\), stop gate (not )?satisfied \(p=0\.\d+\)/);
		assert.equal(h.goal.goal?.status, "active");
		assert.equal(h.record?.phase, "running");
		assert.equal(h.log.visible.some((t) => t.startsWith("Goal met")), false, "nothing announces a goal the run has not verified");
		assert.match(h.record?.lastReason ?? "", /^not verified yet: /);
	}
});
test("a failed verification is the gate's judge failing: no second question, the stop goes through with a warning", async () => {
	const gw = fakeGateway();
	const s = fakeSession("wire-verify-failed", [], gw);
	await s.start();
	await s.cmd("fix the build");
	const stopping = s.stop();
	await flush();
	// Half an answer is no verdict: the gate question went unanswered.
	gw.respond(answers({ [Q.score]: scoreAnswer(1) }));
	assert.equal(await stopping, undefined);
	assert.equal(gw.requests.length, 1, "a gate answering alone could call the goal met for an unverified run");
	assert.equal(s.goal()?.status, "active");
	assert.equal(s.goal()?.judgeErrors, 1);
	assert.equal(s.run()?.phase, "running");
	assert.match(s.run()?.lastReason ?? "", /verifier unavailable/);
	assert.equal(s.timers.size, 1, "the run's next wakeup is armed");
	await s.shutdown();
});
test("a score below the threshold schedules another iteration instead of stopping", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 10 });

	const verifyPending = h.run.afterTick();
	await flush();
	h.gw.respond(verified(0.5));
	await verifyPending;

	assert.equal(h.record?.phase, "running");
	assert.equal(h.record?.lastScore, 2);
	assert.ok(h.loops.dynamicLoop()?.nextFireAt && h.loops.dynamicLoop()!.nextFireAt > 0, "the next tick is armed");
});
test("a restored run whose loop vanished is marked stopped, not left running", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	h.loops.stopAll("simulating a process exit");
	const abandoned = { ...h.record!, phase: "running" as const };

	h.run.restore(abandoned);
	h.run.reconcile();
	assert.equal(h.run.current?.phase, "stopped");
	assert.match(h.run.current?.stopReason ?? "", /session ended before the iteration finished/);
});
test("a restored run whose loop is still armed stays running", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	assert.ok(h.loops.dynamicLoop(), "the loop is alive");
	const live = { ...h.record!, phase: "running" as const };
	h.run.restore(live);
	h.run.reconcile();
	assert.equal(h.run.current?.phase, "running");
});
test("a run restored before its loop is not judged abandoned until the loops are back", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	const saved = h.loops.active.map((l) => ({ ...l }));
	const running = { ...h.record! };

	// A resumed session: fresh controllers, the journal's run first, then the persisted loops.
	const next = loopGoalHarness();
	next.run.restore(running);
	assert.equal(next.run.current?.phase, "running", "restore alone must not decide: no loop exists yet");
	next.loops.restore(saved);
	next.run.reconcile();
	assert.equal(next.run.current?.phase, "running");
	assert.ok(next.loops.dynamicLoop(), "the run's loop is armed again");
});
test("a scheduled wakeup carries the condition and counts as the next iteration", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	await scoreTick(h, 0.25);
	assert.equal(h.fired.length, 1);

	// The wakeup `afterTick` armed fires from the scheduler's timer, not from the run.
	const timer = [...h.timers.values()].at(-1)!;
	timer.fn();
	assert.equal(h.fired.length, 2);
	assert.match(h.fired[1], /<stop_condition>\ntests pass\n<\/stop_condition>/);
	assert.match(h.fired[1], /Iteration 2\/5\. Last verifier score: 1\/4/);
	assert.equal(h.record?.iteration, 2);
});
/** One verification pass and the gate's decision on it, as `session_stop` runs them. */
async function stopTurn(h: { run: LoopGoalRun; gw: FakeGateway; goal: GoalController }, score: number, gate = 0.05) {
	const pending = h.run.afterTick();
	await flush();
	h.gw.respond(verified(score, gate));
	const outcome = await pending;
	return h.goal.onStop({ messages: [] }, outcome && "verdict" in outcome ? outcome.verdict : undefined);
}

test("a turn that ends in a wait the model scheduled may stop; the gate stays armed and judges the wakeup", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "the deploy is live", autonomous: false, maxIterations: 5 });
	h.loops.schedule({ delaySeconds: 90, reason: "waiting for the deploy" });
	h.loops.settle();

	assert.equal(await stopTurn(h, 0.25), undefined, "blocking a wait only makes the model burn turns until it ends");
	assert.equal(h.goal.goal?.status, "active");
	assert.equal(h.goal.goal?.iterations, 0, "a wait costs none of the gate's attempts");
	assert.match(h.goal.goal?.lastReason ?? "", /^waiting until \d\d:\d\dZ \(waiting for the deploy\); Not verified yet: verifier scored 1\/4/);
	assert.deepEqual(h.log.native, ["drop"], "a run keeps omp's goal mode out: it would start a turn the moment this one ends");
	assert.equal(h.record?.phase, "running");
	assert.equal(h.loops.dynamicLoop()?.nextFireAt, 90_000, "the model's wakeup is left as it scheduled it");
	assert.ok(h.log.notified.some((t) => t.includes("scheduled a wakeup")));

	// The wakeup fires: a new iteration, and no wait is in force until the model schedules one.
	[...h.timers.values()].at(-1)!.fn();
	assert.equal(h.record?.iteration, 2);
	h.work.activity = 3;
	const decision = await stopTurn(h, 0.25);
	assert.equal(decision?.decision, "block", "a turn that just gives up is still refused");
	assert.equal(h.loops.dynamicLoop()?.nextFireAt, h.cfg.loop.defaultDelaySeconds * 1000, "with no wait chosen, the default wakeup is armed");
});
test("a wait the model scheduled holds through a turn the host forces in between", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "the deploy is live", autonomous: false, maxIterations: 5 });
	h.loops.schedule({ delaySeconds: 90, reason: "waiting for the deploy" });
	h.loops.settle();
	assert.equal(await stopTurn(h, 0.25), undefined);
	h.loops.settle();
	// Goal mode (or the user) started another turn before the wakeup; it ends without scheduling.
	h.work.activity = 2;
	assert.equal(await stopTurn(h, 0.25), undefined);
	assert.equal(h.loops.dynamicLoop()?.nextFireAt, 90_000);
});
test("with omp's goal mode running there is no wait to have, so the stop is refused as before", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "the deploy is live", autonomous: false, maxIterations: 5 });
	h.loops.schedule({ delaySeconds: 90, reason: "waiting for the deploy" });
	// The user started `/goal` themselves; it continues every time a turn ends.
	h.nativeActive.on = true;
	assert.equal((await stopTurn(h, 0.25))?.decision, "block", "letting each of its turns through would cost a judge call apiece, forever");
});
test("a wakeup that falls due while a turn is running waits for the session instead of queueing a prompt", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	// The first turn outlasts the wakeup armed when the run started.
	h.turn.running = true;
	const due = [...h.timers.values()].at(-1)!;
	due.fn();
	assert.equal(h.fired.length, 1, "no second prompt is sent into the running turn");
	assert.equal(h.record?.iteration, 1, "and no iteration is spent on it");
	h.turn.running = false;
	[...h.timers.values()].at(-1)!.fn();
	assert.equal(h.fired.length, 2);
	assert.equal(h.record?.iteration, 2);
});
test("where no wakeup can fire, a scheduled wait is refused and the model is told why", async () => {
	const h = loopGoalHarness();
	h.work.canWake = false;
	await h.run.start({ condition: "the deploy is live", autonomous: false, maxIterations: 5 });
	h.loops.schedule({ delaySeconds: 90, reason: "waiting for the deploy" });
	const decision = await stopTurn(h, 0.25);
	assert.equal(decision?.decision, "block", "print mode exits with the turn: letting the wait through would end the run unverified");
	assert.match(decision?.reason ?? "", /the wakeup you scheduled will not start a turn: do not wait/);
});
test("a wait does not outlast the run's limits or stand in for a verdict", async () => {
	const capped = loopGoalHarness();
	await capped.run.start({ condition: "never", autonomous: false, maxIterations: 1 });
	capped.loops.schedule({ delaySeconds: 90, reason: "waiting" });
	assert.equal(await stopTurn(capped, 0.25), undefined);
	assert.equal(capped.record?.phase, "exhausted", "waiting again at the iteration cap ends the run");
	assert.equal(capped.goal.goal?.status, "paused");

	const done = loopGoalHarness();
	await done.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	done.loops.schedule({ delaySeconds: 90, reason: "waiting" });
	assert.equal(await stopTurn(done, 1, 0.97), undefined);
	assert.equal(done.record?.phase, "succeeded", "a verified turn succeeds whether or not a wakeup was scheduled");
});
test("--budget ends the run on tokens spent since it started, not on iterations", async () => {
	const h = loopGoalHarness();
	h.work.tokens = 900_000;
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 50, budget: 5 });
	h.work.activity = 1;
	h.work.tokens += 4;
	await scoreTick(h, 0.25);
	assert.equal(h.record?.phase, "running", "four tokens into a budget of five; earlier session spend does not count");
	h.work.activity = 2;
	h.work.tokens += 3;
	await scoreTick(h, 0.25);
	assert.equal(h.record?.phase, "exhausted");
	assert.match(h.record?.stopReason ?? "", /token budget reached \(7 of 5 tokens\)/);

	const big = loopGoalHarness();
	await big.run.start({ condition: "tests pass", autonomous: false, maxIterations: 50, budget: 200_000 });
	for (let i = 1; i <= 6; i++) {
		big.work.activity = i;
		await scoreTick(big, 0.25);
	}
	assert.equal(big.record?.phase, "running", "a real token budget is not an iteration count");
});
test("token spend counts input, output and cache writes of assistant turns, not cache reads", () => {
	const turn = (usage: unknown) => ({ type: "message", message: { role: "assistant", content: "x", usage } }) as BranchEntryLike;
	const branch = [turn({ input: 4, output: 181, cacheRead: 5000, cacheWrite: 100, totalTokens: 5285 }), turn({ input: 2, output: 363, cacheRead: 19926, cacheWrite: 0 }), turn(undefined), msg("user", "hi")];
	assert.equal(tokensSpent(branch), 650);
});
test("--autonomous puts the unattended-work rules on a loop-goal run's ticks", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: true, maxIterations: 5 });
	assert.match(h.fired[0], /^# Autonomous loop check/);
	assert.match(h.fired[0], /<stop_condition>\ntests pass\n<\/stop_condition>/);
	await scoreTick(h, 0.25);
	[...h.timers.values()].at(-1)!.fn();
	assert.match(h.fired[1], /^You are on a timer; the user is away\./);
	assert.match(h.fired[1], /Iteration 2\/5/);

	const attended = loopGoalHarness();
	await attended.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	assert.equal(attended.fired[0].includes("Autonomous loop check"), false);
});
test("the model cannot replace a loop-goal loop's prompt through loop_schedule", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	h.loops.schedule({ delaySeconds: 90, reason: "waiting for CI", prompt: h.fired[0] });
	assert.equal(h.loops.dynamicLoop()?.prompt, LOOP_GOAL_SENTINEL);
	await scoreTick(h, 0.25);
	[...h.timers.values()].at(-1)!.fn();
	assert.equal(h.record?.iteration, 2, "the wakeup is still the run's own tick");
});
test("wakeups alone reach the iteration cap", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "never", autonomous: false, maxIterations: 2 });
	h.work.activity = 1;
	await scoreTick(h, 0.25);
	assert.equal(h.record?.phase, "running");
	[...h.timers.values()].at(-1)!.fn();
	h.work.activity = 2;
	await scoreTick(h, 0.25);
	assert.equal(h.record?.phase, "exhausted");
});
test("a loop-goal wakeup with no run behind it stops its loop instead of firing an empty prompt", () => {
	const { host, fired } = fakeLoopHost();
	const loops = new LoopScheduler(host, cfgWith({}), () => 0);
	loops.start({ interval: "", cron: "", cadence: "self-paced", prompt: LOOP_GOAL_SENTINEL, rounded: false, roundNote: "" });
	assert.equal(fired.length, 0);
	assert.equal(loops.active.length, 0);
});
test("loop.autonomous does not replace the loop-goal sentinel", async () => {
	const h = loopGoalHarness({ loop: { autonomous: true } });
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	assert.match(h.fired[0], /<stop_condition>\ntests pass\n<\/stop_condition>/);
});
test("the verifier reason states the score, and markMet keeps the gate's own evidence", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 5 });
	const pending = h.run.afterTick();
	await flush();
	h.gw.respond(verified(0.8, 0.97));
	await pending;
	assert.match(h.record?.lastReason ?? "", /^verified complete: verifier scored 3\/4 \(needs 3\)/, "the reason must say what the score means");

	// The gate holds with the judge's own evidence; a verifier summary must not erase it.
	const evidence = h.goal.goal?.lastReason ?? "";
	assert.match(evidence, /satisfied \(p=/, "the gate reason carries the judge's probability");
	h.goal.markMet("verifier scored 3/4");
	assert.equal(h.goal.goal?.lastReason, evidence, "verifier text must not replace judge evidence");
});
test("a model-stopped run is still scored and finalized", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 10 });
	assert.equal(h.record?.phase, "running");

	// The model calls loop_schedule({stop:true}); the run must not be left "running" forever.
	h.loops.schedule({ stop: true });
	const pending = h.run.modelStopped();
	await flush();
	h.gw.respond(verified(0.2));
	await pending;

	assert.equal(h.record?.phase, "stopped", "an unverified stop is not a success");
	assert.equal(h.record?.lastScore, 1);
	assert.match(h.record?.stopReason ?? "", /verifier score 1\/4/);
});
test("a model-stopped run that verifies as complete reports success", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 10 });
	h.loops.schedule({ stop: true });
	const pending = h.run.modelStopped();
	await flush();
	h.gw.respond(verified(1, 0.97));
	await pending;
	assert.equal(h.record?.phase, "succeeded");
	assert.equal(h.record?.lastScore, 4);
});
test("a model-stopped run that did not verify gets exactly one more pass at the end of its turn", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 10 });
	h.loops.schedule({ stop: true });
	const stopping = h.run.modelStopped();
	await flush();
	h.gw.respond(verified(0.25));
	await stopping;
	assert.equal(h.record?.phase, "stopped");

	// The turn went on to show its evidence: the end-of-turn pass verifies it.
	const pending = h.run.afterTick();
	await flush();
	h.gw.respond(verified(1, 0.97));
	await pending;
	assert.equal(h.record?.phase, "succeeded");
});
test("an unverified model stop is scored once at the end of its turn, then left alone", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 10 });
	h.loops.schedule({ stop: true });
	const stopping = h.run.modelStopped();
	await flush();
	h.gw.respond(verified(0.25));
	await stopping;

	await scoreTick(h, 0.25);
	assert.equal(h.record?.phase, "stopped");
	assert.equal(h.fired.length, 1, "a stopped run schedules nothing");
	const calls = h.gw.requests.length;
	await h.run.afterTick();
	assert.equal(h.gw.requests.length, calls, "later turns are not judged");
});
test("a run the user stopped is never judged again", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "tests pass", autonomous: false, maxIterations: 10 });
	h.run.stop("the user ran /loop-goal stop");
	const reports = h.visible.length;
	for (let i = 0; i < 5; i++) await h.run.afterTick();
	assert.equal(h.gw.requests.length, 0);
	assert.equal(h.record?.phase, "stopped");
	assert.equal(h.visible.length, reports, "no late report for a run that is over");
});
test("the iteration cap stops the run with a reason", async () => {
	const h = loopGoalHarness();
	await h.run.start({ condition: "never", autonomous: false, maxIterations: 1 });
	const pending = h.run.afterTick();
	await flush();
	h.gw.respond(verified(0));
	await pending;
	assert.equal(h.record?.phase, "exhausted");
	assert.match(h.record?.stopReason ?? "", /iteration cap/);
	assert.equal(h.visible.filter((t) => t.includes("Loop goal stopped (exhausted)")).length, 1, "one report per outcome");
});
test("repeated stalls escalate through the configured tiers before giving up", async () => {
	const h = loopGoalHarness({ loopGoal: { tiers: ["@slow"], escalateAfterStalledTicks: 1 } });
	await h.run.start({ condition: "never", autonomous: false, maxIterations: 20 });

	for (let i = 0; i < 2; i++) {
		const pending = h.run.afterTick();
		await flush();
		h.gw.respond(verified(0.5));
		await pending;
	}
	assert.deepEqual(h.escalations, ["@slow"]);
	assert.equal(h.record?.escalations, 1);
});
test("a run that escalated puts the session's model back when it ends", async () => {
	const h = loopGoalHarness({ loopGoal: { tiers: ["@slow"], escalateAfterStalledTicks: 1 } });
	await h.run.start({ condition: "never", autonomous: false, maxIterations: 20 });
	for (let i = 0; i < 3; i++) await scoreTick(h, 0.5);
	assert.equal(h.record?.phase, "stalled", "the one tier is spent");
	assert.deepEqual(h.escalations, ["@slow", "restore"]);

	const plain = loopGoalHarness();
	await plain.run.start({ condition: "never", autonomous: false, maxIterations: 20 });
	plain.run.stop("the user ran /loop-goal stop");
	assert.deepEqual(plain.escalations, [], "a run that never escalated has no model to put back");
});
test("escalation without configured tiers stops the stalled run", async () => {
	const h = loopGoalHarness({ loopGoal: { tiers: [], escalateAfterStalledTicks: 1 } });
	await h.run.start({ condition: "never", autonomous: false, maxIterations: 20 });
	for (let i = 0; i < 2; i++) {
		const pending = h.run.afterTick();
		await flush();
		h.gw.respond(verified(0.5));
		await pending;
	}
	assert.equal(h.record?.phase, "stalled");
});
test("a flat score is not a stall while the turns keep running tools", async () => {
	const h = loopGoalHarness({ loopGoal: { tiers: [], escalateAfterStalledTicks: 3 } });
	await h.run.start({ condition: "big refactor", autonomous: false, maxIterations: 20 });
	for (let i = 1; i <= 8; i++) {
		h.work.activity = i * 4;
		await scoreTick(h, 0.5);
	}
	assert.equal(h.record?.phase, "running");
	assert.equal(h.record?.stalledTicks, 0);
});
test("turns that run no tool and gain no score stall the run and release the gate", async () => {
	const h = loopGoalHarness({ loopGoal: { tiers: [], escalateAfterStalledTicks: 3 } });
	await h.run.start({ condition: "big refactor", autonomous: false, maxIterations: 20 });
	h.work.activity = 4;
	for (let i = 0; i < 3; i++) await scoreTick(h, 0.5);
	assert.equal(h.record?.phase, "running", "two idle turns are not yet a stall");
	await scoreTick(h, 0.5);
	assert.equal(h.record?.phase, "stalled");
	assert.equal(h.goal.goal?.status, "paused", "a run that gave up no longer blocks the stop");
	assert.equal(await h.goal.onStop({ messages: [] }), undefined);
});
test("a combined run refuses to start twice and validates its condition", async () => {
	const h = loopGoalHarness();
	assert.equal((await h.run.start({ condition: "  ", autonomous: false, maxIterations: 5 })).ok, false);
	assert.equal((await h.run.start({ condition: "first", autonomous: false, maxIterations: 5 })).ok, true);
	assert.equal(h.run.current?.phase, "running");
});

// ── ticker ────────────────────────────────────────────────────────────────────────────────
const phases = () => [{ name: "Work", tasks: [{ content: "write the parser", status: "in_progress" }, { content: "run the tests", status: "pending" }] }];

test("the ticker leaves a not-done item alone", async () => {
	const gw = fakeGateway();
	const client = new JudgeClient(gw);
	const pending = runTicker(client, cfgWith({}), undefined, { messages: [{ role: "assistant", content: "I will write it" }], phases: phases() }, () => 0);
	await flush();
	const body = gw.requests[0].body as { questions: Questions };
	gw.respond(answers(Object.fromEntries(Object.keys(body.questions).map((k) => [k, boolAnswer(0.1)]))));
	const verdict = await pending;
	assert.equal(verdict.confirmedDone.length, 0);
	assert.equal(Object.keys(verdict.updated.items).length, 2);
	assert.ok(Object.values(verdict.updated.items).every((i) => i.doneStreak === 0));
});
test("the ticker debounces a done verdict before confirming it", async () => {
	const cfg = cfgWith({ ticker: { debounceTicks: 2 } });
	const questionIds = (await (async () => {
		const gw = fakeGateway();
		const pending = runTicker(new JudgeClient(gw), cfg, undefined, { messages: [], phases: phases() }, () => 0);
		await flush();
		const body = gw.requests[0].body as { questions: Questions };
		gw.respond(answers(Object.fromEntries(Object.keys(body.questions).map((k) => [k, boolAnswer(0.9)]))));
		return Object.keys(body.questions);
	})());

	assert.equal(questionIds.length, 2);
	const gw2 = fakeGateway();
	const client = new JudgeClient(gw2);
	const first = runTicker(client, cfg, undefined, { messages: [], phases: phases() }, () => 0);
	await flush();
	gw2.respond(answers(Object.fromEntries(questionIds.map((k) => [k, boolAnswer(0.9)]))));
	const firstVerdict = await first;
	assert.equal(firstVerdict.confirmedDone.length, 0);
	assert.equal(firstVerdict.pending.length, 2);

	const gw3 = fakeGateway();
	const second = runTicker(new JudgeClient(gw3), cfg, firstVerdict.updated, { messages: [], phases: phases() }, () => 1);
	await flush();
	gw3.respond(answers(Object.fromEntries(questionIds.map((k) => [k, boolAnswer(0.9)]))));
	const secondVerdict = await second;
	assert.equal(secondVerdict.confirmedDone.length, 2);
});
test("each ticker question names its own item, and the task fields stay neutral", async () => {
	const gw = fakeGateway();
	const pending = runTicker(new JudgeClient(gw), cfgWith({}), undefined, { messages: [], phases: phases() }, () => 0);
	await flush();
	const body = gw.requests[0].body as { questions: Questions; state: JudgeState };
	const instructions = Object.values(body.questions).map((q) => q.instructions);
	assert.match(instructions[0], /<item>\nwrite the parser\n<\/item>/);
	assert.match(instructions[1], /<item>\nrun the tests\n<\/item>/);
	assert.equal(/parser|tests/.test(body.state.original_task + body.state.current_task), false, "an item in a task field reads as evidence it was done");
	gw.respond(answers(Object.fromEntries(Object.keys(body.questions).map((k) => [k, boolAnswer(0.1)]))));
	await pending;
});
test("a confirmed item is handed to the model once, through the todo tool's done op", async () => {
	const cfg = cfgWith({ ticker: { debounceTicks: 2 } });
	let previous: TickerRecord | undefined;
	const confirmed: number[] = [];
	for (let tick = 0; tick < 4; tick++) {
		const gw = fakeGateway();
		const pending = runTicker(new JudgeClient(gw), cfg, previous, { messages: [], phases: phases() }, () => tick);
		await flush();
		const body = gw.requests[0].body as { questions: Questions };
		gw.respond(answers(Object.fromEntries(Object.keys(body.questions).map((k) => [k, boolAnswer(0.9)]))));
		const verdict = await pending;
		previous = verdict.updated;
		confirmed.push(verdict.confirmedDone.length);
	}
	assert.deepEqual(confirmed, [0, 2, 0, 0], "an item the model has not ticked yet is not re-announced every turn");

	const prompt = tickerCommitPrompt([{ content: "write the parser" }]);
	assert.match(prompt, /`op: "done"` and `task` set to the item's exact text/);
	assert.match(prompt, /- write the parser/);
});
test("the ticker does nothing without a todo list", async () => {
	const gw = fakeGateway();
	const verdict = await runTicker(new JudgeClient(gw), cfgWith({}), undefined, { messages: [], phases: [] }, () => 0);
	assert.equal(verdict.confirmedDone.length, 0);
	assert.equal(gw.requests.length, 0, "no judge call without items");
});

// ── commands ──────────────────────────────────────────────────────────────────────────────
function commandHarness() {
	const h = loopGoalHarness();
	const sent: string[] = [];
	const ctx: CommandContext = {
		cfg: h.cfg,
		cfgPath: "/tmp/config.json",
		stateDir: "/tmp/state",
		goal: h.goal,
		loops: h.loops,
		loopGoal: {
			get: () => h.record,
			stop: (reason) => h.run.stop(reason),
			start: (input, opts) => h.run.start({ condition: input, autonomous: opts.autonomous, maxIterations: opts.maxIterations, budget: opts.budget }),
		},
		sendVisible: (t) => sent.push(t),
		sendVisibleTurn: (t) => sent.push(t),
		canWake: () => true,
		endNativeGoal: () => {},
		notify: () => {},
		updateStatus: () => {},
		branch: () => [msg("assistant", "did the work")],
		sessionId: () => "session-1",
		judgeUnavailable: () => false,
		now: () => 0,
	};
	return { ...h, ctx, sent, get record() { return h.record; } };
}

test("/loop-goal with no args shows usage", async () => {
	assert.match(await handleLoopGoalCommand("", commandHarness().ctx), /Usage:/);
});
test("/loop-goal <condition> starts a run and reports it", async () => {
	const h = commandHarness();
	const text = await handleLoopGoalCommand("all tests pass --max-iterations 3", h.ctx);
	assert.match(text, /Loop goal started/);
	assert.equal(h.record?.maxIterations, 3);
	assert.equal(h.record?.phase, "running");
});
test("running it again while active reports status instead of starting a second loop", async () => {
	const h = commandHarness();
	await handleLoopGoalCommand("first condition", h.ctx);
	const second = await handleLoopGoalCommand("second condition", h.ctx);
	assert.match(second, /already active/);
	assert.equal(h.record?.condition, "first condition");
});
test("a condition that starts with a subcommand word is a condition", async () => {
	for (const condition of ["stop the flaky test from failing", "status page returns 200", "clear the lint backlog", "help text lists every flag"]) {
		const h = commandHarness();
		assert.match(await handleLoopGoalCommand(condition, h.ctx), /Loop goal started/);
		assert.equal(h.record?.condition, condition);
		assert.equal(h.record?.phase, "running");
	}
});
test("a lone unknown word is reported, not run; -- makes anything the condition", async () => {
	const h = commandHarness();
	assert.match(await handleLoopGoalCommand("statsu", h.ctx), /Unknown subcommand "statsu"/);
	assert.equal(h.record, undefined);
	assert.match(await handleLoopGoalCommand("--max-iterations 3 -- status", h.ctx), /Loop goal started/);
	assert.equal(h.record?.condition, "status");
	assert.equal(h.record?.maxIterations, 3);

	const gated = commandHarness();
	await handleLoopGoalCommand("goal -- new users can sign up", gated.ctx);
	assert.equal(gated.goal.goal?.condition, "new users can sign up");
});
test("flag-shaped text inside a condition survives: after --, and -a anywhere", () => {
	const literal = parseFlags("--autonomous -- keep --budget   and --max-iterations in the docs");
	assert.equal(literal.condition, "keep --budget   and --max-iterations in the docs");
	assert.equal(literal.autonomous, true);
	assert.deepEqual(literal.errors, []);
	const short = parseFlags("make `ls -a` list dotfiles");
	assert.equal(short.condition, "make `ls -a` list dotfiles");
	assert.equal(short.autonomous, false);
});
test("/loop subcommand words only act on their own; followed by text they are the prompt", async () => {
	const h = commandHarness();
	await handleLoopCommand("5m ping", h.ctx);
	assert.match(await handleLoopCommand("stop the server when it goes idle", h.ctx), /Loop started: self-paced/);
	assert.equal(h.loops.active.length, 2, "the existing loop was not stopped");
	assert.equal(h.loops.dynamicLoop()?.prompt, "stop the server when it goes idle");
});
test("/loop-goal goal runs the gate alone, with visible acknowledgement", async () => {
	const h = commandHarness();
	const text = await handleLoopGoalCommand("goal DONE.txt exists", h.ctx);
	assert.equal(text, "", "the acknowledgement is sent as a message");
	assert.ok(h.sent.some((t) => t.includes("Goal set")));
	assert.equal(h.goal.goal?.status, "active");
	assert.equal(h.record, undefined, "no loop-goal run is created");
});
test("/loop-goal loop starts a loop without a gate", async () => {
	const h = commandHarness();
	const text = await handleLoopGoalCommand("loop 5m ping", h.ctx);
	assert.match(text, /Loop started: every 5 minutes/);
	assert.equal(h.loops.active.length, 1);
	assert.equal(h.goal.goal, undefined);
});
test("/loop-goal stop clears the loop, the run and the gate", async () => {
	const h = commandHarness();
	await handleLoopGoalCommand("condition x", h.ctx);
	const text = await handleLoopGoalCommand("stop", h.ctx);
	assert.match(text, /Stopped/);
	assert.equal(h.loops.active.length, 0);
	assert.equal(h.record?.phase, "stopped");
	assert.equal(h.goal.goal?.status, "cleared");
});
test("/loop-goal pause and resume control the gate", async () => {
	const h = commandHarness();
	await handleLoopGoalCommand("goal x", h.ctx);
	assert.match(await handleLoopGoalCommand("pause", h.ctx), /paused/);
	assert.equal(h.goal.goal?.status, "paused");
	assert.equal(await handleLoopGoalCommand("resume", h.ctx), "", "resuming is announced as a message that starts a turn");
	assert.ok(h.sent.includes("Goal resumed."));
	assert.equal(h.goal.goal?.status, "active");
});
test("/loop-goal status and config print the effective state", async () => {
	const h = commandHarness();
	const status = await handleLoopGoalCommand("status", h.ctx);
	assert.match(status, /judge @judge/);
	assert.match(status, /goal: none active/);
	const config = await handleLoopGoalCommand("config", h.ctx);
	assert.match(config, /effective config/);
	assert.match(config, /"successScore": 3/);
});
test("/loop-goal flags are parsed and validated", () => {
	const flags = parseFlags("fix the build --autonomous --max-iterations 7 --budget 120000");
	assert.equal(flags.condition, "fix the build");
	assert.equal(flags.autonomous, true);
	assert.equal(flags.maxIterations, 7);
	assert.equal(flags.budget, 120000);
	const bad = parseFlags("x --max-iterations nope");
	assert.equal(bad.maxIterations, undefined);
	assert.equal(bad.errors.length, 1);
});
test("/loop-goal loop with an empty prompt shows usage", async () => {
	assert.match(await handleLoopCommand("", commandHarness().ctx), /Usage: \/loop/);
	assert.match(await handleLoopCommand("5m", commandHarness().ctx), /Usage: \/loop/);
});
test("/loop stop with nothing scheduled is a no-op message", async () => {
	assert.match(await handleLoopCommand("stop", commandHarness().ctx), /No loop is scheduled/);
});
test("/loop list shows the armed cadence", async () => {
	const h = commandHarness();
	await handleLoopCommand("5m ping", h.ctx);
	const list = await handleLoopCommand("list", h.ctx);
	assert.match(list, /fixed · every 5 minutes/);
});

// ── ui ───────────────────────────────────────────────────────────────────────────────────
test("the status chip reflects whatever is active", () => {
	assert.equal(renderChip({ now: 0 }), undefined);
	const chip = renderChip({
		now: 0,
		goal: { iterations: 2, max: 25, status: "active" },
		loop: { nextFireAt: 120_000, cadence: "every 5 minutes", ticks: 3 },
		loopGoal: { iteration: 2, max: 30, score: null, phase: "running" },
	});
	assert.match(chip ?? "", /◈ loop-goal 2\/30/);
	assert.match(chip ?? "", /◈ goal 2\/25/);
	assert.match(chip ?? "", /◈ loop every 5 minutes · in 2m/);
	assert.equal(humanDelta(-5), "now");
	assert.equal(humanDelta(30_000), "in 30s");
	assert.equal(humanDelta(3 * 86_400_000), "in 3d");
});
test("the status report renders goal, loops and ticker sections", () => {
	const ticker: TickerRecord = {
		updatedAt: 0,
		items: { "Work::one": { key: "Work::one", content: "one", doneStreak: 2, notDoneStreak: 0, lastJudged: true, evidence: "p=0.9" } },
	};
	const text = statusReport({
		cfg: cfgWith({}),
		cfgPath: "/tmp/c.json",
		stateDir: "/tmp/s",
		goal: { id: "g", condition: "c", status: "active", createdAt: 0, updatedAt: 0, lastReason: "not yet", iterations: 3, maxIterations: 25, judgeErrors: 0 },
		loops: [],
		ticker,
		judgeUnavailable: false,
		sessionId: "s1",
		now: 0,
	});
	assert.match(text, /goal active: c/);
	assert.match(text, /iterations 3\/25/);
	assert.match(text, /ticker: 1\/1 item\(s\) judged done/);
	assert.match(text, /\[x\] one/);
});

// ── entry wiring ──────────────────────────────────────────────────────────────────────────
/** A host just real enough to drive `index.ts`: events, the command, the message log, the journal. */
function fakeSession(sessionId: string, journal: BranchEntryLike[] = [], gw: GatewayTransport = fakeGateway(), goalMode?: FakeGoalMode) {
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const sent: Array<{ content: string; triggerTurn: boolean }> = [];
	/** Text the extension submitted as the prompt's own input. */
	const prompts: string[] = [];
	const timers = new Set<{ fn: () => void; ms: number }>();
	/** Whether the fake host reports a turn in progress. */
	const turn = { running: false };
	let command: { handler(args: string, ctx: unknown): Promise<void> } | undefined;
	let loopSchedule: { execute(id: string, params: unknown): Promise<unknown> } | undefined;
	let active = ["read"];
	const anySchema: unknown = new Proxy(() => {}, { get: () => anySchema, apply: () => anySchema });
	const pi = {
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => void (handlers[name] = fn),
		registerCommand: (_name: string, c: typeof command) => void (command = c),
		registerTool: (tool: typeof loopSchedule) => void (loopSchedule = tool),
		registerMessageRenderer: () => {},
		zod: anySchema,
		sendMessage: (m: { content: string }, o: { triggerTurn: boolean }) => void sent.push({ content: m.content, triggerTurn: o.triggerTurn }),
		sendUserMessage: (content: string) => void prompts.push(content),
		appendEntry: (customType: string, data: unknown) => void journal.push({ type: "custom", customType, data: structuredClone(data) }),
		getActiveTools: () => active,
		setActiveTools: async (tools: string[]) => void (active = tools),
		logger: {},
	};
	const ctx = {
		agent: { kind: "main" },
		hasUI: false,
		ui: { supportsEditor: false, notify: () => {}, setStatus: () => {} },
		cwd: "/work",
		sessionManager: { getBranch: () => journal, getSessionId: () => sessionId },
		isIdle: () => !turn.running,
		mode: "tui",
		sessionModes: goalMode,
		setTimeout: (fn: () => void, ms: number) => {
			const handle = { fn, ms };
			timers.add(handle);
			return handle;
		},
		clearTimer: (handle: { fn: () => void; ms: number }) => void timers.delete(handle),
	};
	registerLoopGoal(pi as never, gw);
	return {
		sent,
		journal,
		timers,
		turn,
		/** Switch the fake host to another run mode (`print`, `rpc`). */
		as: (mode: string) => void (ctx.mode = mode),
		/** An ACP client as the host presents it: RPC mode, a UI, no composer. */
		asAcp: () => {
			ctx.mode = "rpc";
			ctx.hasUI = true;
		},
		prompts,
		/** Run the extension's idle checks that are due (its short poll timers), not the loop wakeups. */
		poll: () => {
			for (const timer of [...timers]) if (timer.ms < 1000) timer.fn();
		},
		start: () => handlers.session_start({}, ctx),
		emit: (name: string, event: unknown) => handlers[name](event, ctx),
		/** The model calling `loop_schedule`. */
		tool: (params: unknown) => loopSchedule!.execute("call", params),
		goal: () => projectGoal(journal),
		stop: () => handlers.session_stop({ signal: new AbortController().signal, messages: [], last_assistant_message: { content: "done", stopReason: "stop" } }, ctx),
		agentEnd: () => handlers.agent_end({}, ctx),
		shutdown: () => handlers.session_shutdown({}, ctx),
		cmd: (args: string) => command!.handler(args, ctx),
		run: () => projectLoopGoal(journal),
	};
}

/** omp's `ctx.sessionModes`, goal part: refuses while a turn runs, as the host does. */
interface FakeGoalMode {
	calls: string[];
	getState(): { goal: "inactive" | "active" | "paused" };
	set(request: { mode: string; action: string; objective?: string }): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
}

function fakeGoalMode(isBusy: () => boolean): FakeGoalMode {
	let goal: "inactive" | "active" | "paused" = "inactive";
	const calls: string[] = [];
	return {
		calls,
		getState: () => ({ goal }),
		set: async (request) => {
			if (isBusy()) {
				calls.push(`${request.action} (busy)`);
				return { ok: false, code: "busy", message: "a turn is running" };
			}
			calls.push(request.action);
			goal = request.action === "drop" ? "inactive" : request.action === "pause" ? "paused" : "active";
			return { ok: true };
		},
	};
}

test("print mode has no transcript view: a command answers on stdout, reports go to stderr, nothing waits for idle", async () => {
	const gw = fakeGateway();
	const s = fakeSession("wire-print", [], gw);
	s.as("print");
	const out: string[] = [];
	const err: string[] = [];
	const stdout = process.stdout.write;
	const stderr = process.stderr.write;
	process.stdout.write = ((chunk: string) => (out.push(chunk), true)) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string) => (err.push(chunk), true)) as typeof process.stderr.write;
	try {
		await s.start();
		await s.cmd("status");
		await s.cmd("goal DONE.txt exists");
		// The stop hook runs inside the one turn; the process exits right after it.
		s.turn.running = true;
		const stopping = s.stop();
		await flush();
		gw.respond(answers({ [Q.gate]: boolAnswer(0.97) }));
		await stopping;
	} finally {
		process.stdout.write = stdout;
		process.stderr.write = stderr;
	}
	assert.match(out.join(""), /^loop-goal · judge @judge/);
	assert.match(err.join(""), /Goal met: DONE\.txt exists/);
	assert.equal(s.sent.some((m) => m.content.startsWith("loop-goal ·") || m.content.startsWith("Goal met")), false, "a transcript message would never be seen");
	await s.shutdown();
});
test("on an ACP client work starts inside the prompt that asked for it, and a scheduled wait is refused", async () => {
	const gw = fakeGateway();
	const s = fakeSession("wire-acp", [], gw);
	s.asAcp();
	await s.start();
	await s.cmd("goal DONE.txt exists");
	assert.equal(s.prompts.length, 1, "sent as the prompt's own input: a turn the extension starts itself runs after the client was already answered");
	assert.match(s.prompts[0], /^Goal set: DONE\.txt exists/);
	assert.equal(s.sent.some((m) => m.triggerTurn), false);

	await s.cmd("new the deploy is live");
	assert.match(s.prompts[1], /<stop_condition>\nthe deploy is live\n<\/stop_condition>/);
	s.turn.running = true;
	await s.tool({ delaySeconds: 90, reason: "waiting for the deploy" });
	const stopping = s.stop();
	await flush();
	gw.respond(verified(0.25));
	const decision = (await stopping) as { decision?: string; reason?: string } | undefined;
	assert.equal(decision?.decision, "block", "the client would have to prompt again for the wakeup to run");
	assert.match(decision?.reason ?? "", /will not start a turn: do not wait/);

	// A wakeup is not a command: it has no prompt to join, and is left for the host to hold.
	s.turn.running = false;
	[...s.timers].find((t) => t.ms >= 1000)!.fn();
	assert.equal(s.prompts.length, 2);

	// A repeating loop would run once and then claim a schedule nothing can keep.
	await s.cmd("stop");
	await s.cmd("loop 5m check the deploy");
	assert.match(s.prompts[2], /^check the deploy\n\n\(This was asked for as a repeating loop, but this session cannot be woken/);
	await s.cmd("loop list");
	assert.equal(s.sent.at(-1)?.content, "No loop is scheduled in this session.");
	await s.shutdown();
});
test("a message raised while a turn runs waits for the session to go idle, and starts no turn", async () => {
	const s = fakeSession("wire-idle");
	await s.start();
	await s.cmd("loop 5m ping");
	s.turn.running = true;
	await s.cmd("loop stop");
	assert.equal(s.sent.some((m) => m.content.startsWith("Loop stopped")), false, "posted mid-turn, the host queues it and runs a turn for it");
	s.poll();
	assert.equal(s.sent.some((m) => m.content.startsWith("Loop stopped")), false, "still busy");
	s.turn.running = false;
	s.poll();
	const shown = s.sent.filter((m) => m.content.startsWith("Loop stopped"));
	assert.deepEqual(shown.map((m) => m.triggerTurn), [false]);
	await s.shutdown();
});
test("goal mode is driven directly where the host allows it: entered on arming, dropped once the gate is met", async () => {
	const gw = fakeGateway();
	const busy = { running: false };
	const mode = fakeGoalMode(() => busy.running);
	const s = fakeSession("wire-native-direct", [], gw, mode);
	await s.start();
	await s.cmd("goal DONE.txt exists");
	assert.deepEqual(mode.calls, ["enter"]);

	// The stop hook runs inside the turn, where goal mode refuses changes.
	busy.running = s.turn.running = true;
	const stopping = s.stop();
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.97) }));
	assert.equal(await stopping, undefined);
	assert.deepEqual(mode.calls, ["enter"], "nothing is asked of goal mode mid-turn");
	busy.running = s.turn.running = false;
	await s.agentEnd();
	s.poll();
	await flush();
	assert.deepEqual(mode.calls, ["enter", "drop"]);
	assert.equal(s.sent.some((m) => /goal\(\{op:/.test(m.content) || /Call the `goal` tool/.test(m.content)), false, "the model is never asked to run goal mode");
	await s.shutdown();
});
test("a loop-goal run does not enter goal mode, and a scheduled wait ends its turn through the real stop hook", async () => {
	const gw = fakeGateway();
	const mode = fakeGoalMode(() => false);
	const s = fakeSession("wire-wait", [], gw, mode);
	await s.start();
	await s.cmd("the deploy is live");
	assert.deepEqual(mode.calls, [], "goal mode would start a new turn the moment the waiting one ended");
	s.turn.running = true;
	await s.tool({ delaySeconds: 90, reason: "waiting for the deploy" });
	const stopping = s.stop();
	await flush();
	gw.respond(verified(0.25));
	assert.equal(await stopping, undefined, "the scheduled wait lets the stop through");
	assert.equal(gw.requests.length, 1);
	assert.equal(s.goal()?.status, "active");
	assert.equal(s.run()?.phase, "running");
	s.turn.running = false;
	await s.agentEnd();

	// The wakeup is the run's next iteration.
	const ticks = () => s.sent.filter((m) => m.content.includes("<stop_condition>")).length;
	assert.equal(ticks(), 1);
	[...s.timers].find((t) => t.ms >= 1000)!.fn();
	assert.equal(ticks(), 2);
	assert.equal(s.run()?.iteration, 2);
	await s.shutdown();
});
test("with no native goal running, nothing asks the model to complete or drop one", async () => {
	const gw = fakeGateway();
	const s = fakeSession("wire-native-absent", [], gw);
	await s.start();
	await s.cmd("goal DONE.txt exists");
	// The model was asked to arm goal mode and never did: no `goal_updated` arrives.
	const stopping = s.stop();
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.97) }));
	await stopping;
	await s.agentEnd();
	assert.equal(s.goal()?.status, "met");
	assert.equal(s.sent.some((m) => m.content.includes('goal({op:"complete"})')), false, "it would be answered in place of the user's next prompt");

	await s.cmd("goal another condition here");
	await s.cmd("clear");
	assert.equal(s.sent.some((m) => m.content.includes('goal({op:"drop"})')), false);
	await s.shutdown();
});
test("without direct control, a native goal the host reported is completed by instruction", async () => {
	const gw = fakeGateway();
	const s = fakeSession("wire-native-instructed", [], gw);
	await s.start();
	await s.cmd("goal DONE.txt exists");
	await s.emit("goal_updated", { goal: { status: "active", objective: "x" } });
	const stopping = s.stop();
	await flush();
	gw.respond(answers({ [Q.gate]: boolAnswer(0.97) }));
	await stopping;
	assert.equal(s.sent.filter((m) => m.content.includes('goal({op:"complete"})')).length, 1);
	await s.shutdown();
});
test("command output is shown without starting a model turn; only work does", async () => {
	const s = fakeSession("wire-status");
	await s.start();
	await s.cmd("goal DONE.txt exists");
	await s.cmd("status");
	await s.cmd("pause");
	const turnFor = (pattern: RegExp) => s.sent.find((m) => pattern.test(m.content))?.triggerTurn;
	assert.equal(turnFor(/^Goal set:/), true, "arming a gate gets work moving");
	assert.equal(turnFor(/^loop-goal · judge/), false, "a status report must not cost a turn the gate then judges");
	assert.equal(turnFor(/^Goal paused/), false);
	await s.cmd("resume");
	assert.equal(turnFor(/^Goal resumed/), true);
	await s.shutdown();
});
test("resuming a session keeps its loop-goal run running, with its loop armed", async () => {
	const first = fakeSession("wire-resume");
	await first.start();
	await first.cmd("fix the build");
	assert.equal(first.run()?.phase, "running");

	const resumed = fakeSession("wire-resume", first.journal);
	await resumed.start();
	assert.equal(resumed.run()?.phase, "running");
	assert.equal(resumed.timers.size, 1, "the persisted wakeup is armed again");
	await first.shutdown();
	await resumed.shutdown();
});

test("a final report reaches the transcript exactly once, whichever path ends the run", async () => {
	const reports = (s: { sent: Array<{ content: string }> }) => s.sent.filter((m) => /^Loop goal (stopped|reached)/.test(m.content)).length;

	// Ended by a command: no stop is in flight, so the report is shown at once and never again.
	const stopped = fakeSession("wire-report-stop");
	await stopped.start();
	await stopped.cmd("fix the build");
	await stopped.cmd("stop");
	assert.equal(reports(stopped), 1);
	await stopped.agentEnd();
	stopped.poll();
	assert.equal(reports(stopped), 1);
	await stopped.shutdown();

	// Ended inside `session_stop`: held until the stop settles, then shown once.
	const gw = fakeGateway();
	const finished = fakeSession("wire-report-verified", [], gw);
	await finished.start();
	await finished.cmd("fix the build");
	const stopping = finished.stop();
	await flush();
	gw.respond(verified(1, 0.97));
	assert.equal(await stopping, undefined, "a verified run lets the session stop");
	assert.equal(finished.run()?.phase, "succeeded");
	assert.equal(reports(finished), 0, "nothing visible is sent from inside the stop hook");
	await finished.agentEnd();
	assert.equal(reports(finished), 0, "nor while the host is still settling the turn");
	finished.poll();
	await finished.agentEnd();
	finished.poll();
	assert.equal(reports(finished), 1);
	await finished.shutdown();

	const later = fakeSession("wire-report-verified", finished.journal);
	await later.start();
	await later.agentEnd();
	later.poll();
	assert.equal(reports(later), 0, "a delivered report is not replayed by a later session");
	await later.shutdown();
});
test("a stop where the gate question passes but the score falls short is blocked, with nothing announced", async () => {
	const gw = fakeGateway();
	const s = fakeSession("wire-one-verdict", [], gw);
	await s.start();
	await s.cmd("fix the build");
	const stopping = s.stop();
	await flush();
	gw.respond(verified(0.5, 0.93));
	const decision = (await stopping) as { decision?: string; reason?: string } | undefined;
	assert.equal(decision?.decision, "block");
	assert.match(decision?.reason ?? "", /verifier scored 2\/4 \(needs 3\), stop gate satisfied \(p=0\.93\)/);
	assert.equal(gw.requests.length, 1, "the stop cost one judge request, not one per verdict");
	assert.equal(s.goal()?.status, "active");
	assert.equal(s.run()?.phase, "running");
	assert.equal(s.sent.some((m) => m.content.startsWith("Goal met")), false);
	await s.shutdown();
});
test("a native goal the worker drops does not release the gate; one the user drops does", async () => {
	const s = fakeSession("wire-native-drop");
	await s.start();
	await s.cmd("goal DONE.txt exists");

	await s.emit("tool_call", { toolName: "goal", input: { op: "drop" } });
	await s.emit("goal_updated", { goal: null });
	await s.emit("tool_result", { toolName: "goal" });
	assert.equal(s.goal()?.status, "active", "the worker cannot switch off the gate that judges it");

	await s.emit("goal_updated", { goal: null });
	assert.equal(s.goal()?.status, "cleared", "dropping the goal from the host's own UI still frees the session");
	await s.shutdown();
});
test("the ticker only judges while a goal, run or loop is active", async () => {
	const todo = { type: "message", message: { role: "toolResult", details: { op: "init", phases: phases() } } } as BranchEntryLike;
	const gw = fakeGateway();
	const s = fakeSession("wire-ticker", [todo], gw);
	await s.start();
	await s.agentEnd();
	assert.equal(gw.requests.length, 0, "a plain session with a todo list costs no judge call");

	await s.cmd("goal DONE.txt exists");
	const ended = s.agentEnd();
	await flush();
	assert.equal(gw.requests.length, 1);
	const body = gw.requests[0].body as { questions: Questions };
	gw.respond(answers(Object.fromEntries(Object.keys(body.questions).map((k) => [k, boolAnswer(0.1)]))));
	await ended;
	await s.shutdown();
});
test("a finished todo list costs neither a judge call nor a journal entry per turn", async () => {
	const done = { type: "message", message: { role: "toolResult", details: { op: "done", phases: [{ name: "Work", tasks: [{ content: "write the parser", status: "completed" }] }] } } } as BranchEntryLike;
	const gw = fakeGateway();
	const s = fakeSession("wire-ticker-idle", [done], gw);
	await s.start();
	await s.cmd("loop 30m ping");
	const before = s.journal.length;
	await s.agentEnd();
	await s.agentEnd();
	assert.equal(gw.requests.length, 0);
	assert.equal(s.journal.length, before);
	await s.shutdown();
});
test("each session persists its own loops; one session's writes never drop another's", async () => {
	const a = fakeSession("wire-loops-a");
	const b = fakeSession("wire-loops-b");
	await a.start();
	await b.start();
	await a.cmd("loop 5m check the deploy");
	await b.cmd("loop 10m babysit prs");
	await b.cmd("loop stop");

	const resumedA = fakeSession("wire-loops-a");
	await resumedA.start();
	assert.equal(resumedA.timers.size, 1, "session a's loop survived session b starting and stopping its own");
	const resumedB = fakeSession("wire-loops-b");
	await resumedB.start();
	assert.equal(resumedB.timers.size, 0, "a stopped loop stays stopped");
	for (const s of [a, b, resumedA, resumedB]) await s.shutdown();
});

// ── runner ────────────────────────────────────────────────────────────────────────────────
let failed = 0;
for (const [name, fn] of tests) {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (err) {
		failed++;
		console.error(`FAIL ${name}\n     ${(err as Error)?.stack ?? err}`);
	}
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) throw new Error(`${failed} test(s) failed`);
