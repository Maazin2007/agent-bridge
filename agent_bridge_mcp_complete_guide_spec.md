# Agent Bridge MCP: Complete Setup Guide & Technical Spec

## Overview: Repo Structure & How It Works
Make **one standalone folder (and private GitHub repo)** completely separate from your actual coding projects—for example, `~/tools/agent-bridge-mcp` on macOS or `C:\tools\agent-bridge-mcp` on Windows. Putting it in a private repo lets you keep version history and clone the exact same tool onto both machines.

### How It Works Once Built
You do **not** install this inside every project you work on. Instead, you build it **once** in its own folder, and register it globally in Claude Code with `--scope user`:

1. Claude Code saves the path to your compiled `dist/index.js` in `~/.claude.json`.
2. Every time you open `claude` inside *any* project folder, Claude Code silently launches that `node .../dist/index.js` process in the background over `stdio`.
3. When you tell Claude to delegate work, Claude calls one of the 4 MCP tools and passes your current project's directory (`cwd`), and your bridge spawns `agy` or `cursor-agent` on that project.

---

## How to Set It Up (5 Steps)

1. **Create a standalone repo folder:**
   ```bash
   mkdir -p ~/tools/agent-bridge-mcp && cd ~/tools/agent-bridge-mcp
   git init
   ```
   *Verification:* Running `git status` confirms an initialized empty repository.

2. **Save the specification section below as `SPEC.md`** in the root of `agent-bridge-mcp` (or save this entire file as `SPEC.md`).

3. **Have Antigravity build it:** Open the `agent-bridge-mcp` folder in Antigravity and send this single prompt:
   > `Read SPEC.md completely and build the entire project from scratch. Start with Step 0 (inspecting local CLI flags), then implement, build, run unit tests, and run npm run doctor.`
   *Verification:* `npm run build` exits with code 0 and creates `dist/index.js`, and `npm run doctor` reports your local `git`, `agy`, and Cursor CLI status.

4. **Register it globally in Claude Code** (replace the path with your real absolute path):
   * **macOS / Linux:**
     ```bash
     claude mcp add --scope user agent-bridge -- node /Users/YOUR_USER/tools/agent-bridge-mcp/dist/index.js
     ```
   * **Windows (PowerShell):** Quote `'--'` if you installed Claude Code via npm, since PowerShell otherwise strips bare `--` separators:
     ```powershell
     claude mcp add --scope user agent-bridge '--' node C:\tools\agent-bridge-mcp\dist\index.js
     ```
   *Verification:* Run `claude mcp list` in your terminal (or `/mcp` inside Claude Code) and confirm `agent-bridge` shows as connected.

5. **Add the routing rules:** Copy the generated delegation block from `README.md` into your global `~/.claude/CLAUDE.md` so Claude automatically knows when to use Gemini vs. Cursor without you micromanaging it.

*(Technical note: The spec targets `@modelcontextprotocol/server` v2, which is the current stable MCP TypeScript server SDK, and includes `"types": ["node"]` in `tsconfig.json` for TypeScript 6+ compatibility.)*

---

# SPEC: `agent-bridge-mcp`

## 0. Mandatory First Step for the Implementing Agent
Before writing any adapter code, run these commands in the local terminal to verify the exact binaries and CLI flags installed on this machine:
1. `git --version`
2. `agy --help` (and `agy --version`)
3. `cursor-agent --help` or `agent --help` (whichever binary is installed)

Adjust the flag names in `src/adapters/antigravity.ts` and `src/adapters/cursor.ts` to match the verified local CLI output. Do not guess flags that conflict with `--help`.

---

## 1. Objective
Build a lightweight, cross-platform (macOS + Windows) TypeScript MCP server using `stdio` transport that allows **Claude Code** to orchestrate two local headless CLI workers using existing subscription logins:
1. **Antigravity (`agy`)** — Gemini models for whole-repo architecture mapping, deep research, planning, and large-context refactors.
2. **Cursor CLI (`cursor-agent` / `agent`)** — Cursor Pro models for fast targeted edits, boilerplate, test generation, and adversarial diff reviews.

