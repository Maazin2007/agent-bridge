---
name: agent-bridge
description: Delegate coding, research or review work from Claude Code to the user's Antigravity (agy, Gemini models like Neon/Carbon/Hydrogen, plus Claude/GPT) and Cursor (cursor-agent, Fable, Grok, GPT, Composer...) subscriptions, then verify and merge the result. Use whenever the user says to give/send/delegate a task to a named model or to Cursor/Antigravity/agy/Gemini, asks for a bake-off or a second-opinion review by another model, asks about Cursor or Antigravity quota/limits, or asks for the savings report or model scorecard.
---

# agent-bridge

Claude and the user lead (plan, decide, verify). Workers on the user's other subscriptions do the typing.
The CLI is `agent-bridge` (source: `bin/agent-bridge.mjs` in this plugin). Every command prints compact JSON; read `next` in it.

**First run:** if `command -v agent-bridge` finds nothing (e.g. installed as a plugin), tell the user and, with their OK, link it
once: `mkdir -p ~/.local/bin && ln -sf "<this skill's base directory>/../../bin/agent-bridge.mjs" ~/.local/bin/agent-bridge`
(make sure `~/.local/bin` is on PATH). Until then, run it as `node <base directory>/../../bin/agent-bridge.mjs`.

## Rules

1. **The user picks the model.** Translate their words to a model with `agent-bridge resolve "<their words>"`.
   If it returns `error` + `candidates`, show the candidates and ask. Never guess. If they named no model,
   propose one (say why), and wait for a yes before spending their quota.
2. **Check quota when planning bigger work:** `agent-bridge quota`. Every job also reports quota in its `quota` field;
   relay any `WARNING` to the user.
3. **Run workers in the background**: call Bash with `run_in_background: true`, keep working or wait for the
   completion notification. Never poll. Several jobs can run in parallel (each edit job has its own worktree).
4. **Never paste the worker's transcript into the conversation.** Use the result JSON, the diff, and the log only if stuck.
5. **Effort is speed.** high/xhigh/max models can think for 10-25 minutes. For reviews and questions, suggest medium
   unless the user asked for more. Time limits default by effort (low 5m, medium 10m, high 20m, xhigh 25m, max 30m).
6. If the user asks "is it stuck?" / "what's it doing?": `agent-bridge status` shows live progress for running jobs
   (minutes, tool calls, last file read, thinking/writing). To stop one: `agent-bridge cancel <job>` (partial work kept,
   status `cancelled`, then offer `fix` or `handoff`). The user also sees running jobs in the status bar and gets a
   macOS notification when each job ends.
7. Mention `privacy` notes (non-zero-data-retention models) before sending private code to such a model the first time.

## Budget policy (how to spend the three budgets)

Optimize total work finished, not just Claude's share. No budget is free. Value order, most precious first:

1. **Claude (you):** the most valuable. Spend it on what only you do well: planning, specs, acceptance tests,
   judgment, final review. Never on bulk reading or exploration that a worker can do.
2. **Cursor:** one monthly pool. Once spent it is gone until the cycle resets, and it is the only access to the
   top-tier models (Fable, Grok, GPT). Bring Cursor in only when a task clearly needs a top model (hard
   implementation, an important cross-family review) and say why when you propose it. Default to medium effort.
   Watch the pace line in `agent-bridge quota`. The user has a small on-demand cap above the plan: never go near
   it. If the plan pool is above ~85% used, do not propose Cursor without the user explicitly asking.
3. **Antigravity:** the default workhorse. The 5-hour window refills and the weekly limit is larger, so unused
   capacity is lost: use it for exploration, briefs, routine implementation and most reviews.

Efficiency rules for every worker:
- Medium effort by default. High/xhigh only for genuinely hard implementation, never for reviews or questions.
- One reviewer by default; two (cross-checking) only for risky changes.
- Point workers at the right files (`--files`) and keep the brief on, so they do not re-explore.
- Let the worker that already read the code do the follow-up (`fix` / `promote`) instead of a fresh session.
- See `models.md` next to this file for what each model is good at, before proposing one.

## Workflow for a coding task (test-first: spend Claude tokens on the spec, not on reading code)

1. **Define "done" as tests.** Write small failing acceptance tests yourself (in the repo, uncommitted is fine) that
   pin the behavior. This is the highest-value use of Claude tokens: a runnable spec replaces most line-by-line review.
   Skip only for changes that cannot be tested (docs, config); then write a precise prose spec.
