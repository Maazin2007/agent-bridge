#!/usr/bin/env node
// agent-bridge: let Claude Code hand work to Antigravity (agy) and Cursor (cursor-agent) workers,
// verify it, and keep receipts. Prints one compact JSON result per command for Claude to read.
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import * as J from '../lib/jobs.mjs';
import { spawn } from 'node:child_process';
import { loadModels, resolveModel, runWorker, family, progress, progressInfo, defaultTimeout, effortOf, live, killTree, exitHooks } from '../lib/workers.mjs';
import { agyQuota, cursorQuota, quotaCheck, findAgyPool, isAheadOfPace } from '../lib/quota.mjs';
import { parseFindings, matchFindings, extractReport, REPORT_INSTRUCTIONS } from '../lib/text.mjs';

const MAX_ROUNDS = 3;
const SUMMARY_MAX = 4000;
const DIFF_MAX = 60000;
const BRIEF_STALE_COMMITS = 15;
const BRIEF_STALE_DAYS = 14;
const VERIFY_TIMEOUT_MS = Number(process.env.AGENT_BRIDGE_VERIFY_TIMEOUT_MS) || 900000;

const HELP = `agent-bridge <command> [options]

  models [filter] [--refresh]          list worker models (cached 24h)
  resolve "<plain english>"            show which exact model a phrase means
  quota [--json]                       quota bars for both, running jobs, today's usage (no model calls)
  run --model "<m>" [--edit] [--verify "<cmd>"] "<task>"
                                       read-only by default; --edit works in an isolated worktree.
                                       Read-only with several --model: all answer in parallel
      --files <paths>                  files to read first (repeatable or comma-separated; also bakeoff/promote/review)
      --lock <path>                    (edit) files the worker must not change, e.g. acceptance tests you wrote;
                                       restored before verification if it does
      --from <job> [--items 1,3]       attach an earlier job's output (or just those numbered findings)
  promote <job> "<instructions>" [--verify "<cmd>"] [--lock <path>]
                                       turn a read-only run or working-tree review into an edit job in the same session
  fix <job> "<notes>" [--force]        resume the SAME worker session with notes / failing checks
  handoff <job> --model "<m>" ["<notes>"]  continue a stopped job with another model, keeping its work
  review [<job>] --model "<m>" [--focus bugs|security|architecture|adversarial]
                                       read-only review of a job's diff (or the working tree);
                                       two --model flags: both review in parallel, findings cross-checked
  sync <job>                           merge your current code (incl. other applied jobs) into the job;
                                       conflicts go back to the same worker, then tests re-run
  mark <review-job> --confirmed <n>    record how many review findings held up (scorecard)
  bakeoff --model "<a>" --model "<b>" [--verify "<cmd>"] "<task>"
  brief --model "<m>" [--force]        write/refresh the shared project brief
  apply <job> [--force]                apply a job's changes to your working tree (uncommitted)
  cleanup <job> [--force] | --all      remove a job's worktree (--all: every applied job in this repo;
                                       --force: even if not applied, discarding its work)
  status [<job>] [--all]               list jobs (with live progress), or show one job
  cancel <job>                         stop a running worker; partial work is kept
  statusline                           one-line summary for Claude Code's status bar
  report [--days 7]                    savings (incl. measured Claude tokens), scorecard and quota
  config [<key> [<value>]]             settings, e.g. config brief_model "neon medium" (auto project brief)

  common: --provider agy|cursor  --cwd <dir>  --timeout <sec; default by effort: low 5m, medium 10m, high 20m, xhigh 25m, max 30m>  --no-brief`;

let o, positionals;
try {
  ({ values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: 'string', short: 'm', multiple: true }, provider: { type: 'string' },
      edit: { type: 'boolean' }, verify: { type: 'string' }, timeout: { type: 'string' },
      cwd: { type: 'string' }, focus: { type: 'string' }, force: { type: 'boolean' },
      'no-brief': { type: 'boolean' }, confirmed: { type: 'string' }, refresh: { type: 'boolean' },
      days: { type: 'string' }, all: { type: 'boolean' }, json: { type: 'boolean' }, 'refresh-cache': { type: 'boolean' },
      lock: { type: 'string', multiple: true }, files: { type: 'string', multiple: true }, from: { type: 'string', multiple: true }, items: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  }));
} catch (e) { console.log(JSON.stringify({ error: e.message })); process.exit(2); }
const [cmd, ...rest] = positionals;

function posNumber(name, fallback) {
  if (o[name] === undefined) return fallback;
  const n = Number(o[name]);
  if (!Number.isFinite(n) || n <= 0) die(`--${name} must be a positive number (got "${o[name]}")`);
  return n;
}
const out = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2));
function die(error, extra = {}) { out({ error, ...extra }); process.exit(2); }
const headCap = (s, max, note) => (s.length <= max ? s : `${s.slice(0, max)}\n[... truncated: ${note}]`);
const shQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const addWarning = (res, msg) => { res.warning = res.warning ? `${res.warning}; ${msg}` : msg; };
function requireWorktree(job) {
  if (job.cleaned || !job.worktree || !fs.existsSync(job.worktree)) die(`job ${job.id} was cleaned up; its worktree is gone`);
}

// ---------- models ----------

function pickModel(query) {
  if (!query) die('name a model, e.g. --model "neon high" or --model "cursor fable 5.2 xhigh"');
  if (o.provider && !['agy', 'cursor'].includes(o.provider)) die('--provider must be agy or cursor');
  let r = resolveModel(query, loadModels(), o.provider);
  if (r.error) r = resolveModel(query, loadModels(true), o.provider); // maybe a brand-new model
  if (r.error) die(`${r.error}. Ask the user which one they mean.`, { candidates: r.candidates.map((c) => `${c.provider}: ${c.id}  (${c.label})`) });
  return r;
}

// ---------- brief ----------

function briefState(dir, root) {
  const meta = J.readJson(path.join(dir, 'brief.json'));
  const file = path.join(dir, 'brief.md');
  if (!meta || !fs.existsSync(file)) return { status: 'none' };
  const behind = Number(J.tryGit(root, 'rev-list', '--count', `${meta.commit}..HEAD`) ?? 999);
  const days = (Date.now() - Date.parse(meta.created)) / 864e5;
  const stale = behind > BRIEF_STALE_COMMITS || days > BRIEF_STALE_DAYS;
  return { status: stale ? 'stale' : 'fresh', text: fs.readFileSync(file, 'utf8'), commits_behind: behind, path: file };
}

// ---------- prompts ----------

const FINISH = 'End with a short plain-text summary: what you did, which files changed, and anything left undone or uncertain. Write file references as plain path:line text, never as markdown links or file:// URLs.';
function editRules(job) {
  return ['RULES: work only inside the current directory. You do not need to commit.',
    job.verify ? `Before you finish, run \`${job.verify}\` and make it pass. If you cannot, say exactly what still fails.`
      : 'If the project has tests for what you touched, run them.'].join('\n');
}
// Edit jobs end with a machine-readable checklist (lib/text.mjs) so Claude reviews items, not transcripts.
const finish = (job) => (job.mode === 'edit' ? REPORT_INSTRUCTIONS : FINISH);
function filesSection() {
  const list = (o.files || []).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
  return list.length ? `START WITH THESE FILES (read them first; only explore beyond them if the task needs it): ${list.join(', ')}` : '';
}
function taskPrompt(job, brief, context) {
  return [
    job.mode === 'readonly' && 'READ-ONLY: do not create, modify or delete any files. Investigate and answer.',
    brief && `PROJECT BRIEF (written earlier by another agent; if it disagrees with the code, trust the code):\n${brief}`,
    context && `CONTEXT FROM EARLIER JOBS (selected by Claude; act on this):\n${context}`,
    filesSection(),
    `TASK:\n${job.task}`,
    job.mode === 'edit' && editRules(job),
    finish(job),
  ].filter(Boolean).join('\n\n');
}