### Core Optimization Goal: Minimize Claude Code Token Usage
This server acts as a **context firewall** between Claude Code and noisy CLI workers:
1. **Output Compaction:** Never return raw CLI transcripts or full file dumps. Write raw stdout/stderr to `.agent-bridge/logs/<job_id>.log` and return a strict compacted JSON payload (summary capped at 1,500 chars, changed file list, `git diff --stat`, and log path).
2. **Lean Tool Surface (4 Tools Max):** Expose exactly 4 tools with concise descriptions so the MCP schema adds minimal per-turn system-prompt overhead in Claude Code.
3. **Git Worktree Isolation + Async Parallelism:** Read-only tasks run directly in `cwd`. Edit tasks run in an isolated `git worktree` under `<cwd>/.agent-bridge/worktrees/<job_id>` on branch `agent/<worker>/<job_id>`. Support `async: true` so Claude can run Antigravity and Cursor in parallel without blocking or causing file collisions.
4. **Session Continuity:** Persist worker session IDs per `job_id` so follow-up fixes resume the existing worker session instead of resending full context.
5. **Quota & Hang Protection:** Handle silent headless CLIs, two-tier process-tree kills, and Antigravity exit-0 quota errors cleanly so Claude can fall back to the other worker immediately.

---

## 2. Tech Stack & Project Configuration
- **Runtime:** Node.js 20+ (ESM: `"type": "module"` in `package.json`)
- **Language:** TypeScript (`tsconfig.json` must include `"types": ["node"]` in `compilerOptions` for TypeScript 6+ compatibility, targeting `NodeNext` / `ES2022`, compiling `src/` to `dist/`)
- **Dependencies:**
  - `@modelcontextprotocol/server` (v2 MCP Server SDK: `McpServer`, `StdioServerTransport`)
  - `zod` (v4 for tool input schemas)
- **Dev Dependencies:**
  - `typescript`, `@types/node`, `tsx`, `vitest`
- **Process & Git Execution:** Use native `node:child_process` `spawn` with argument arrays only. Never use shell string interpolation (`exec`) with user prompts or file paths.
- **Zero Stdout Pollution Rule:** MCP `stdio` transport owns `process.stdout`. Never call `console.log` anywhere in server runtime code. Route all diagnostics exclusively to `process.stderr` or log files.

---

## 3. Repository Structure
```text
agent-bridge-mcp/
├── package.json
├── tsconfig.json
├── .gitignore
├── README.md
├── src/
│   ├── index.ts              # MCP server entrypoint (stdio) + registers exactly 4 tools
│   ├── config.ts             # Env vars, binary discovery (agy, cursor-agent/agent), limits
│   ├── types.ts              # Shared Zod schemas, JobRecord, CompactResult types
│   ├── jobs/
│   │   ├── manager.ts        # Job registry persisted at <cwd>/.agent-bridge/jobs.json
│   │   └── worktree.ts       # Git worktree create, diff-stat, bounded diff, exclude guard, cleanup
│   ├── adapters/
│   │   ├── base.ts           # Cross-platform spawner, stdin piping, two-tier timeout & tree kill
│   │   ├── antigravity.ts    # agy headless CLI adapter + exit-0 quota detector
│   │   └── cursor.ts         # cursor-agent / agent headless adapter + stream-json parser
│   ├── utils/
│   │   └── compact.ts        # Log persistence, summary extraction/truncation, error classifiers
│   └── doctor.ts             # Standalone CLI health check (`npm run doctor`)
└── tests/
    ├── compact.test.ts       # Truncation + exit-0 quota detection tests
    ├── cursor.test.ts        # stream-json parsing + session_id extraction tests
    └── worktree.test.ts      # Real temp-repo git worktree lifecycle tests
```

---

## 4. Exact MCP Tool Contracts (4 Tools)

### Tool 1: `delegate_task`
Dispatch a task to `antigravity` or `cursor`.
- **Input Schema:**
  - `worker`: `"antigravity" | "cursor"` (required)
  - `mode`: `"readonly" | "edit"` (default `"readonly"`)
  - `prompt`: `string` (required — concrete spec, target files, and acceptance criteria)
  - `cwd`: `string` (required — absolute path to the target git repo or workspace)
  - `model`: `string` (optional — worker model override)
  - `resume_job_id`: `string` (optional — resume a prior worker session and reuse its worktree if edit mode)
  - `async`: `boolean` (default `false` — when `true`, spawn in background and return immediately with `status: "running"`)
  - `timeout_sec`: `number` (default `300`, min `15`, max `900`)
- **Execution Rules:**
  1. Validate `cwd` exists. Ensure `<cwd>/.agent-bridge/` is excluded from git via `.git/info/exclude` (if `cwd` is a git repo) without modifying tracked `.gitignore`.
  2. If `mode === "edit"`:
     - Verify `cwd` is a git repository.
     - If `resume_job_id` points to an existing edit job with a valid worktree, reuse that worktree.
     - Otherwise create a new worktree at `<cwd>/.agent-bridge/worktrees/<job_id>` on branch `agent/<worker>/<job_id>` from `HEAD`.
  3. Run the selected adapter inside the worktree (`edit`) or `cwd` (`readonly`).
  4. Write full raw stdout/stderr to `<cwd>/.agent-bridge/logs/<job_id>.log`.
  5. Return compacted JSON text:
