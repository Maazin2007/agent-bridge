---
name: agent-bridge
description: Delegate coding, research or review work from Claude Code to the user's Antigravity (agy, Gemini models like Neon/Carbon/Hydrogen, plus Claude/GPT) and Cursor (cursor-agent, Fable, Grok, GPT, Composer...) subscriptions, then verify and merge the result. Use whenever the user says to give/send/delegate a task to a named model or to Cursor/Antigravity/agy/Gemini, asks for a bake-off or a second-opinion review by another model, asks about Cursor or Antigravity quota/limits, or asks for the savings report or model scorecard.
---

# agent-bridge

Claude and the user lead (plan, decide, verify). Workers on the user's other subscriptions do the typing.
The CLI is `agent-bridge` (source: `bin/agent-bridge.mjs` in this plugin). Every command prints compact JSON; read `next` in it.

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

## Workflow for a coding task

```
agent-bridge run --model "<model>" --edit --verify "<test command>" "<task: goal, files, constraints, done-criteria>"
```
- Write the task like a spec: what to change, where, what must stay unchanged, how to know it is done.
- Always pass `--verify` when the repo has a test/build/lint command. The bridge re-runs it itself after the worker.
- The worktree starts from the user's current code, uncommitted changes included. Their working tree is never touched until `apply`.

Then, on the result:
- `passed` / `completed`: run `diff_cmd` and review the diff yourself (correctness, scope creep, style).
  - Good → summarize for the user → `agent-bridge apply <job>` → `agent-bridge cleanup <job>`.
  - Problems → `agent-bridge fix <job> "<specific notes: file:line, what is wrong, what to do>"`.
    This resumes the SAME worker session, so it keeps its context. Send only what changed, not the whole task again.
- `verify_failed`: read `verify.output_tail` + the diff, then `fix` with a pointed note.
- After 3 rounds `fix` refuses. Stop and ask the user (they can approve `--force`, a handoff, or doing it yourself).
- `quota_exceeded` / `timeout` / `failed` / `died`: the partial work is kept. Offer
  `agent-bridge handoff <job> --model "<other model>"`. The new model gets the task, the last message and the diff so far.
- `auth_failed`: tell the user to log in (`agy`, or `cursor-agent login`).

## Read-only work

`agent-bridge run --model "<m>" "<question>"` (no `--edit`) for repo mapping, research, explanations, plans.
Follow-ups go to the same session: `agent-bridge fix <job> "<follow-up question>"`.
Several `--model` flags ask all of them in parallel (one command, one notification). Then merge the answers for the user:
group overlapping points, credit which model found what, flag disagreements, and verify claims against the code first.

## Cross-family review

`agent-bridge review <job> --model "<m>" [--focus bugs|security|architecture|adversarial]`
- Prefer a reviewer from a different family than the author (the result warns if not).
- A cheaper model is fine for `bugs`/`security`; use an equal or stronger one for `architecture`.
- Verify every finding against the code yourself before acting on it. Then record how many held up:
  `agent-bridge mark <review-job> --confirmed <n>` (feeds the reviewer precision in the scorecard).
- `review` without a job reviews the user's uncommitted working tree.

## Bake-off (only when the user asks, or for a risky change and they agree to spend double)

`agent-bridge bakeoff --model "<a>" --model "<b>" --verify "<cmd>" "<task>"` → compare the passing diffs,
recommend one with reasons, `apply` the winner, `cleanup` it, and `cleanup <job> --force` the loser (unapplied work is only deleted with `--force`).

## Project brief

`agent-bridge brief --model "<cheap model, e.g. neon medium>"` writes a shared brief (layout, commands, conventions)
that every later job in this repo starts from, saving each worker from re-exploring. Job results show
`brief: none|fresh|stale`. When `none` or `stale` and the user is about to delegate several tasks, suggest writing/refreshing it.

## Receipts

- `agent-bridge report [--days 7]`: tokens the workers burned vs what Claude read, per-model scorecard
  (first-try pass rate, rounds, tokens per job, applied), reviewer precision, and both quotas. Show it when asked
  "how much did we save", "which model is best", or at the end of a big delegated session.
- `agent-bridge status [job]` lists jobs or re-shows one result. `agent-bridge models [filter]` lists models.