// --from <job> [--items 1,3]: hand a worker an earlier job's full output, or just some of its numbered findings.
function contextFromJobs() {
  if (!o.from?.length) { if (o.items) die('--items needs --from <job>'); return ''; }
  const wanted = o.items ? o.items.split(',').map((x) => Number(x.trim())).filter(Boolean) : null;
  return o.from.map((id) => {
    const src = J.loadJob(id);
    const text = J.readOutput(src);
    if (!wanted) return `FROM JOB ${id} (${src.model}):\n${headCap(text, 30000, 'see the job output')}`;
    const picked = parseFindings(text).filter((f) => wanted.includes(f.n));
    if (!picked.length) die(`job ${id} has no findings numbered ${o.items}`);
    return `FROM JOB ${id} (${src.model}), items ${wanted.join(', ')}:\n${picked.map((f) => `ITEM ${f.n}:\n${f.text}`).join('\n\n')}`;
  }).join('\n\n');
}

// ---------- jobs ----------

function newJob({ task, model, mode, briefed = true, from = null }) {
  const cwd = path.resolve(o.cwd || process.cwd());
  const gitRoot = J.repoRoot(cwd);
  const hasHead = gitRoot && Boolean(J.tryGit(gitRoot, 'rev-parse', 'HEAD'));
  if (mode === 'edit' && !gitRoot) die('edit mode needs a git repository (run git init first)');
  if (mode === 'edit' && !hasHead) die('the repository has no commits yet; make one first');
  const root = gitRoot || cwd;
  const dir = J.stateDir(root);
  const id = J.newJobId();
  const job = {
    id, root, state_dir: dir, task, mode, cwd: mode === 'edit' ? null : cwd,
    provider: model.provider, model: model.id, label: model.label, origin_model: model.id,
    status: 'pending',
    verify: o.verify || null, timeout: posNumber('timeout', defaultTimeout(model.id)),
    log: path.join(dir, 'logs', `${id}.log`), created: new Date().toISOString(), round: 0, history: [],
  };
  if (mode === 'edit' || (mode === 'readonly' && hasHead)) {
    Object.assign(job, J.createWorktree(root, dir, id, from));
    if (mode === 'readonly') {
      const rel = path.relative(root, cwd);
      job.cwd = rel ? path.join(job.worktree, rel) : job.worktree;
    }
  }
  if (mode === 'edit') {
    job.locked = (o.lock || []).map((p) => path.relative(root, path.resolve(cwd, p)));
    const missing = job.locked.filter((p) => !fs.existsSync(path.join(job.worktree, p)));
    if (missing.length) { J.removeWorktree(root, job); die(`--lock paths not found: ${missing.join(', ')}`); }
  }
  const b = briefed && !o['no-brief'] ? briefState(dir, root) : { status: 'skipped' };
  job.brief_status = b.status;
  J.saveJob(job);
  return { job, brief: b.text };
}

// Async so parallel workers (bakeoff) keep running; a timeout is a failed check, not an exception.
function runVerify(job) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', job.verify], { cwd: job.worktree, detached: true, env: { ...process.env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child);
    let output = '', done = false;
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const finish = (code, timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      live.delete(child);
      fs.appendFileSync(job.log, `\n===== verify: ${job.verify} (${timedOut ? 'timed out' : `exit ${code}`})\n${output}\n`);
      const passed = code === 0 && !timedOut;
      resolve({ cmd: job.verify, passed, ...(timedOut ? { timed_out: true } : {}), ...(passed ? {} : { output_tail: J.tail(output, 60) }) });
    };
    const timer = setTimeout(() => { killTree(child, 'SIGKILL'); finish(null, true); }, VERIFY_TIMEOUT_MS);
    child.on('error', (e) => { output += `could not run the check: ${e.message}\n`; finish(-1); });
    child.on('close', (code) => finish(code));
  });
}

// Workers sometimes "fix" a failing test by editing it. Locked files are put back before verification.
function restoreLocked(job) {
  if (!job.locked?.length) return [];
  const changed = J.git(job.worktree, 'diff', '--name-only', job.base, '--', ...job.locked).split('\n').filter(Boolean);
  const added = J.git(job.worktree, 'ls-files', '--others', '--exclude-standard', '--', ...job.locked).split('\n').filter(Boolean);
  if (changed.length) J.git(job.worktree, 'checkout', job.base, '--', ...changed);
  for (const f of added) fs.rmSync(path.join(job.worktree, f), { force: true });
  return [...changed, ...added];
}

// Other unapplied edit jobs in this repo that changed some of the same files.
function overlaps(job, files) {
  if (!files?.length) return [];
  return J.allJobs()
    .filter((j) => j.id !== job.id && j.root === job.root && j.worktree && !j.cleaned && j.status !== 'applied' && j.last_result?.changed_files)
    .map((j) => ({ job: j.id, files: j.last_result.changed_files.filter((f) => files.includes(f)) }))
    .filter((x) => x.files.length);
}

function nextHint(job, res) {
  const left = MAX_ROUNDS - job.round;
  const fix = left > 0 ? `agent-bridge fix ${job.id} "<notes>" (${left} round${left === 1 ? '' : 's'} left)` : 'round limit reached: ask the user before more fixes (fix --force)';
  switch (res.status) {
    case 'passed': case 'completed':
      return job.mode === 'edit'
        ? `Review the diff with diff_cmd. Then: agent-bridge apply ${job.id} | ${fix} | agent-bridge review ${job.id} --model "<different family>"`
        : `Follow up with: agent-bridge fix ${job.id} "<question>"`;
    case 'verify_failed': return `Read verify.output_tail and the diff, then ${fix}`;
    case 'quota_exceeded': case 'timeout': case 'failed': case 'died': case 'cancelled':
      return `Work so far is kept. Continue with another model: agent-bridge handoff ${job.id} --model "<model>"`;
    case 'auth_failed': return `Tell the user to log in to ${job.provider === 'agy' ? 'agy' : 'cursor-agent (cursor-agent login)'}.`;
    default: return undefined;
  }
}

// Jobs this process is running. If the bridge is killed, keep their partial work and do not leave them 'running'.
const active = new Set();
exitHooks.push(() => {
  for (const job of active) {
    try { if (job.mode === 'edit') J.commitAll(job.worktree, `agent-bridge: ${job.id} round ${job.round} (${job.model}, interrupted)`); } catch { /* still save */ }
    job.status = 'died';
    J.saveJob(job);
  }
});

// One worker turn + verification + receipts. Returns the compact result. Whatever goes wrong, the job ends in a terminal status.
async function execute(job, prompt, action, opts) {
  active.add(job);
  try {
    return await attempt(job, prompt, action, opts);
  } catch (e) {
    const res = { job: job.id, action, status: 'failed', provider: job.provider, model: job.model, mode: job.mode, round: job.round, error: J.cap(`agent-bridge error: ${e.message}`, 600), log: job.log };
    res.next = nextHint(job, res);
    job.status = 'failed';
    job.last_result = res;
    job.history.push({ round: job.round, action, provider: job.provider, model: job.model, status: 'failed', at: new Date().toISOString() });
    J.saveJob(job);
    return res;
  } finally {
    active.delete(job);
  }
}