```json
{
  "job_id": "job_20261207_a1b2c3",
  "worker": "cursor",
  "mode": "edit",
  "status": "running | completed | failed | quota_exceeded | timeout",
  "elapsed_sec": 24,
  "summary": "<clean final assistant output, max 1500 chars>",
  "worktree_path": "<path if edit mode, else null>",
  "branch": "agent/cursor/job_20261207_a1b2c3",
  "changed_files": ["src/auth.ts", "tests/auth.test.ts"],
  "diff_stat": "<git diff --stat output>",
  "log_path": "<absolute path to raw log file>",
  "error": "<short actionable error message if failed/quota_exceeded/timeout, else null>"
}
```

### Tool 2: `get_task_status`
Check status or retrieve the finished compacted result of an `async` job.
- **Input Schema:**
  - `job_id`: `string` (required)
  - `cwd`: `string` (required — repo path where `.agent-bridge/jobs.json` lives)
  - `include_full_diff`: `boolean` (default `false` — when `true`, includes `full_diff` capped at 12,000 chars with a truncation notice pointing to `worktree_path` and `log_path`)
- **Output:** Same compacted JSON shape as `delegate_task`, plus optional `full_diff`.

### Tool 3: `review_diff`
Run a read-only second-opinion or adversarial review on uncommitted changes or a branch diff.
- **Input Schema:**
  - `worker`: `"antigravity" | "cursor"` (required)
  - `cwd`: `string` (required)
  - `target_branch`: `string` (optional — if omitted, diffs working tree against `HEAD`; if set, diffs `HEAD...<target_branch>`)
  - `focus`: `"bugs" | "security" | "architecture" | "adversarial"` (default `"bugs"`)
  - `model`: `string` (optional)
- **Execution Rules:**
  - Capture the git diff (cap diff payload sent to reviewer at 60,000 chars with a truncated file list header if larger).
  - Prompt the worker to return concise bulleted findings formatted as `- [SEVERITY] file:line — issue -> concrete fix`, or `No significant issues found.`
  - Return compacted JSON with `summary`, `diff_stat`, and `log_path`.

### Tool 4: `cleanup_worktree`
Remove a completed edit worktree safely after Claude merges or discards it.
- **Input Schema:**
  - `job_id`: `string` (required)
  - `cwd`: `string` (required)
  - `delete_branch`: `boolean` (default `false` — deletes `agent/<worker>/<job_id>` only if `true`)
  - `force`: `boolean` (default `false` — passes `--force` to `git worktree remove` when discarding uncommitted changes)
- **Output:** JSON `{ "job_id", "removed_worktree": true, "deleted_branch": boolean, "message": string }`.

---

## 5. Worker Adapter Specifications

### A. Antigravity Adapter (`src/adapters/antigravity.ts`)
- **Binary Discovery:** Check `process.env.AGY_BIN`, else resolve `agy` on `PATH` (handle `agy.cmd` / `agy.exe` on Windows via cross-platform spawn lookup).
- **Invocation:**
  - Use verified non-interactive print mode from Step 0 (typically `agy --print` or `agy -p`).
  - Pass prompt via `stdin` and immediately call `child.stdin.end()` so large prompts never hit OS argv length limits or shell escaping issues.
  - Append `--model <model>` if provided and supported by local `agy --help`.
  - Append `--print-timeout` if supported, set 15 seconds below the wrapper's hard timeout.
- **Read-Only Guard:** For `mode === "readonly"`, prepend an explicit instruction to the prompt: *"READ-ONLY ANALYSIS: Do not modify, create, or delete any files. Answer concisely."*
- **Exit-0 Quota Detection (CRITICAL):** `agy` may exit with code `0` even when hitting quota/rate limits. Inspect stdout + stderr case-insensitively for quota/auth failure signals (e.g., `quota exceeded`, `rate limit`, `exhausted`, `429`, `no active conversation`, `login required`, `not authenticated`). Classify matches as `status: "quota_exceeded"` (or `"failed"` for auth) with an actionable error string so Claude can immediately re-route to Cursor.

