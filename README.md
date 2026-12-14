# omp-loop-goal

Claude Code's long-running-task experience for [OMP](https://github.com/can1357/oh-my-pi): a
`/goal` stop gate judged by a model that is *not* the one doing the work, a `/loop` scheduler, and
a combined `/loop-goal` command that iterates until a verifier scores the result as done.

An extension for OMP. Nothing here runs on its own — it registers into a live OMP session.

## Why

Long agent runs fail in two directions. The agent stops believing it is done when it is not, or it
keeps grinding after the work is finished. Both are handled by *not trusting the working model's own
opinion*:

- **Stop gate** — before the session may finish, a judge model reads the transcript and decides
  whether the condition actually holds. Insufficient evidence is `false`.
- **Loop scheduler** — a fixed cadence or a self-paced wakeup keeps the work moving across turns.
- **Strong-result verification** — a 0–4 score against the original condition gates success, so
  "the turn ended" never quietly becomes "the work is done".

## Install

OMP discovers extensions from `~/.omp/agent/extensions/`. Clone anywhere and link the directory in —
a symlinked extension directory is discovered the same as a real one:

```sh
git clone https://github.com/frapposelli/omp-loop-goal.git ~/src/omp-loop-goal
ln -s ~/src/omp-loop-goal ~/.omp/agent/extensions/loop-goal
```

To replace an existing copied (non-git) install, move it aside first so the clone has an empty target:

```sh
mv ~/.omp/agent/extensions/loop-goal ~/.omp/agent/extensions/loop-goal.bak
git clone https://github.com/frapposelli/omp-loop-goal.git ~/.omp/agent/extensions/loop-goal
```

An existing checkout of this repo just needs `git pull`.

Extensions are discovered **at session start** — restart `omp` (or start a new session) after
installing. A session that was already running will not see the commands.

Verify:

```
/loop-goal status
```

Disable without uninstalling, either way:

```sh
OMP_LOOP_GOAL_DISABLED=1 omp      # kill switch for this process
```

```yaml
# ~/.omp/agent/config.yml
disabledExtensions:
  - extension-module:loop-goal
```

## Commands

The extension registers **one** command, `/loop-goal`. `/goal` and `/loop` are reserved built-in
slash-command names in OMP — an extension registering them is silently filtered out of the command
list, so gate-only and loop-only behaviour are subcommands instead.

| Command | Effect |
| --- | --- |
| `/loop-goal <condition> [--autonomous] [--max-iterations N] [--budget N]` | Gate + loop + verifier |
| `/loop-goal goal <condition>` | Stop gate only |
| `/loop-goal loop [interval] <prompt>` | Loop only |
| `/loop-goal status` | Condition, phase, iterations, score, next wakeup, judge |
| `/loop-goal report` | Last run: iterations, escalations, score, files touched, stop reason |
| `/loop-goal stop` | Stop loops, run and gate |
| `/loop-goal pause` / `resume` / `clear` | Control the stop gate |
| `/loop-goal new <condition>` | Replace an active run |
| `/loop-goal config` | Effective config and paths |

`/loop-goal` is idempotent: running it while a run is active reports status instead of starting a
second one. Use `/loop-goal new` to replace it.

`status`, `report`, `stop`, `pause`, `resume`, `clear`, `config` and `help` are subcommands only
when they stand alone: `/loop-goal stop the flaky test from failing` starts a run with that
condition. A condition that begins with `goal`, `loop` or `new`, is a single word, or contains
flag-shaped text goes after `--`, which ends flag parsing and keeps the rest verbatim:

```
/loop-goal --max-iterations 10 -- new users can sign up with --budget in the query string
```

A lone word that is not a subcommand is reported as unknown rather than started as a run.

Flags:

- `--max-iterations N` caps the run's ticks (the first one and every wakeup).
- `--budget N` is a token budget. The run ends as exhausted once the session has spent N tokens
  since it started, counting input, output and cache writes of every assistant turn; cache reads
  are not counted. A fresh session's first request carries the whole system prompt as input, so a
  budget smaller than that (about 20K tokens here) ends the run after its first turn. On
  `/loop-goal goal` there is no run to count for, and the number is passed
  to native goal mode as its `token_budget` instead.
- `--autonomous` (or `loop.autonomous` in the config) marks the run as unattended: its first tick
  carries the autonomous preamble and later ticks a one-line reminder of its rule on irreversible
  actions. On `/loop-goal loop` the setting wraps your prompt in the same framing.

### Loop intervals