async function attempt(job, prompt, action, { session = null, summaryMax = SUMMARY_MAX, enrich } = {}) {
  job.round += 1;
  const q = await quotaCheck(job.provider, job.model, { allowOver: Boolean(o.force) });
  let w;
  if (q.blocked) {
    w = { ok: false, status: 'quota_exceeded', text: '', error: q.warning, usage: null, elapsed_sec: 0 };
  } else {
    job.status = 'running';
    job.pid = process.pid;
    job.pid_started = Date.now();
    job.started_at = new Date().toISOString();
    J.saveJob(job);
    w = await runWorker({
      provider: job.provider, model: job.model, prompt, cwd: job.cwd || job.worktree || job.root,
      readonly: job.mode !== 'edit', session, timeoutSec: job.timeout, logFile: job.log,
    });
    if (w.session_id) job.session_id = w.session_id;
    if (job.mode !== 'edit' && job.worktree && job.base) {
      const dirty = J.tryGit(job.worktree, 'status', '--porcelain');
      const head = J.tryGit(job.worktree, 'rev-parse', 'HEAD');
      if (dirty || (head && head !== job.base)) {
        w.readonly_violation = 'read-only worker modified files; the changes were discarded';
        J.tryGit(job.worktree, 'reset', '-q', '--hard', job.base);
        J.tryGit(job.worktree, 'clean', '-fdq');
      }
    }
  }

  J.saveOutput(job, w.text);
  let verify = null, restored = [];
  if (job.mode === 'edit') {
    restored = restoreLocked(job);
    if (job.verify && w.status === 'completed') {
      J.saveJob(job); // refresh 'updated': verification gets its own 15 minutes before the job looks stale
      verify = await runVerify(job);
    }
    J.commitAll(job.worktree, `agent-bridge: ${job.id} round ${job.round} (${job.model})`); // keep partial work too
  }
  const status = w.status === 'completed' && verify ? (verify.passed ? 'passed' : 'verify_failed') : w.status;

  const res = {
    job: job.id, action, status, provider: job.provider, model: job.model, mode: job.mode, round: job.round,
    elapsed_sec: w.elapsed_sec, ...summaryAndReport(w.text, summaryMax),
    ...(status !== 'completed' && status !== 'passed' && w.error ? { error: J.cap(w.error, 600) } : {}),
    ...(verify ? { verify } : {}),
  };
  if (job.mode === 'edit') {
    Object.assign(res, J.diffInfo(job.worktree, job.base), {
      diff_cmd: `git -C ${shQuote(job.worktree)} diff ${job.base.slice(0, 12)}..HEAD`, worktree: job.worktree,
    });
  }
  if (w.readonly_violation) addWarning(res, w.readonly_violation);
  if (restored.length) { res.locked_restored = restored; addWarning(res, `the worker changed locked files (${restored.join(', ')}); they were restored before verification`); }
  if (job.mode === 'edit') {
    const ov = overlaps(job, res.changed_files);
    if (ov.length) { res.overlaps = ov; addWarning(res, `changes the same files as ${ov.map((x) => x.job).join(', ')}: apply one, then \`agent-bridge sync\` the other`); }
  }
  if (q.warning || q.info) res.quota = q.warning ? `WARNING: ${q.warning}` : q.info;
  if (/NO ZDR/i.test(job.label || '')) res.privacy = 'this model is not zero-data-retention: the provider may keep the code it saw';
  if (job.brief_status && job.brief_status !== 'skipped' && action !== 'brief') res.brief = job.brief_status;
  const extra = enrich ? enrich(w, res) || {} : {};
  res.tokens = w.usage;
  res.log = job.log;
  res.next ??= nextHint(job, res);

  job.status = status;
  job.last_result = res;
  job.history.push({ round: job.round, action, provider: job.provider, model: job.model, status, at: new Date().toISOString() });
  J.saveJob(job);
  J.ledger({
    kind: 'call', job: job.id, action, mode: job.mode, provider: job.provider, model: job.model, family: family(job.model),
    origin_model: job.origin_model, round: job.round, status, verify: verify ? verify.passed : null,
    elapsed_sec: w.elapsed_sec, ...(w.usage || {}), returned_chars: JSON.stringify(res).length, ...extra,
  });
  notify(job, res);
  return res;
}

function summaryAndReport(text, max) {
  const { report, text: rest } = extractReport(text);
  return { summary: J.cap(rest, max), ...(report ? { report } : {}) };
}

// ---------- quota display ----------

// Pixel icons, 4 pixel rows drawn as 2 text rows with half blocks (fg = top pixel, bg = bottom pixel).
// '.' is transparent, so holes (Clawd's eyes) show the terminal background.
function pixelArt(rows, pal) {
  const out = [];
  for (let y = 0; y < rows.length; y += 2) {
    let s = '';
    for (let x = 0; x < rows[y].length; x++) {
      const t = pal[rows[y][x]], b = pal[rows[y + 1][x]];
      s += t && b ? `\x1b[38;2;${t}m\x1b[48;2;${b}m▀\x1b[0m` : t ? `\x1b[38;2;${t}m▀\x1b[0m` : b ? `\x1b[38;2;${b}m▄\x1b[0m` : '\u2800'; // braille blank: a leading space could get trimmed
    }
    out.push(s);
  }
  return out;
}
const ICONS = {
  claude: pixelArt([' ooooooo ', ' o ooo o ', 'ooooooooo', ' o o o o '], { o: '217;119;87' }),
  agy: pixelArt(['  bbgg  ', ' bb  yy ', 'bb    rr', 'b      r'],
    { b: '66;133;244', g: '52;168;83', y: '251;188;5', r: '234;67;53' }),
  cursor: pixelArt(['  wwww  ', 'ggwwwwdd', 'ggggdddd', '  ggdd  '], { w: '230;230;230', g: '150;150;150', d: '80;80;80' }),
};
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
function untilOrSince(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  const m = Math.round(Math.abs(ms) / 60000);
  const t = m >= 1440 ? `${Math.floor(m / 1440)}d ${Math.round((m % 1440) / 60)}h` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
  return ms >= 0 ? `in ${t}` : `${t} ago`;
}
function bar(left) {
  const n = Math.max(0, Math.min(10, Math.round(left / 10)));
  return `${'█'.repeat(n)}${'░'.repeat(10 - n)} ${String(Math.round(left * 10) / 10).padStart(5)}% left`;
}
function quotaLines(aq, cq) {
  const warn = (left) => (left < 20 ? '  ⚠ low' : '');
  const lines = ['QUOTA'];
  if (aq.error) lines.push(`  Antigravity: unavailable (${aq.error})`);
  else {
    lines.push('  Antigravity');
    for (const [pool, windows] of Object.entries(aq.pools)) {
      for (const [win, v] of Object.entries(windows)) {
        const label = `${pool.replace(' models', '').replace(' Models', '')} ${win === 'five_hour' ? '5-hour' : win}`;
        lines.push(`    ${label.padEnd(26)} ${bar(v.remaining_pct)}${v.resets ? `   resets ${untilOrSince(v.resets)}` : ''}${warn(v.remaining_pct)}`);
      }
    }
  }
  if (cq.error) lines.push(`  Cursor: unavailable (${cq.error})`);
  else {
    lines.push(`  Cursor (${cq.membership}${cq.cycle_end ? `, cycle resets ${untilOrSince(cq.cycle_end)}` : ''})`);
    for (const [label, used] of [['Cursor models (Auto, Composer)', cq.auto_used_pct], ['Other models (Fable, GPT, ...)', cq.api_used_pct], ['Total', cq.total_used_pct]]) {
      if (typeof used === 'number') lines.push(`    ${label.padEnd(32)} ${bar(100 - used)}${warn(100 - used)}`);
    }
    if (cq.pace) {
      lines.push(`    Pace: ${cq.pace.used_pct}% used, ${cq.pace.elapsed_pct}% of the cycle elapsed → ${isAheadOfPace(cq.pace) ? 'ahead of pace ⚠' : 'on pace'}`);
    }
    if (cq.on_demand_cents) lines.push(`    ${'On-demand spend'.padEnd(32)} $${(cq.on_demand_cents.used / 100).toFixed(2)} of $${(cq.on_demand_cents.limit / 100).toFixed(2)}`);
  }
  return lines;
}

// macOS notification when a job ends, so the user notices even in another window. Fire and forget.
function notify(job, res) {
  if (process.platform !== 'darwin' || process.env.AGENT_BRIDGE_NOTIFY === 'off') return;
  const icon = { passed: '✅', completed: '✅', verify_failed: '❌', cancelled: '⏹' }[res.status] || '⚠️';
  const extra = res.findings !== undefined ? `${res.findings} findings` : res.changed_files ? `${res.changed_files.length} files changed` : '';
  const msg = `${icon} ${res.status}${extra ? ` · ${extra}` : ''} · ${Math.round((res.elapsed_sec || 0) / 60)}m`;
  try {
    spawn('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title (item 2 of argv)', '-e', 'end run',
      msg, `agent-bridge: ${job.model}`], { stdio: 'ignore', detached: true }).unref();
  } catch { /* notifications are optional */ }
}

