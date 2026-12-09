<div align="center">

# 🌉 agent-bridge

### One brain, three subscriptions.

**Claude Code plans and verifies. Your Gemini and Cursor subscriptions do the typing.**

Tell Claude *"give this to Neon medium"* or *"have Cursor Fable 5.2 review it"* and it delegates the work,
checks it with your own tests, sends fixes back to the same worker, and only then lets it touch your code.

`Node 20+` · `zero dependencies` · `MIT` · `33 tests, no tokens burned`

</div>

```
✳ claude 5h ▰▰▱▱▱ 45%    ✦ gemini 5h ▰▰▰▰▱ 87%    ⬢ cursor ▰▰▰▰▰ 96%
  wk 89% · ctx 30.0k       wk 96%                   ✓pace
⠹ ✦ neon-med          4:12/10:00 ▰▰▰▱▱▱ 🔧32 ✍️ writing · lib/jobs.mjs
✓ ⬢ fable-5-2-med     passed · 3 files · took 4:33 · 12s ago
```
<sub>The live Claude Code status bar: all three budgets, every running worker, and finished jobs. It runs locally every second and costs zero tokens.</sub>

---

## The problem

If you code with AI seriously, you probably pay for more than one subscription. Mine:

| Subscription | What you get | How it runs out |
|---|---|---|
| **Claude Code** | the best orchestrator and reviewer | 5-hour + weekly limits, and it's the one you can least afford to burn |
| **Google AI Pro** (Antigravity `agy`) | Gemini 4 Neon / Carbon / Hydrogen, plus Claude & GPT | 5-hour + weekly limits that refill |
| **Cursor Pro** (`cursor-agent`) | Fable 5.2, Grok, GPT, Composer: the top-tier models | one monthly pool, then on-demand dollars |

They all sit in separate windows. So you either burn your most precious budget (Claude) on bulk typing,
or you copy and paste between tools and hope the other model's code actually works. Nobody checks it.
Nobody tracks what you have left. The idle subscriptions quietly go to waste.

## The solution

**agent-bridge turns Claude Code into the lead engineer of a small team.** Claude does what it's best at:
understanding the problem, writing the spec and the acceptance tests, judging the result. The cheaper
subscriptions do the bulk reading and typing. Nothing lands in your code until Claude has reviewed it and your tests pass.

```mermaid
flowchart LR
    U["🧑 You<br/>'give this to Neon medium'"] --> C["✳ Claude Code<br/>spec · tests · judgment"]
    C -->|agent-bridge run| W1["✦ Gemini via agy<br/>workhorse"]
    C -->|only when it earns it| W2["⬢ Cursor<br/>Fable · Grok · GPT"]
    W1 --> WT[("isolated git worktree<br/>per job")]
    W2 --> WT
    WT --> V{"bridge re-runs<br/>YOUR tests"}
    V -->|fail| F["fix → SAME worker session<br/>(keeps its context)"] --> WT
    V -->|pass| R["Claude reviews the diff"] -->|good| A["apply to your repo"]
```

## How it works

1. **You speak plain English.** *"cursor fable 5.2 medium"* → `claude-fable-5-2-medium`, resolved against each CLI's
   **live** model list. Ambiguous? It asks. It never guesses, and Claude confirms the model with you before spending quota.
2. **Each job gets its own git worktree**, snapshotted from your current code *including uncommitted changes*.
   Your working tree is never touched while workers run, so several jobs can run in parallel safely.
3. **The worker does the task** headless (`agy -p` / `cursor-agent -p`), streaming progress to the status bar.
4. **The bridge verifies it itself.** It re-runs your `--verify` command after the worker, because "I ran the tests"
   from a model is not proof. Locked test files (`--lock`) are restored before verification, so a worker can't
   "pass" by editing the tests.
5. **Fixes go back to the same worker session** (`agy --conversation`, `cursor-agent --resume`), so it keeps all its
   context. Claude sends only a short pointed note like `file:line, what's wrong, what to do`, not the task again.
   It stops after 3 rounds and asks you.
6. **Claude reviews the diff, then `apply`.** Apply rehearses the merge on a temporary git index first.
   Your real index is never touched, and conflicts are reported instead of half-applied.
7. **Everything is receipted.** Every call goes into a ledger: tokens, rounds, pass rate, which reviewer findings held up.

## What makes it different