2. **Delegate with the tests locked:**
   ```
   agent-bridge run --model "<m>" --edit --lock <test files> --verify "<test command>" "<numbered task list>"
   ```
   - Number the task items; the worker's structured `report` answers per item.
   - Pass `--files <paths>` (repeatable or comma-separated) to tell the worker which files to read first (also supported by `bakeoff`, `promote`, and `review`).
   - `--lock` restores those files if the worker edits them (it cannot pass by weakening your tests).
   - To act on an earlier review or analysis, pass `--from <job> [--items 1,4]` instead of retyping it.
   - Split parallel jobs **by file**, not by topic. If results show `overlaps`, apply one, then `sync` the other.
   - The worktree is a snapshot of the user's current code (uncommitted and other applied jobs included).
3. **Review cheaply:** read `report` (per-item done/notes/concerns) and `verify`. Then read the diff of the
   non-test files only, focusing on items with concerns and anything outside the task's scope. Skim; the tests carry correctness.
4. **Close:** good → `apply` → `cleanup`. Problems → `fix <job> "<file:line, what is wrong, what to do>"` (same session,
   keeps its context; send only the delta). `verify_failed` → read `verify.output_tail`, then `fix`.
   - `apply` refuses on conflicts without touching anything and says to `sync`: the SAME worker merges the current code
     and resolves conflicts, tests re-run (other jobs' locked tests included), and you read only `resolution_cmd`.
   - After 3 rounds `fix` refuses: ask the user (`--force`, a handoff, or doing it yourself).
   - `quota_exceeded` / `timeout` / `failed` / `died` / `cancelled`: work is kept; offer `handoff <job> --model "<other>"`.
   - `auth_failed`: tell the user to log in (`agy`, or `cursor-agent login`).
   - Discard unwanted jobs with `cleanup <job> --force` (cleanup refuses unapplied work otherwise).

## Read-only work

`agent-bridge run --model "<m>" "<question>"` (no `--edit`) for repo mapping, research, explanations, plans.
Follow-ups go to the same session: `agent-bridge fix <job> "<follow-up question>"`.
To turn a read-only run or working-tree review into an edit job in the same session and worktree: `agent-bridge promote <job> "<instructions>" [--verify "<cmd>"] [--lock <paths>]`.
Several `--model` flags ask all of them in parallel (one command, one notification). Then merge the answers for the user:
group overlapping points, credit which model found what, flag disagreements, and verify claims against the code first.

## Cross-family review

`agent-bridge review <job> --model "<m>" [--focus bugs|security|architecture|adversarial]`
- **Two `--model` flags** (different families) review in parallel and cross-check: `agreed` findings are very likely
  real (spot-check one); verify only the `only_<model>` ones yourself. Full texts are in each review's `output` file.
- Prefer a reviewer from a different family than the author (the result warns if not).
- A cheaper model is fine for `bugs`/`security`; use an equal or stronger one for `architecture`.
- Verify every finding against the code yourself before acting on it. Then record how many held up:
  `agent-bridge mark <review-job> --confirmed <n>` (feeds the reviewer precision in the scorecard).
- `review` without a job reviews the user's uncommitted working tree.

## Bake-off (only when the user asks, or for a risky change and they agree to spend double)

`agent-bridge bakeoff --model "<a>" --model "<b>" --verify "<cmd>" "<task>"` → compare the passing diffs,
recommend one with reasons, `apply` the winner, `cleanup` it, and `cleanup <job> --force` the loser (unapplied work is only deleted with `--force`).

## Project brief

If the user agrees, set it once: `agent-bridge config brief_model "<cheap model>"`. Then a missing or stale brief is
written automatically before jobs (result field `auto_brief`).


`agent-bridge brief --model "<cheap model, e.g. neon medium>"` writes a shared brief (layout, commands, conventions)
that every later job in this repo starts from, saving each worker from re-exploring. Job results show
`brief: none|fresh|stale`. When `none` or `stale` and the user is about to delegate several tasks, suggest writing/refreshing it.

## Receipts

- `agent-bridge report [--days 7]`: worker tokens vs Claude's tokens measured from session transcripts, per-model scorecard
  (first-try pass rate, rounds, tokens per job, applied), reviewer precision, and both quotas. Show it when asked
  "how much did we save", "which model is best", or at the end of a big delegated session.
- `agent-bridge status [job]` lists jobs or re-shows one result. `agent-bridge models [filter]` lists models.