// Quota cache for the status bar (which must answer instantly). Refreshed in the background when older than 5 min.
const QUOTA_CACHE = path.join(J.HOME, 'quota-cache.json');
const QUOTA_TTL_MS = 5 * 60000;
async function freshQuota() {
  const q = { at: Date.now(), agy: agyQuota(), cursor: await cursorQuota() };
  J.writeJson(QUOTA_CACHE, q);
  return q;
}

// Writes the shared project brief with a read-only worker. Saved from the full reply, never a truncated summary.
async function makeBrief(m) {
  const { job } = newJob({ task: 'write the project brief', model: m, mode: 'readonly', briefed: false });
  job.cwd = job.worktree || job.root;
  const prompt = `READ-ONLY. Explore this repository and write a PROJECT BRIEF that other coding agents will read before working here.
Markdown, at most ~120 lines. Cover:
- what the project is and does
- tech stack and key versions
- layout: the important directories/files and what lives where
- exact commands to install, build, run, test and lint
- conventions: style, patterns, naming, error handling
- gotchas and things not to touch
Be concrete and factual, no filler. Output only the brief.`;
  let fullText = '';
  const res = await execute(job, prompt, 'brief', {
    summaryMax: 12000,
    enrich: (w) => { fullText = J.stripAnsi(w.text || '').trim(); },
  });
  if (res.status === 'completed' && fullText.length > 200 && !fullText.startsWith('[truncated')) {
    fs.writeFileSync(path.join(job.state_dir, 'brief.md'), fullText + '\n');
    J.writeJson(path.join(job.state_dir, 'brief.json'), { commit: J.tryGit(job.root, 'rev-parse', 'HEAD'), created: new Date().toISOString(), model: m.id });
    res.brief_path = path.join(job.state_dir, 'brief.md');
    res.summary = `${fullText.split('\n').slice(0, 8).join('\n')}\n[... saved to brief_path]`;
  }
  return res;
}

// With `config brief_model` set, a missing or stale brief is written automatically before the job.
async function ensureBrief() {
  const model = J.readConfig().brief_model;
  if (!model || o['no-brief']) return null;
  const cwd = path.resolve(o.cwd || process.cwd());
  const root = J.repoRoot(cwd) || cwd;
  if (briefState(J.stateDir(root), root).status === 'fresh') return null;
  const res = await makeBrief(pickModel(model));
  return { job: res.job, status: res.status, ...(res.brief_path ? { brief_path: res.brief_path } : {}) };
}

// ---------- Claude's own usage ----------

const SESSIONS_DIR = path.join(J.HOME, 'claude-sessions');
function recordClaudeSession(input) {
  if (!input?.session_id || !input.transcript_path) return;
  const file = path.join(SESSIONS_DIR, `${input.session_id}.json`);
  const prev = J.readJson(file);
  if (prev && Date.now() - Date.parse(prev.updated) < 60000) return; // at most once a minute
  J.writeJson(file, { session_id: input.session_id, transcript_path: input.transcript_path, cwd: input.workspace?.current_dir || input.cwd || null, updated: new Date().toISOString() });
}