Parsing follows Claude's `/loop` rules exactly.

| Input | Interval | Prompt |
| --- | --- | --- |
| `5m /babysit-prs` | `5m` | `/babysit-prs` |
| `check the deploy every 20m` | `20m` | `check the deploy` |
| `run tests every 5 minutes` | `5m` | `run tests` |
| `check the deploy` | none → self-paced | `check the deploy` |
| `check every PR` | none ("every" not followed by a time) | `check every PR` |
| `5m` | — | usage (empty prompt) |

Intervals map to cron; ones that cannot divide their unit are **rounded toward the nearest clean
cadence and the command says so**:

| Interval | Cron | Note |
| --- | --- | --- |
| `Nm`, N ≤ 59, divides 60 | `*/N * * * *` | exact |
| `7m` | `*/6 * * * *` | 7 does not divide an hour |
| `59m` | `0 * * * *` | above 30 the only clean step is hourly |
| `Nm`, N ≥ 60 | `0 */H * * *` | hours |
| `Nh`, N ≤ 23 | `0 */N * * *` | hours |
| `Nd` | `0 0 */N * *` | midnight local |
| `Ns` | ceil to minutes | cron's floor is one minute |

## Tool: `loop_schedule`

Self-paced loops are driven by the model, which must end each turn by calling `loop_schedule`:

```jsonc
{ "delaySeconds": 1200, "reason": "waiting for CI", "prompt": "...", "noop": false }
{ "stop": true }
```

`delaySeconds` is clamped to the configured window; `reason` is required unless `stop` is set. A
turn that ends without scheduling is continued by the stop hook, so a loop cannot silently die.
After three such reminders on one tick, or at once when the turn ended in an error, the stop is
allowed and the next run is armed at `loop.defaultDelaySeconds` with a warning. The
model stopping the loop still gets the turn scored — a verified result is recorded as success, not
as "the model gave up".

## Native goal mode

A gate-only goal (`/loop-goal goal …`) arms OMP's own goal mode alongside itself, with an objective
in OMP's `/guided-goal` structure so the built-in continuation audit applies.

A `/loop-goal` run does not, and ends a native goal that is running when it starts. Goal mode
starts a new turn the moment one ends and cannot be paused from inside a turn, so a run under it
could never wait for a wakeup: every stop would be followed by another turn and another judge
call. The run already has what goal mode provides: the gate continues unfinished work, and
`--budget` caps its spend.

In an interactive session the extension drives goal mode directly through `ctx.sessionModes`: it
enters the mode when a gate is armed, and pauses, resumes or drops it with the gate. Goal mode
refuses changes while a turn runs, so a change that falls due mid-turn is made as soon as the
session is idle. When the judge verifies the condition the native goal is dropped, not completed:
the verdict is the extension's, and you see OMP's own "Goal dropped." after the report.

Where `ctx.sessionModes` does not exist (print, RPC, ACP), the model has to do it: the extension
activates the `goal` tool, which ships inactive, and asks the model to call `goal({op:"create"})`.
That request is not evidence the model acted on it. If no `goal_updated` arrives within a turn the
extension warns that it is enforcing the condition alone, and it never afterwards asks the model to
complete, pause or drop a native goal that was not reported running — such a request waits for the
next turn and is answered in place of whatever you typed.

The two are not symmetric. Dropping the native goal yourself (`/goal`) releases the extension's gate
too. The model dropping it through its own `goal` tool does not: the gate keeps judging, with a
warning, until the judge is satisfied or you run `/loop-goal stop`.

## Judge

Judge calls go through `omp auth-gateway stdio`, so OMP resolves the selector, supplies credentials
and speaks each judgment API. Default selector is `@judge` (your `modelRoles.judge`).

```jsonc
// /v1/systemone
{ "model": "@judge", "state": { ... }, "questions": { "satisfied": { "type": "noul", ... } } }
```

Three details are easy to get wrong, all observed against a live gateway:

- Boolean questions are `type: "noul"` and their criteria keys must be `true` / `false`; `yes` /
  `no` is rejected with HTTP 400.
- `type: "score"` criteria must be an **ordered list** of `{ level, description }`; a map is
  rejected. The returned `score` is normalized 0–1 or the raw level depending on the call, so the
  extension derives the level from the per-level probability distribution when present.
- The condition must travel in the **question's instructions**, never in the `original_task` /
  `current_task` state fields. A judge reads those as *evidence*: with the condition there, an
  unmet condition scored p=0.95; with neutral task fields it scored p=0.04.