- **🎯 Budget-aware by design.** It knows your three budgets are not equal. Claude is the most precious,
  Cursor is a scarce monthly pool, and Gemini refills every 5 hours. The bundled Claude skill encodes that policy,
  so Cursor gets used *only* when a top model clearly earns it, and never near your on-demand cap.
- **🔁 Verification in a closed loop, not trust.** Tests are re-run by the bridge, test files can be locked,
  and fixes go back to the same session. Workers don't get to grade their own homework.
- **📊 Real quota tracking with zero model calls.** Gemini limits come from `agy /usage`. Cursor's comes straight from
  your account's usage dashboard (see [below](#how-cursor-quota-works)), including **pacing**: *are you burning the
  month faster than the month is passing?*
- **🧠 Cross-family review.** A Gemini-written change gets reviewed by a Grok or Claude model, and vice versa.
  Run two reviewers in parallel and their findings are cross-checked automatically. Agreed findings are high
  confidence. A precision score tracks which reviewers' findings actually hold up.
- **🤝 Handoff.** Quota ran out or the job timed out? `handoff` gives another model the task, the last message and
  the partial diff, and it continues the work instead of starting over.
- **⚔️ Bake-offs.** The same task to two models in parallel. Compare the passing diffs, keep the winner.
- **🧾 Receipts, not vibes.** `agent-bridge report` shows what the workers did, what Claude actually read,
  a per-model scorecard, and Claude's own measured usage from its session transcripts.
- **🪶 Tiny.** Pure Node, no npm dependencies, ~1.8k lines, plain JSON state in `~/.agent-bridge/`.

## Real numbers

From one real session building this tool *with* this tool (`agent-bridge report`):

```
SAVINGS (worker tokens on your subscriptions vs tokens handed back to Claude)
  model                                      calls  worker in      out  to Claude
  agy:gemini-4-neon-medium                       5     384.8k    93.9k       4.9k
  cursor:grok-4.7-high                           1     149.9k    55.0k        487
  agy:gemini-4-hydrogen-low                      6     134.4k     7.4k       4.1k
  cursor:claude-fable-5-2-medium                 1         26    24.4k        770
  TOTAL: workers 860.8k tokens, Claude read ~10.4k of results (plus the diffs it reviewed)

SCORECARD
  model                              jobs  1st-try  passed avg rnds  tok/job
  gemini-4-hydrogen-low                 3     100%    100%      1.0    30.9k
  gemini-4-neon-medium                  2     100%    100%      1.0   164.4k
  claude-fable-5-2-medium               1     100%    100%      1.0    24.4k
```

**~860k tokens of worker effort cost Claude ~10k tokens to read back, about 80× less.** Meanwhile Cursor sat at
95% left and on pace, with $0.00 of on-demand spend.

A lesson the receipts taught us: Grok 4.7 on **high** effort took 13 minutes and ~4× the tokens of Gemini Neon on
**medium** for a code review, and found about the same number of real issues. The default is now medium effort,
and the [model guide](skills/agent-bridge/models.md) says so.

## Quick start

