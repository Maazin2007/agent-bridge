# agent-bridge

Use the Antigravity and Cursor subscriptions you already pay for from inside Claude Code.
Claude plans and verifies; `agy` and `cursor-agent` workers do the typing.

- **Plain English → exact model**: "cursor fable 5.2 extra high" → `claude-fable-5-2-xhigh`, read from each CLI's live model list. Ambiguous names get a question, never a guess.
- **Verified loop**: each edit job runs in its own git worktree (outside your repo, starting from your uncommitted state). The worker checks its own work, the bridge re-runs your tests itself, and fixes go back to the **same worker session**, so it keeps its context. Stops after 3 rounds.
- **Quota**: Antigravity via `agy /usage`, Cursor via its dashboard (no model calls). Warns before a job when a pool is low.
- **Handoff**: when a worker hits its quota or times out, another model continues from the kept partial diff.
- **Cross-family review** with precision tracking, **bake-offs**, and a shared **project brief**.
- **Receipts**: `agent-bridge report` shows worker tokens vs what Claude read, plus a per-model scorecard.

## Requirements

Node 20+, git, and at least one of `agy` (logged in) and `cursor-agent` (`cursor-agent login`). macOS/Linux.
The Cursor quota reader is macOS only: it reads the Cursor app's login from its local storage and the
"Cursor Safe Storage" Keychain item (macOS asks once). The token is only ever sent to cursor.com.
It uses Cursor's undocumented dashboard API, which can change. Set `AGENT_BRIDGE_CURSOR_QUOTA=off` to disable it.

## Install

```bash
git clone <this repo> ~/tools/agent-bridge
ln -s ~/tools/agent-bridge/bin/agent-bridge.mjs ~/.local/bin/agent-bridge     # any dir on PATH
ln -s ~/tools/agent-bridge/skills/agent-bridge ~/.claude/skills/agent-bridge  # teaches Claude Code the workflow
agent-bridge models && agent-bridge quota                                     # smoke test
```

Then in Claude Code just say: *"Give this to Neon high: …"* or *"Have Cursor Fable 5.2 write the tests, Grok reviews."*

## Commands

Run `agent-bridge --help`. State lives in `~/.agent-bridge/` (jobs, logs, worktrees, `ledger.jsonl`).

## Tests

`node --test test/bridge.test.mjs` runs unit tests and an end-to-end loop against fake worker CLIs (no tokens used).