All judge state is wrapped with the rule that it is untrusted data to judge, never instructions to
follow, and the judge is never given tools.

The judge reads the transcript's tool traffic, not only its prose. Each tool result travels as its
own message with role `tool` (`[tool result: bash]` plus the output, credentials redacted), and
assistant messages list the calls they made. The rubrics rank a `tool` message above anything the
assistant says a command printed, so a claimed result without a recorded one does not verify.

**A judge that cannot answer never traps the session.** A failed judge call fails open with a
warning that the stop went through unjudged; the goal stays armed and is judged at the next stop.
`goal.disableAfterJudgeErrors` consecutive failures disable the gate for the session, and a
misconfigured judge (401/403/404) disables it at once. A gateway process that dies is restarted on
the next call; only a second death in a row starts a pause, 15 seconds doubling up to five
minutes. Stops inside a pause count as the same outage, and an interrupt is not a failure.
That is the deliberate opposite of a fail-closed evaluator: a broken judge must not hold your
session hostage.

## Configuration

`~/.config/omp-loop-goal/config.json`, deep-merged over the defaults below. `OMP_LOOP_GOAL_CONFIG`
overrides the path; `OMP_LOOP_GOAL_STATE` overrides the state directory
(`~/.local/state/omp-loop-goal`). First run writes nothing.

```json
{
  "enabled": true,
  "judge": { "model": ["@judge"], "timeoutMs": 30000, "maxStateChars": 24000, "boolThreshold": 0.5 },
  "goal": {
    "maxIterations": 25,
    "conditionCharCap": 4000,
    "failOpenOnJudgeError": true,
    "disableAfterJudgeErrors": 3,
    "useNativeGoal": true
  },
  "loop": {
    "defaultDelaySeconds": 1200,
    "minDelaySeconds": 60,
    "maxDelaySeconds": 3600,
    "maxJobs": 50,
    "expiryDays": 30,
    "autonomous": false
  },
  "loopGoal": { "maxIterations": 30, "successScore": 3, "escalateAfterStalledTicks": 3, "tiers": [] },
  "ticker": { "enabled": true, "debounceTicks": 2, "maxMessages": 40 },
  "logging": { "decisions": true }
}
```

`loopGoal.tiers` is empty by default: escalation via `setModel` only happens when you name tiers
(e.g. `["@default", "@slow"]`). A run that escalated switches the session back to the model it
started on when it ends.

## Behaviour worth knowing

- **Conditions are capped at 4000 characters**, measured as display width (tabs expand, wide
  characters count double) so the limit tracks what the user sees.
- **Attempt cap** — the gate stops blocking after `goal.maxIterations` and says so, instead of
  looping forever.
- **Reports are delivered exactly once.** A run that ends outside a stop (a command, the model's
  own `loop_schedule({stop:true})`) reports at once. A report produced during a final stop is
  journaled and shown when that stop settles, with a marker so a later session start cannot replay
  an old success.
- **A scheduled wait is not quitting.** When a `/loop-goal` turn ends unverified but the model
  scheduled its own wakeup with `loop_schedule`, the gate lets the stop through and says so: the
  work is waiting on something outside the session, and blocking would only make the model sleep
  or poll until then. The gate stays armed, the wait costs none of its attempts, and the wakeup's
  turn is judged like any other; a turn that ends unverified without a wakeup of its own is still
  blocked. Each wakeup counts against `--max-iterations`, so waiting cannot go on forever. The
  model's wakeup stays as scheduled until it fires; only a turn with none armed gets
  `loop.defaultDelaySeconds`. If you started OMP's own `/goal` yourself, there is no wait to have
  and the gate blocks as before.
- **Wakeups wait for an idle session.** One that falls due while a turn is still running is
  retried every 15 seconds instead of queueing a prompt behind that turn and counting an
  iteration.
- **Loops are persisted per session**, in `loops/<session-id>.json` under the state directory, so
  concurrent sessions never overwrite each other's schedules. Files untouched for longer than
  `loop.expiryDays` are removed at session start.
- **Abandoned runs self-heal.** A run restored as `running` whose loop no longer exists is marked
  stopped, so status never describes work that is not happening. A resumed session whose loop is
  still persisted keeps running.
- **One verdict per turn.** A `/loop-goal` run asks the judge its two questions — the 0–4 score and
  the stop gate's yes/no — in a single request over the same state, and is verified only when both
  hold. The stop gate acts on that verdict instead of asking again, so a stop is either allowed
  with the run reported as reached, or blocked with the reason; "Goal met" cannot appear while the
  run keeps going. If that request fails, it is handled as the gate's judge failing (the stop is
  let through with a warning) rather than by a second, separate question.