**Requirements:** Node 20+ (22.13+ for Cursor quota), git, and at least one of
[`agy`](https://antigravity.google) (logged in) or `cursor-agent` (`cursor-agent login`). macOS or Linux.

**One line, inside Claude Code:**

```
/plugin install agent-bridge --marketplace Maazin2007/agent-bridge
```

That installs the skill and the `/quota` command. The first time you delegate, Claude offers to put the
`agent-bridge` CLI on your PATH (one symlink). On older Claude Code versions, run
`/plugin marketplace add Maazin2007/agent-bridge` first, then `/plugin install agent-bridge@agent-bridge`.

<details><summary>Manual install (without the plugin system)</summary>

```bash
git clone https://github.com/Maazin2007/agent-bridge ~/tools/agent-bridge
cd ~/tools/agent-bridge
ln -s "$PWD/bin/agent-bridge.mjs" ~/.local/bin/agent-bridge     # any dir on your PATH
ln -s "$PWD/skills/agent-bridge" ~/.claude/skills/agent-bridge  # teaches Claude Code the workflow
ln -s "$PWD/commands/quota.md" ~/.claude/commands/quota.md      # /quota slash command
agent-bridge models && agent-bridge quota                       # smoke test
```
</details>

**Live status bar** (optional, recommended). Add this to `~/.claude/settings.json`:

```json
"statusLine": { "type": "command", "command": "agent-bridge statusline", "refreshInterval": 1 }
```

**Then just talk to Claude Code:**

> *"Give the pagination bug to Neon medium. Tests are `npm test`."*
>
> *"Have Hydrogen low write a project brief, then Neon medium implements the plan and Grok reviews it."*
>
> *"Bake-off: Carbon high vs Cursor Fable 5.2 medium on the cache rewrite."*
>
> *"How much did the workers save us this week?"*

Claude translates that into the exact commands below, confirms the model with you, and runs it in the background.

## Commands

```
agent-bridge resolve "cursor fable 5.2 medium"     plain English → exact model id
agent-bridge run --model "<m>" --edit --verify "npm test" "<spec>"
                [--lock tests/] [--files src/a.ts] [--from <job>]
agent-bridge fix <job> "<notes>"                   resume the SAME worker session
agent-bridge review [<job>] --model "<a>" [--model "<b>"] [--focus bugs|security|architecture|adversarial]
agent-bridge promote <job> "<instructions>"        a reviewer becomes the fixer, in the same session
agent-bridge handoff <job> --model "<other>"       continue stopped work with another model
agent-bridge bakeoff --model "<a>" --model "<b>" --verify "<cmd>" "<task>"
agent-bridge sync <job>                            merge your latest code into a running job's worktree
agent-bridge apply <job> / cleanup <job>           land it / throw it away
agent-bridge brief --model "neon medium"           shared project brief every worker starts from
agent-bridge quota | status | cancel <job> | report [--days 7]
```

Every command prints compact JSON with a `next` hint, so Claude always knows the next step without reading logs.
Run `agent-bridge --help` for the full list.

## The budget policy

This lives in [`skills/agent-bridge/SKILL.md`](skills/agent-bridge/SKILL.md), so Claude follows it on any machine:

| Budget | Value | Used for |
|---|---|---|
| ✳ **Claude** | most precious | specs, acceptance tests, judgment, final review. Never bulk reading. |
| ⬢ **Cursor** | scarce: one monthly pool | only when a top model clearly earns it: hardest implementations, important cross-family reviews. Medium effort, paced across the month, never near on-demand. |
| ✦ **Gemini (agy)** | flexible: refills every 5h | the default workhorse: exploration, briefs, routine code, most reviews |

A [model guide](skills/agent-bridge/models.md) (prices, strengths, effort and `-fast` costs) helps Claude suggest the
right model. **You always make the final call.**

## How Cursor quota works

Cursor has no public quota API, so agent-bridge reads the same data your Cursor dashboard shows:

1. It reads the Cursor app's login token from its local `state.vscdb` (via Node's built-in SQLite).
2. It unseals the token with the **"Cursor Safe Storage"** Keychain key (Chromium v10 format: PBKDF2-SHA1 → AES-128-CBC).
   macOS asks you once for permission.
3. It calls `cursor.com/api/usage-summary` with that session. The token is sent **only to cursor.com**, never stored or logged.

You get the percentage used per pool, cycle dates, pacing and on-demand spend. Results are cached for the status bar.
It's macOS only and uses an undocumented endpoint that may change. Set `AGENT_BRIDGE_CURSOR_QUOTA=off` to disable it.

## Safety

- Workers never touch your working tree. Each job has its own worktree, and `apply` is explicit.
- Read-only jobs (research, reviews) run sandboxed. If a read-only worker modifies files anyway, those changes are thrown away.
- Locked files are restored before verification. Overlapping jobs that touch the same files get a warning.
- Every job has a time limit (by effort: 5 to 30 minutes), `cancel` keeps the partial work, and dead workers are detected.
- Claude confirms the model with you before it spends your Gemini or Cursor quota.

## Tests

```bash
node --test test/bridge.test.mjs
```

The 33 tests cover unit logic plus end-to-end loops (run → verify → fix → apply, handoff, review consensus, sync
conflicts, quota guards, status bar) against **fake `agy` and `cursor-agent` CLIs**. No real tokens are used.

## Limitations

- Cursor quota reading is macOS only. Everything else works on Linux.
- Both worker CLIs evolve quickly. Flags and output formats are isolated in [`lib/workers.mjs`](lib/workers.mjs).
- This is a personal power tool, not a hosted service. It drives the CLIs you're already logged into, under their terms.

## License

MIT

<div align="center"><sub>Built in one long session by Claude Code, with Gemini Neon, Hydrogen, Grok and Fable as the crew. Yes, it built itself.</sub></div>