### B. Cursor Adapter (`src/adapters/cursor.ts`)
- **Binary Discovery:** Check `process.env.CURSOR_BIN`, else probe `cursor-agent` then `agent` on `PATH` (handling Windows `.cmd`/`.exe` resolution).
- **Invocation:**
  - Use verified headless flags from Step 0 (typically `--print --output-format stream-json`).
  - If `mode === "edit"`: include `--force` (or verified auto-approve flag) so headless file edits never hang waiting for interactive confirmation.
  - If `model` is provided: include `--model <model>`.
  - If `resume_job_id` has a stored `session_id`: include `--resume <session_id>`.
  - **Important Constraint:** Do **not** pass `--system-prompt` (known backend `invalid_argument` rejection). Prepend any role/read-only constraints directly to the prompt body piped to `stdin`.
- **Stream-JSON Parsing:**
  - Parse newline-delimited JSON lines from stdout gracefully (ignore malformed/non-JSON lines without crashing).
  - Extract and persist `session_id` (if present in init/result events) into the job record for `--resume`.
  - Extract only the final assistant text message(s) for `summary`, stripping intermediate tool-call JSON noise. Fall back to cleaned raw text if the CLI outputs plain text.

### C. Cross-Platform Process Management (`src/adapters/base.ts`)
- **Two-Tier Timeout:**
  - At `timeout_sec`, mark timed out and terminate gracefully (`SIGTERM` on POSIX).
  - After 5 seconds if still alive, kill the entire process tree (`SIGKILL` to process group on POSIX; `taskkill /PID <pid> /T /F` on Windows).
  - Always flush and return whatever partial output was logged so work is never silently lost.
- **Windows Compatibility:** Ensure spawning `.cmd` shims works cleanly without breaking `stdin` piping or passing unescaped prompts through `cmd.exe` (since prompts go through `stdin`, args stay short and safe).

---

## 6. Compaction & Storage Details
- Store metadata and logs inside `<cwd>/.agent-bridge/`:
  - `jobs.json` — atomic write (write temp file + rename) storing job status, worker, `session_id`, branch, worktree path, timestamps, and log path.
  - `logs/<job_id>.log` — full raw stdout + stderr + exit code + command metadata.
  - `worktrees/<job_id>/` — isolated git worktrees for `edit` jobs.
- Automatically append `.agent-bridge/` to `<cwd>/.git/info/exclude` if missing, so `git status` in the user's repo stays completely clean.
- Summary compaction rules (`src/utils/compact.ts`):
  - Strip ANSI escape codes.
  - Trim excessive blank lines.
  - Cap `summary` at `1500` characters; if truncated, keep the final `1400` characters (where conclusions/results live) prefixed with `"[truncated — see log_path for full output]\n...\n"`.

---

## 7. `npm run doctor` Script (`src/doctor.ts`)
Implement a runnable health check (`npx tsx src/doctor.ts` / `node dist/doctor.js`) that prints a clean checklist:
1. Node.js version (`>= 20`)
2. `git --version`
3. Resolved `agy` path + version + 1-line headless smoke test (`Reply with OK only.`)
4. Resolved `cursor-agent` / `agent` path + version + 1-line headless smoke test (`Reply with OK only.`)
5. Exact `claude mcp add --scope user` command pre-filled with this machine's absolute path to `dist/index.js`.

---

## 8. `README.md` Deliverables
Generate a concise `README.md` containing:
1. Build and test commands (`npm install`, `npm run build`, `npm test`, `npm run doctor`).
2. Global registration commands for Claude Code (macOS/Linux + Windows PowerShell).
3. A ready-to-paste `~/.claude/CLAUDE.md` delegation policy block instructing Claude Code:
   - Keep Claude Code as architect, planner, and final diff reviewer.
   - Delegate whole-repo mapping, deep architecture exploration, and large-context analysis to `antigravity` (`mode: "readonly"`).
   - Delegate isolated implementation, boilerplate, and test writing to `cursor` (`mode: "edit"`, using `async: true` when running tasks in parallel).
   - Use `review_diff` with a *different* worker model for an independent second opinion before merging a worktree branch, then run `cleanup_worktree`.
   - If either worker returns `quota_exceeded`, automatically fall back to the other worker.

---

## 9. Acceptance Criteria (All Must Pass Before Finishing)
1. `npm run build` compiles with zero TypeScript errors.
2. `npm test` passes all unit tests (`compact.test.ts`, `cursor.test.ts`, `worktree.test.ts`).
3. `npm run doctor` executes cleanly and reports the status of local CLIs.
4. No `console.log` calls exist anywhere in `src/` (except `src/doctor.ts` which is not part of the stdio MCP server).
5. Starting `node dist/index.js` stays alive listening on stdio without writing any stray text to stdout.