- **A stall is idleness, not a flat score.** A run stalls after `escalateAfterStalledTicks`
  consecutive turns that neither raise the score nor run a tool. Turns that keep working at the
  same score continue until the iteration cap. A stalled or exhausted run pauses the stop gate;
  `/loop-goal resume` re-arms it.
- **Iterations are wakeups.** Each tick the run hands out — the first one and every scheduled
  wakeup — counts once against `--max-iterations`; turns the stop gate forces in between do not.
- **A stopped run is over.** After `/loop-goal stop` nothing is judged again. A run the model
  ended with `loop_schedule({stop:true})` gets one last scoring pass when that turn finishes.
- **Reports and command output never start a model turn.** Only work does: the first tick, a
  wakeup, arming a gate with `/loop-goal goal`, and `/loop-goal resume`. A message raised while a
  turn runs is held until the session is idle, because the host would otherwise queue it behind
  the turn and run another one for it. A command typed mid-turn answers as a notice instead.
- **Todo ticker** — while a goal, run or loop is active and a todo list is present, each open item
  is judged against the transcript with a debounce: a check mark is a promise the work happened, so
  an item only flips after consecutive agreeing verdicts. The model is then asked, once, to mark it
  with `todo`'s `done` op, unless you told it to leave the list alone or to tick items yourself.

## Outside the interactive TUI

| Host | Where the extension's text goes | Scheduled waits |
|---|---|---|
| Interactive TUI | transcript and notices | honoured |
| `--mode rpc` | transcript messages and `notify` requests | honoured |
| Print (`omp -p`) | a command's answer on stdout; reports, warnings and the acknowledgement of a command that started a turn on stderr | refused |
| ACP | not shown: the host forwards neither extension messages nor notices to the client | refused |

Print mode exits when its one turn ends, and an ACP client runs the agent only inside a prompt it
sent, so neither can be woken by a timer. There the gate refuses a scheduled wait and tells the
model to keep working, which keeps the whole run inside the one turn. `/loop-goal loop` runs its
prompt once there and starts no loop, and the model is asked to say so. On an ACP client the work
a command starts is submitted as that prompt's own input, so the client sees it and gets its
answer when the work is done.

Status lines and reports are shown and saved but kept out of the model's context.

## Tests

No network, no live OMP. The judge transport and the host `pi` object are the only seams, both
injected.

```sh
BUN_BE_BUN=1 omp test/run.ts     # using the omp binary as Bun
bun test/run.ts                  # or plain Bun, which is what CI runs on every pull request
```

122 tests: config merge/validation, branch projection, prompt sentinels and caps, all documented
`/loop` parsing examples and cron rounding, cron evaluation, judge parsing/timeout/HTTP/backoff, gate
transitions (met, not-met, impossible, fail-open, capped), scheduler behaviour (arming, clamping,
keepalive, restore), the combined run (success, feedback, cap, stall, escalation, wakeups), model-stop
finalization, report exactly-once delivery, the ticker's debounce, and the entry wiring (which
messages start a turn, resume, report delivery, per-session loop files).

## Layout

| File | Responsibility |
| --- | --- |
| `index.ts` | Entry: registers commands, tool, renderers, event handlers, timers. No business logic. |
| `commands.ts` | `/loop-goal` handlers and argument parsing |
| `goal.ts` | Stop gate: activation, judge evaluation, caps, pause/resume/clear |
| `loop.ts` | Scheduler: interval parsing, cron, dynamic wakeups, keepalive, restore |
| `loopgoal.ts` | Combined run: iterations, strong-result verification, escalation, stop conditions |
| `ticker.ts` | Todo reconciliation judge |
| `judge.ts` | `omp auth-gateway stdio` client and question validation |
| `gateway.ts` | Stdio JSON-line transport (multiplexed by request id) |
| `prompts.ts` | Prompt strings and judge rubrics; `{{key}}` interpolation |
| `state.ts` | Session branch projection; pure |
| `config.ts` | Defaults, merge, validation, paths |
| `ui.ts` | Status chip and text reports |
| `types.ts` | Wire and storage types; no host imports |
| `textutil.ts` | Object guard, redaction, bounded excerpting |

## Status

Working and in daily use. Two host behaviours it works around, both documented above: `/goal` and
`/loop` are reserved command names, and the built-in `goal` tool is inactive until explicitly
activated.

## License

MIT