// Exact token counts from Claude Code's transcripts for sessions seen by the status bar.
function claudeUsage(since) {
  if (!fs.existsSync(SESSIONS_DIR)) return null;
  const t = { sessions: 0, in: 0, cache_write: 0, cache_read: 0, out: 0 };
  for (const f of fs.readdirSync(SESSIONS_DIR)) {
    const sess = J.readJson(path.join(SESSIONS_DIR, f));
    if (!sess || sess.updated < since || !fs.existsSync(sess.transcript_path)) continue;
    t.sessions++;
    const byMessage = new Map(); // a message can be logged more than once while streaming
    for (const line of fs.readFileSync(sess.transcript_path, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      const u = e.message?.usage;
      if (!u || (e.timestamp && e.timestamp < since)) continue;
      byMessage.set(e.message.id || e.uuid, u);
    }
    for (const u of byMessage.values()) {
      t.in += u.input_tokens || 0; t.cache_write += u.cache_creation_input_tokens || 0;
      t.cache_read += u.cache_read_input_tokens || 0; t.out += u.output_tokens || 0;
    }
  }
  return t.sessions ? t : null;
}

// ---------- commands ----------

const commands = {
  async models() {
    const m = loadModels(o.refresh);
    const filter = rest.join(' ').toLowerCase();
    for (const p of ['agy', 'cursor']) {
      const list = m[p].filter((x) => !filter || `${x.id} ${x.label}`.toLowerCase().includes(filter));
      out(`== ${p} (${list.length})\n${list.map((x) => `  ${x.id.padEnd(36)} ${x.label}`).join('\n')}`);
    }
  },

  async resolve() { out(pickModel(rest.join(' '))); },

  async quota() {
    const { agy: aq, cursor: cq } = await freshQuota();
    if (o['refresh-cache']) return;
    if (o.json) return out({ agy: aq, cursor: cq });
    const lines = quotaLines(aq, cq);

    const running = J.allJobs().filter((j) => j.status === 'running' && !J.jobDied(j));
    lines.push('', `RUNNING JOBS (${running.length})`);
    for (const j of running) {
      lines.push(`  ${j.id}  ${`${j.provider}:${j.model}`.padEnd(34)} ${path.basename(j.root)}: ${j.task.replace(/\s+/g, ' ').slice(0, 50)}`);
      lines.push(`             ${progress(j)}`);
    }
    if (!running.length) lines.push('  none');

    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const today = J.readLedger().filter((e) => e.kind === 'call' && e.ts >= midnight.toISOString());
    const by = {};
    for (const c of today) { const b = (by[c.provider] ||= { calls: 0, tok: 0 }); b.calls++; b.tok += (c.in || 0) + (c.out || 0); }
    lines.push('', 'TODAY');
    lines.push(today.length ? Object.entries(by).map(([p, b]) => `  ${p}: ${b.calls} calls, ${fmtTok(b.tok)} tokens`).join('\n') : '  no worker calls yet');
    out(lines.join('\n'));
  },

  async run() {
    const task = rest.join(' ').trim() || die('give the task as the last argument');
    const models = (o.model || [undefined]).map(pickModel);
    if (models.length > 1 && o.edit) die('several models editing the same task is a bakeoff: use agent-bridge bakeoff');
    const context = contextFromJobs();
    const autoBrief = await ensureBrief();
    if (models.length > 1) {
      const jobs = models.map((model) => newJob({ task, model, mode: 'readonly' }));
      const results = await Promise.all(jobs.map(({ job, brief }) => execute(job, taskPrompt(job, brief, context), 'run', { summaryMax: 12000 })));
      return out({ results, ...(autoBrief ? { auto_brief: autoBrief } : {}), next: 'Merge the answers for the user: group overlapping points, credit which model found what, flag disagreements, verify claims against the code.' });
    }
    const { job, brief } = newJob({ task, model: models[0], mode: o.edit ? 'edit' : 'readonly' });
    const res = await execute(job, taskPrompt(job, brief, context), 'run', { summaryMax: job.mode === 'edit' ? SUMMARY_MAX : 12000 });
    out(autoBrief ? { ...res, auto_brief: autoBrief } : res);
  },

  async promote() {
    const job = J.loadJob(rest[0] || die('which job?'));
    const instructions = rest.slice(1).join(' ').trim() || die('give instructions for what to change');
    if (job.status === 'running') die(`job ${job.id} is still running`);
    if (job.mode === 'review' && job.target) die(`use run --edit --from ${job.id} --items <n,...> on the author's task instead`);
    if (job.mode === 'edit') die(`job ${job.id} is already an edit job; use fix instead`);
    if (job.mode !== 'readonly' && job.mode !== 'review') die(`cannot promote a ${job.mode} job`);
    if (!job.worktree) die(`job ${job.id} has no worktree (not in a git repo)`);
    requireWorktree(job);
    if (!job.session_id) die('no worker session to resume (the worker never started). Use run --edit instead.');
    const cwd = path.resolve(o.cwd || process.cwd());
    const locked = (o.lock || []).map((p) => path.relative(job.root, path.resolve(cwd, p)));
    const missing = locked.filter((p) => !fs.existsSync(path.join(job.worktree, p)));
    if (missing.length) die(`--lock paths not found: ${missing.join(', ')}`);
    job.mode = 'edit';
    job.verify = o.verify || null;
    job.locked = locked;
    if (o.timeout) job.timeout = posNumber('timeout', job.timeout);
    const prompt = [
      'You may now edit files in this same workspace (the one you just read).',
      filesSection(),
      instructions,
      editRules(job),
      finish(job),
    ].filter(Boolean).join('\n\n');
    out(await execute(job, prompt, 'promote', { session: job.session_id }));
  },

  async fix() {
    const job = J.loadJob(rest[0] || die('which job?'));
    const notes = rest.slice(1).join(' ').trim();
    if (job.status === 'running') die(`job ${job.id} is still running`);
    if (job.mode === 'edit' || job.worktree) requireWorktree(job);
    if (!job.session_id) die('no worker session to resume (the worker never started). Use handoff instead.');
    if (job.round >= MAX_ROUNDS && !o.force) die(`job ${job.id} has used ${job.round} rounds (limit ${MAX_ROUNDS}). Ask the user before continuing; then rerun with --force.`);
    if (o.verify) job.verify = o.verify;
    const last = job.last_result?.verify;
    const prompt = [
      'FOLLOW-UP on your previous work, in the same workspace.',
      notes && `NOTES FROM THE REVIEWER:\n${notes}`,
      last && !last.passed && `The check \`${last.cmd}\` failed:\n${last.output_tail}`,
      job.mode === 'edit' && editRules(job),
      finish(job),
    ].filter(Boolean).join('\n\n');
    out(await execute(job, prompt, 'fix', { session: job.session_id }));
  },

  async handoff() {
    const job = J.loadJob(rest[0] || die('which job?'));
    if (job.status === 'running') die(`job ${job.id} is still running`);
    if (job.mode === 'edit' || job.worktree) requireWorktree(job);
    const m = pickModel(o.model?.[0]);
    const notes = rest.slice(1).join(' ').trim();
    let diff = '';
    if (job.worktree) {
      const dr = J.run('git', ['-C', job.worktree, 'diff', job.base, 'HEAD']);
      if (dr.code !== 0) die(`git diff failed: ${(dr.err || dr.out).trim()}`);
      diff = dr.out;
    }
    const b = briefState(job.state_dir, job.root);
    const prompt = [
      job.mode === 'readonly' && 'READ-ONLY: do not create, modify or delete any files.',
      b.text && `PROJECT BRIEF (if it disagrees with the code, trust the code):\n${b.text}`,
      `You are taking over a task that another agent (${job.model}) started but did not finish. It stopped with status: ${job.status}.`,
      `ORIGINAL TASK:\n${job.task}`,
      job.last_result?.summary && `ITS LAST MESSAGE:\n${job.last_result.summary}`,
      diff.trim() && `WORK SO FAR (already in this workspace; diff from the starting point):\n${headCap(diff, 30000, 'inspect the files for the rest')}`,
      notes && `NOTES:\n${notes}`,
      'Continue from the current state of the files and finish the task.',
      job.mode === 'edit' && editRules(job),
      finish(job),
    ].filter(Boolean).join('\n\n');
    Object.assign(job, { provider: m.provider, model: m.id, label: m.label, session_id: null });
    out(await execute(job, prompt, 'handoff'));
  },

  async review() {
    const target = rest[0] ? J.loadJob(rest[0]) : null;
    const models = (o.model || [undefined]).map(pickModel);
    if (models.length > 2) die('review takes one model, or two to cross-check each other');
    const focus = o.focus || 'bugs';
    const FOCUS = {
      bugs: 'correctness: wrong logic, missed edge cases, broken error handling, regressions',
      security: 'security: injection, auth or permission gaps, leaked secrets, unsafe input handling',
      architecture: 'design: wrong abstractions, coupling, things that will be hard to change. Only what matters',
      adversarial: 'break it: find inputs, states and sequences that make this change fail',
    };
    if (!FOCUS[focus]) die(`--focus must be one of ${Object.keys(FOCUS).join(', ')}`);
    let diff, cwd, targetHead = null;
    if (target) {
      if (target.mode !== 'edit' || !target.worktree) die('that job is read-only; there is no diff to review');
      requireWorktree(target);
      cwd = target.worktree;
      targetHead = J.git(cwd, 'rev-parse', 'HEAD');
      const dr = J.run('git', ['-C', cwd, 'diff', target.base, 'HEAD']);
      if (dr.code !== 0) die(`git diff failed: ${(dr.err || dr.out).trim()}`);
      diff = dr.out;
    } else {
      cwd = J.repoRoot(path.resolve(o.cwd || process.cwd())) || die('not in a git repository');
      const dr = J.run('git', ['-C', cwd, 'diff', 'HEAD']);
      if (dr.code !== 0) die(`git diff failed: ${(dr.err || dr.out).trim()}`);
      diff = dr.out;
      const untracked = J.git(cwd, 'ls-files', '--others', '--exclude-standard');
      if (untracked) diff += `\n\nNEW UNTRACKED FILES (read them directly):\n${untracked}`;
    }
    if (!diff.trim()) die('nothing to review: the diff is empty');
    o.cwd = target ? target.root : cwd; // file the review under the real repo, not the worktree path
    const prompt = [
      'READ-ONLY CODE REVIEW. Do not modify any files. You may read files in this workspace for context.',
      `Focus on ${FOCUS[focus]}.`,
      filesSection(),
      'Report only real problems you can point to in the code. At most 12 findings, most important first, one or two lines each. Write file references as plain path:line text, never as markdown links or file:// URLs.\n- [HIGH|MED|LOW] path:line — what is wrong — how it fails (a concrete input or scenario) — the fix',
      'If you find nothing significant, reply exactly: No significant issues found.',
      `DIFF:\n${headCap(diff, DIFF_MAX, 'diff too long; read the remaining changed files directly')}`,
    ].filter(Boolean).join('\n\n');
    const reviewWith = async (m) => {
      const { job } = newJob({ task: `review (${focus}) of ${target ? target.id : 'working tree'}`, model: m, mode: 'readonly', briefed: false, from: targetHead });
      Object.assign(job, { mode: 'review', target: target?.id || null, reviewed_model: target?.model || null });
      let findings = [];
      const res = await execute(job, prompt, 'review', {
        summaryMax: models.length > 1 ? 1500 : 6000,
        enrich: (w, res) => {
          findings = parseFindings(w.text);
          job.findings = findings.length;
          res.findings = findings.length;
          if (target && family(target.model) === family(m.id)) addWarning(res, `reviewer and author are both ${family(m.id)} models; a different family catches more`);
          res.next = findings.length
            ? `Check each finding against the code, then: agent-bridge mark ${job.id} --confirmed <how many were real>`
            : 'No findings. Continue with your own review of the diff.';
          return { findings: findings.length, reviewed_model: target?.model || null };
        },
      });
      return { res, findings, model: m.id, output: J.outputFile(job) };
    };
    if (models.length === 1) return out((await reviewWith(models[0])).res);

    // Two reviewers: findings both report (same file, nearby line) are very likely real; Claude checks the rest.
    const [a, b] = await Promise.all(models.map(reviewWith));
    const c = matchFindings(a.findings, b.findings);
    const line = (f) => f.text.split('\n')[0].replace(/\s+/g, ' ').slice(0, 220);
    out({
      reviews: [a, b].map((r) => ({ job: r.res.job, model: r.model, status: r.res.status, findings: r.res.findings, output: r.output, ...(r.res.warning ? { warning: r.res.warning } : {}) })),
      agreed: c.agreed.map(([x, y]) => ({ [a.model]: line(x), [b.model]: line(y) })),
      [`only_${a.model}`]: c.onlyA.map(line),
      [`only_${b.model}`]: c.onlyB.map(line),
      next: 'Agreed findings are very likely real: spot-check one. Verify every single-reviewer finding against the code (full text in each output file). Then mark both review jobs.',
    });
  },

  async mark() {
    const job = J.loadJob(rest[0] || die('which review job?'));
    if (job.mode !== 'review') die('mark is for review jobs');
    const confirmed = Number(o.confirmed);
    if (!Number.isInteger(confirmed) || confirmed < 0 || confirmed > (job.findings ?? 0)) die(`--confirmed must be 0..${job.findings ?? 0}`);
    job.marked = confirmed;
    J.saveJob(job);
    J.ledger({ kind: 'mark', job: job.id, provider: job.provider, model: job.model, confirmed, total: job.findings });
    out({ job: job.id, reviewer: job.model, confirmed, total: job.findings });
  },

  async bakeoff() {
    const task = rest.join(' ').trim() || die('give the task as the last argument');
    const models = (o.model || []).map(pickModel);
    if (models.length < 2) die('bakeoff needs at least two --model');
    const group = `b${J.newJobId().slice(1)}`;
    const context = contextFromJobs();
    await ensureBrief();
    const jobs = models.map((model) => newJob({ task, model, mode: 'edit' }));
    for (const { job } of jobs) { job.bakeoff = group; J.saveJob(job); }
    const results = await Promise.all(jobs.map(({ job, brief }) => execute(job, taskPrompt(job, brief, context), 'bakeoff')));
    out({
      bakeoff: group,
      compare: results.map((r) => ({
        job: r.job, model: `${r.provider}:${r.model}`, status: r.status, files: r.changed_files?.length ?? 0,
        diff: r.diff_stat?.split('\n').at(-1)?.trim() || '', tokens: r.tokens ? r.tokens.in + r.tokens.out : null, sec: r.elapsed_sec,
      })),
      results,
      next: 'Compare the diffs (diff_cmd of each), recommend one to the user, apply it, then discard the others with cleanup <job> --force.',
    });
  },

  async brief() {
    const m = pickModel(o.model?.[0]);
    const cwd = path.resolve(o.cwd || process.cwd());
    const root = J.repoRoot(cwd) || cwd;
    const current = briefState(J.stateDir(root), root);
    if (current.status === 'fresh' && !o.force) {
      return out({ brief: 'fresh', path: current.path, commits_behind: current.commits_behind, note: 'still fresh; use --force to rewrite' });
    }
    out(await makeBrief(m));
  },

  async apply() {
    const job = J.loadJob(rest[0] || die('which job?'));
    if (job.mode !== 'edit' || !job.worktree) die('read-only job: nothing to apply');
    if (job.status === 'running') die(`job ${job.id} is still running`);
    requireWorktree(job);
    if (job.status === 'applied' && !o.force) die(`job ${job.id} is already applied (use --force to apply it again)`);
    // Buffers end to end: decoding the diff as UTF-8 would corrupt files in other encodings.
    const diff = J.run('git', ['-C', job.worktree, 'diff', '--binary', job.base, 'HEAD'], { encoding: 'buffer' }).out;
    if (!diff.length) die('the job made no changes');
    const gitApply = (flags, env = {}) => J.run('git', ['-C', job.root, 'apply', '--whitespace=nowarn', ...flags],
      { input: diff, encoding: 'buffer', env: { ...process.env, ...env } });
    // Plain apply touches only the working tree. If it does not apply cleanly, 3-way merge in a throwaway index that
    // holds the working tree as it is now (including other applied, uncommitted jobs), then write back only the
    // merged files. The user's real index is never touched, and conflict markers never reach their files.
    let r, how = 'applied to working tree (not staged, not committed)';
    if (gitApply(['--check']).code === 0) r = gitApply([]);
    else {
      const tmpIndex = path.join(job.state_dir, `apply-${job.id}-${process.pid}.index`);
      const env = { GIT_INDEX_FILE: tmpIndex };
      const gitTmp = (...args) => J.run('git', ['-C', job.root, ...args], { env: { ...process.env, ...env } });
      const files = J.diffInfo(job.worktree, job.base).changed_files;
      try {
        fs.copyFileSync(path.resolve(job.root, J.git(job.root, 'rev-parse', '--git-path', 'index')), tmpIndex);
        gitTmp('add', '-A');
        r = gitApply(['--3way', '--cached'], env);
        const conflicts = gitTmp('ls-files', '-u', '-z').out.split('\0').filter(Boolean).map((l) => l.split('\t')[1]);
        if (r.code !== 0 || conflicts.length) {
          die('could not apply: the changes conflict with your working tree (nothing was changed)',
            { conflicts: [...new Set(conflicts)], detail: J.cap(String(r.err), 1500),
              next: `agent-bridge sync ${job.id} (the worker merges your current code and resolves the conflicts)` });
        }
        const inIndex = new Set(gitTmp('ls-files', '-z', '--', ...files).out.split('\0').filter(Boolean));
        const present = files.filter((f) => inIndex.has(f));
        if (present.length) r = gitTmp('checkout-index', '-f', '--', ...present);
        for (const f of files.filter((f) => !inIndex.has(f))) fs.rmSync(path.join(job.root, f), { force: true }); // deleted by the job
      } finally { fs.rmSync(tmpIndex, { force: true }); }
      how = 'merged with your current changes and applied to the working tree (not staged, not committed)';
    }
    if (r.code !== 0) die('could not apply the changes', { detail: J.cap(String(r.err), 1500) });
    job.status = 'applied';
    J.saveJob(job);
    J.ledger({ kind: 'applied', job: job.id, origin_model: job.origin_model, model: job.model, round: job.round });
    out({ job: job.id, result: how, files: J.diffInfo(job.worktree, job.base).changed_files, next: `Commit when ready, then: agent-bridge cleanup ${job.id}` });
  },

  async cleanup() {
    const root = J.repoRoot(path.resolve(o.cwd || process.cwd()));
    const jobs = o.all
      ? J.allJobs().filter((j) => j.root === root && j.worktree && !j.cleaned && j.status !== 'running' && (j.status === 'applied' || j.mode !== 'edit'))
      : [J.loadJob(rest[0] || die('which job? (or --all for every applied/read-only job in this repo)'))];
    const done = [];
    for (const job of jobs) {
      if (job.status === 'running') continue;
      if (job.mode === 'edit' && job.worktree && !job.cleaned && job.status !== 'applied' && !o.force) {
        die(`job ${job.id} is ${job.status}, not applied: cleanup deletes its worktree and branch, so its work would be lost. Apply it first, or use --force to discard it.`);
      }
      if (job.worktree) J.removeWorktree(job.root, job);
      job.cleaned = true;
      J.saveJob(job);
      done.push(job.id);
    }
    out({ cleaned: done });
  },

  // Bring a finished edit job up to date with the current code (including other agents' applied work).
  // Conflicts go back to the same worker session, which knows its own changes; then the tests re-run.
  async sync() {
    const job = J.loadJob(rest[0] || die('which job?'));
    if (job.mode !== 'edit') die('sync is for edit jobs');
    if (job.status === 'running') die(`job ${job.id} is still running`);
    if (job.status === 'applied') die(`job ${job.id} is already applied`);
    requireWorktree(job);
    const snap = J.snapshotCommit(job.root, job.base);
    if (J.run('git', ['-C', job.worktree, 'merge-base', '--is-ancestor', snap, 'HEAD']).code === 0) return out({ job: job.id, sync: 'already up to date' });
    J.commitAll(job.worktree, `agent-bridge: ${job.id} before sync`);
    const m = J.run('git', ['-C', job.worktree, '-c', 'user.name=agent-bridge', '-c', 'user.email=agent-bridge@localhost', '-c', 'commit.gpgsign=false',
      'merge', '--no-ff', '--no-edit', '-m', `agent-bridge: sync ${job.id} with the current code`, snap]);
    const conflicts = J.git(job.worktree, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
    if (m.code !== 0 && !conflicts.length) die(`merge failed: ${(m.err || m.out).trim()}`);
    job.base = snap; // from now on the job's changes are measured against the current code
    const diffCmd = `git -C ${shQuote(job.worktree)} diff ${snap.slice(0, 12)}..HEAD`;

    if (!conflicts.length) {
      restoreLocked(job);
      const verify = job.verify ? await runVerify(job) : null;
      const status = verify ? (verify.passed ? 'passed' : 'verify_failed') : 'completed';
      const res = { job: job.id, action: 'sync', status, conflicts: [], ...(verify ? { verify } : {}), ...J.diffInfo(job.worktree, job.base), diff_cmd: diffCmd };
      res.next = nextHint(job, res);
      Object.assign(job, { status, last_result: res });
      J.saveJob(job);
      return out(res);
    }
    const prompt = [
      'SYNC: your branch was just merged with the latest version of the project, which includes work by other agents that the user already accepted.',
      `ORIGINAL TASK (already done by you):\n${job.task}`,
      `There are merge conflicts (conflict markers) in: ${conflicts.join(', ')}.`,
      'Resolve every conflict so BOTH sides keep working. The incoming changes are already accepted: adapt your own changes to them and never drop their behavior. Remove all conflict markers.',
      editRules(job),
      finish(job),
    ].join('\n\n');
    out(await execute(job, prompt, 'sync', {
      session: job.session_id,
      enrich: (w, res) => {
        res.conflicts = conflicts;
        res.resolution_cmd = `${diffCmd} -- ${conflicts.map(shQuote).join(' ')}`;
        const left = J.run('git', ['-C', job.worktree, 'grep', '-l', '-E', '^(<<<<<<<|>>>>>>>)( |$)', 'HEAD', '--', ...conflicts]).out.trim();
        if (left) addWarning(res, `conflict markers are still in: ${left.replace(/HEAD:/g, '')}`);
        res.next = `Read only the resolution (resolution_cmd); the rest was reviewed before. Then apply, or fix with notes.`;
      },
    }));
  },

  async config() {
    const KEYS = { brief_model: 'model that writes the project brief automatically before the first job in a repo (empty value turns it off)' };
    const c = J.readConfig();
    const [key, ...val] = rest;
    if (!key) return out({ config: c, keys: KEYS });
    if (!KEYS[key]) die(`unknown key "${key}"; known: ${Object.keys(KEYS).join(', ')}`);
    if (!val.length) return out({ [key]: c[key] ?? null });
    const v = val.join(' ').trim();
    if (v) { pickModel(v); c[key] = v; } else delete c[key];
    J.writeConfig(c);
    out({ [key]: c[key] ?? null });
  },

  async cancel() {
    const job = J.loadJob(rest[0] || die('which job?'));
    if (job.status !== 'running') die(`job ${job.id} is ${job.status}, not running`);
    process.kill(job.pid, 'SIGUSR2');
    out({ job: job.id, cancelling: true, next: `Partial work is kept. In a few seconds: agent-bridge status ${job.id}` });
  },

  // Claude Code status bar: must be instant, so it reads cached quota and refreshes it in the background.
  // Claude Code status bar. Runs every second on the user's machine and never reaches Claude's context: zero tokens.
  // Line 1: all three budgets. Then one line per running job, and jobs that finished in the last minute.
  async statusline() {
    let input = {};
    if (!process.stdin.isTTY) {
      try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); recordClaudeSession(input); } catch { /* never fail */ }
    }
    const q = J.readJson(QUOTA_CACHE);
    if (!q || Date.now() - q.at > QUOTA_TTL_MS) {
      spawn(process.execPath, [process.argv[1], 'quota', '--refresh-cache'], { stdio: 'ignore', detached: true }).unref();
    }
    const C = { reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m', cyan: '\x1b[36m', magenta: '\x1b[35m', orange: '\x1b[38;5;208m' };
    const paint = (c, t) => `${c}${t}${C.reset}`;
    const MARK = { claude: paint(C.orange, '◉'), agy: paint(C.cyan, '▲'), cursor: paint(C.magenta, '◆') };
    // Remaining capacity as a 5-step bar: green, yellow under 50%, red under 20%.
    const meter = (left) => {
      const n = Math.max(0, Math.min(5, Math.round(left / 20)));
      const c = left < 20 ? C.red : left < 50 ? C.yellow : C.green;
      return `${paint(c, '▰'.repeat(n) + '▱'.repeat(5 - n))} ${Math.round(left)}%${left < 20 ? paint(C.red, ' ⚠') : ''}`;
    };
    const clock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
    const short = (id) => id.replace(/^(claude|gemini)-(4-)?/, '').replace(/-medium/, '-med');

    // Header: each budget is a 2-row block, a pixel icon on the left and two rows of text.
    const blocks = [];
    const rl = input.rate_limits;
    if (rl?.five_hour || input.context_window) {
      const a = `${paint(C.orange, 'claude')}${rl?.five_hour ? ` 5h ${meter(100 - rl.five_hour.used_percentage)}` : ''}`;
      const b = [];
      if (rl?.seven_day) b.push(`wk ${Math.round(100 - rl.seven_day.used_percentage)}%`);
      const u = input.context_window?.current_usage || {};
      const ctx = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      if (ctx) b.push(`ctx ${fmtTok(ctx)}${ctx > 200000 ? paint(C.yellow, ' ⚠ /compact') : ''}`);
      const exp = input.prompt_cache?.expires_at;
      if (exp) {
        const m = Math.round((exp * 1000 - Date.now()) / 60000);
        b.push(m > 0 ? `cache ${m}m` : paint(C.dim, 'cache cold'));
      }
      blocks.push([ICONS.claude, a, b.join(' · ')]);
    }
    const gem = findAgyPool(q?.agy?.pools, 'gemini')?.[1];
    if (gem) {
      blocks.push([ICONS.agy, `${paint(C.cyan, 'agy')} 5h ${gem.five_hour ? meter(gem.five_hour.remaining_pct) : '?'}`,
        `wk ${gem.weekly ? `${Math.round(gem.weekly.remaining_pct)}%` : '?'}`]);
    }
    if (typeof q?.cursor?.total_used_pct === 'number') {
      const pace = q.cursor.pace ? (isAheadOfPace(q.cursor.pace) ? paint(C.yellow, '⚡ahead') : paint(C.green, '✓pace')) : '';
      blocks.push([ICONS.cursor, `${paint(C.magenta, 'cursor')} ${meter(100 - Math.max(q.cursor.auto_used_pct ?? 0, q.cursor.api_used_pct ?? 0))}`, pace]);
    }
    const width = (t) => [...J.stripAnsi(t)].length;
    const row = (i) => blocks.map(([icon, ...txt]) => {
      const w = Math.max(...txt.map(width));
      return `${icon[i]} ${txt[i]}${' '.repeat(w - width(txt[i]))}`;
    }).join('    ').trimEnd();
    const lines = blocks.length ? [row(0), row(1)] : ['agent-bridge: idle'];

    const jobs = J.allJobs();
    const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
    const ICON = { thinking: '💭 thinking', writing: '✍️ writing', testing: '🧪 testing', tool: '🔧 working' };
    const running = jobs.filter((j) => j.status === 'running' && !J.jobDied(j));
    for (const j of running.slice(0, 4)) {
      const p = progressInfo(j);
      const frac = j.timeout ? p.sec / j.timeout : 0;
      const n = Math.min(6, Math.round(frac * 6));
      const bar = paint(frac > 0.8 ? C.red : frac > 0.5 ? C.yellow : C.green, '▰'.repeat(n) + '▱'.repeat(6 - n));
      lines.push(`${SPIN[p.sec % SPIN.length]} ${MARK[j.provider] || '▶'} ${short(j.model).padEnd(17)} ${clock(p.sec)}/${clock(j.timeout || 0)} ${bar} 🔧${p.tools} ${ICON[p.activity] || '⏳ starting'}${p.last ? paint(C.dim, ` · ${p.last}`) : ''}`);
    }
    if (running.length > 4) lines.push(paint(C.dim, `  +${running.length - 4} more running`));

    // Finished in the last 60 seconds: a short flash so completions are noticed.
    const recent = jobs.filter((j) => j.status !== 'running' && j.last_result && j.started_at && Date.now() - Date.parse(j.updated) < 60000);
    for (const j of recent.slice(0, 3)) {
      const r = j.last_result;
      const ok = ['passed', 'completed', 'applied'].includes(j.status);
      const mark = ok ? paint(C.green, '✓') : j.status === 'cancelled' ? '⏹' : paint(C.red, '✗');
      const what = r.findings !== undefined ? `${r.findings} findings` : r.changed_files ? `${r.changed_files.length} files` : '';
      const ago = Math.round((Date.now() - Date.parse(j.updated)) / 1000);
      lines.push(`${mark} ${MARK[j.provider] || '▶'} ${short(j.model).padEnd(17)} ${j.status}${what ? ` · ${what}` : ''} · took ${clock(r.elapsed_sec || 0)} ${paint(C.dim, `· ${ago}s ago`)}`);
    }
    process.stdout.write(lines.join('\n'));
  },

  async status() {
    if (rest[0]) {
      const job = J.loadJob(rest[0]);
      if (job.status === 'running') return out({ job: job.id, status: 'running', model: `${job.provider}:${job.model}`, progress: progress(job), task: job.task });
      return out({ ...job.last_result, status: job.status, task: job.task, history: job.history });
    }
    const root = J.repoRoot(path.resolve(o.cwd || process.cwd())) || path.resolve(o.cwd || process.cwd());
    const jobs = J.allJobs().filter((j) => o.all || j.root === root)
      .map((j) => (J.jobDied(j) ? { ...j, status: 'died' } : j))
      .sort((a, b) => b.created.localeCompare(a.created)).slice(0, 25);
    if (!jobs.length) return out('no jobs yet');
    out(jobs.map((j) => `${j.id}  ${(j.status || 'unknown').padEnd(14)} ${`${j.provider}:${j.model}`.padEnd(40)} r${j.round}  ${j.cleaned ? 'cleaned ' : ''}${j.task.replace(/\s+/g, ' ').slice(0, 60)}${j.status === 'running' ? `\n             ${progress(j)}` : ''}`).join('\n'));
  },

  async report() {
    const days = posNumber('days', 7);
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const all = J.readLedger().filter((e) => e.ts >= since);
    const calls = all.filter((e) => e.kind === 'call');
    const fmt = fmtTok;
    const lines = [`agent-bridge report: last ${days} day(s)`, ''];

    // Savings: tokens the workers burned vs what reached Claude.
    const byModel = {};
    for (const c of calls) {
      const k = `${c.provider}:${c.model}`;
      const s = (byModel[k] ||= { calls: 0, in: 0, out: 0, cached: 0, back: 0 });
      s.calls++; s.in += c.in || 0; s.out += c.out || 0; s.cached += c.cached || 0; s.back += (c.returned_chars || 0) / 4;
    }
    const tot = Object.values(byModel).reduce((a, s) => ({ in: a.in + s.in, out: a.out + s.out, back: a.back + s.back }), { in: 0, out: 0, back: 0 });
    lines.push('SAVINGS (worker tokens on your subscriptions vs tokens handed back to Claude, est. chars/4)');
    lines.push(`  ${'model'.padEnd(42)} ${'calls'.padStart(5)} ${'worker in'.padStart(10)} ${'out'.padStart(8)} ${'to Claude'.padStart(10)}`);
    for (const [k, s] of Object.entries(byModel).sort((a, b) => b[1].in - a[1].in)) {
      lines.push(`  ${k.padEnd(42)} ${String(s.calls).padStart(5)} ${fmt(s.in).padStart(10)} ${fmt(s.out).padStart(8)} ${fmt(s.back).padStart(10)}`);
    }
    lines.push(`  TOTAL: workers ${fmt(tot.in + tot.out)} tokens, Claude read ~${fmt(tot.back)} of results (plus the diffs it reviewed)`, '');
    const cu = claudeUsage(since);
    if (cu) {
      const fresh = cu.in + cu.cache_write + cu.out;
      lines.push(`CLAUDE (measured from ${cu.sessions} Claude Code session transcript${cu.sessions === 1 ? '' : 's'}; includes all work in those sessions, not just delegation)`);
      lines.push(`  input ${fmt(cu.in)} · cache writes ${fmt(cu.cache_write)} · cache reads ${fmt(cu.cache_read)} · output ${fmt(cu.out)}`);
      lines.push(`  workers did ${fmt(tot.in + tot.out)} tokens of work for ${fmt(fresh)} fresh Claude tokens (${fresh ? ((tot.in + tot.out) / fresh).toFixed(1) : '-'}x)`, '');
    } else lines.push('CLAUDE: not measured yet (the status bar records sessions; it needs to be enabled)', '');

    // Scorecard: per authoring model.
    const jobs = {};
    for (const c of calls.filter((c) => c.mode === 'edit')) {
      (jobs[c.job] ||= []).push(c);
    }
    const applied = new Map(all.filter((e) => e.kind === 'applied').map((e) => [e.job, e.model]));
    const score = {};
    const entry = (m) => (score[m] ||= { jobs: 0, verified: 0, first: 0, passed: 0, rounds: 0, tokens: 0, vtokens: 0, applied: 0 });
    for (const [id, jobCalls] of Object.entries(jobs)) {
      const modelsInJob = new Set(jobCalls.map((c) => c.model));
      for (const m of modelsInJob) entry(m).jobs++;
      for (const c of jobCalls) entry(c.model).tokens += (c.in || 0) + (c.out || 0);
      if (applied.has(id)) entry(applied.get(id) || jobCalls.at(-1).model).applied++;
      const verified = jobCalls.filter((c) => c.verify !== null);
      if (!verified.length) continue;
      for (const m of modelsInJob) entry(m).verified++;
      for (const c of jobCalls) entry(c.model).vtokens += (c.in || 0) + (c.out || 0);
      const firstCall = jobCalls.find((c) => c.round === 1);
      if (firstCall?.verify === true) entry(firstCall.model).first++;
      const pass = jobCalls.find((c) => c.verify === true);
      if (pass) { entry(pass.model).passed++; entry(pass.model).rounds += pass.round; }
    }
    lines.push('SCORECARD (authoring model; pass rates only count jobs run with --verify)');
    lines.push(`  ${'model'.padEnd(34)} ${'jobs'.padStart(4)} ${'1st-try'.padStart(8)} ${'passed'.padStart(7)} ${'avg rnds'.padStart(8)} ${'tok/job'.padStart(8)} ${'tok/pass'.padStart(8)} ${'applied'.padStart(7)}`);
    const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');
    for (const [m, s] of Object.entries(score)) {
      lines.push(`  ${m.padEnd(34)} ${String(s.jobs).padStart(4)} ${pct(s.first, s.verified).padStart(8)} ${pct(s.passed, s.verified).padStart(7)} ${(s.passed ? (s.rounds / s.passed).toFixed(1) : '-').padStart(8)} ${fmt(s.tokens / s.jobs).padStart(8)} ${(s.passed ? fmt(s.vtokens / s.passed) : '-').padStart(8)} ${String(s.applied).padStart(7)}`);
    }
    if (!Object.keys(score).length) lines.push('  (no coding jobs yet)');

    const reviews = {};
    const reviewer = (m) => (reviews[m] ||= { reviews: 0, findings: 0, confirmed: 0, marked: 0, tokens: 0 });
    for (const c of calls.filter((c) => c.action === 'review')) {
      const r = reviewer(c.model);
      r.reviews++; r.findings += c.findings || 0; r.tokens += (c.in || 0) + (c.out || 0);
    }
    const lastMark = new Map();
    for (const m of all.filter((e) => e.kind === 'mark')) lastMark.set(m.job, m);
    for (const m of lastMark.values()) { reviewer(m.model).confirmed += m.confirmed; reviewer(m.model).marked += m.total; }
    if (Object.keys(reviews).length) {
      lines.push('', 'REVIEWERS (precision = findings that held up when checked)');
      for (const [m, r] of Object.entries(reviews)) {
        lines.push(`  ${m.padEnd(34)} ${r.reviews} reviews, ${r.findings} findings, precision ${pct(r.confirmed, r.marked)}, tok/confirmed ${r.confirmed ? fmt(r.tokens / r.confirmed) : '-'}`);
      }
    }

    const q = await freshQuota();
    lines.push('', ...quotaLines(q.agy, q.cursor));
    out(lines.join('\n'));
  },
};

if (!cmd || o.help || cmd === 'help') { out(HELP); process.exit(0); }
if (!commands[cmd]) die(`unknown command "${cmd}". Run agent-bridge --help.`);
try { await commands[cmd](); } catch (e) { die(e.message); }
