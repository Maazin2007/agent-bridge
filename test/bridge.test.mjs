// Run: node --test test/
// Unit tests for the parsers/matcher plus an end-to-end loop against fake worker CLIs (no tokens spent).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-test-'));
process.env.AGENT_BRIDGE_HOME = path.join(tmp, 'home');
process.env.AGY_BIN = path.join(here, 'fakes/agy.mjs');
process.env.CURSOR_BIN = path.join(here, 'fakes/cursor-agent.mjs');
process.env.AGENT_BRIDGE_CURSOR_QUOTA = 'off';
process.env.AGENT_BRIDGE_NOTIFY = 'off';
for (const f of ['agy.mjs', 'cursor-agent.mjs']) fs.chmodSync(path.join(here, 'fakes', f), 0o755);

const { fixJson, parseAgy, parseCursor, resolveModel, parseAgyModels, parseCursorModels, classify } = await import('../lib/workers.mjs');
const { parseAgyUsage, unsealCursorToken, findAgyPool, cursorPool, cursorQuota, quotaCheck, cursorPace, minusOneMonth, isAheadOfPace } = await import('../lib/quota.mjs');
const { newJobId } = await import('../lib/jobs.mjs');

test('agy output with raw newlines in strings parses', () => {
  const r = parseAgy('{"conversation_id":"c1","status":"SUCCESS","response":"line1\nline2\n","usage":{"input_tokens":5,"output_tokens":2}}');
  assert.equal(r.ok, true);
  assert.equal(r.text, 'line1\nline2');
  assert.equal(r.session_id, 'c1');
  assert.equal(r.usage.in, 5);
  assert.equal(JSON.parse(fixJson('{"a":"x\ty"}')).a, 'x\ty');
});

test('empty SUCCESS from agy (denied tool) is a failure, not an answer', () => {
  const r = parseAgy('{"conversation_id":"c","status":"SUCCESS","response":"","denied_actions":[{"action":"command","display_name":"Bash"}]}');
  assert.equal(r.ok, false);
  assert.match(r.error, /denied: Bash/);
  assert.equal(classify(r, '', 0, false), 'failed');
  assert.equal(parseCursor('{"type":"result","is_error":false,"result":"","session_id":"s"}').ok, false);
});

test('agy stream-json: result line parses, progress reads tool steps', async () => {
  const out = [
    '{"event":"init","conversation_id":"c9"}',
    '{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"parameters":{"Path":"/r/math.mjs"}}}}',
    '{"event":"result","result":{"conversation_id":"c9","status":"SUCCESS","response":"hello\\nworld\\n","usage":{"input_tokens":7}}}',
  ].join('\n');
  const r = parseAgy(out);
  assert.deepEqual([r.ok, r.text, r.session_id, r.usage.in], [true, 'hello\nworld', 'c9', 7]);
  const { progress } = await import('../lib/workers.mjs');
  const log = path.join(tmp, 'p.log');
  fs.writeFileSync(log, '\n===== start\n' + out.split('\n').slice(0, 2).join('\n') + '\n');
  assert.match(progress({ provider: 'agy', log, root: '/r', started_at: new Date().toISOString() }), /0m · 1 tool call · last: read_file math\.mjs/);
});

test('agy quota error that exits 0 is classified as quota_exceeded', () => {
  const r = parseAgy('{"conversation_id":"c","status":"ERROR","response":"RESOURCE_EXHAUSTED: quota exceeded"}');
  assert.equal(classify(r, '', 0, false), 'quota_exceeded');
  const ok = parseAgy('{"conversation_id":"c","status":"SUCCESS","response":"Added a rate limiter that returns 429 when the limit is exceeded."}');
  assert.equal(classify(ok, '', 0, false), 'completed', 'a successful answer that mentions limits is not a quota error');
});

test('cursor stream-json parsing keeps session and final text', () => {
  const lines = [
    '{"type":"system","subtype":"init","session_id":"s1"}',
    'not json',
    '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]},"session_id":"s1"}',
    '{"type":"result","is_error":false,"result":"done","session_id":"s1","usage":{"inputTokens":10,"outputTokens":3}}',
  ].join('\n');
  const r = parseCursor(lines);
  assert.deepEqual([r.ok, r.text, r.session_id, r.usage.in], [true, 'done', 's1', 10]);
  assert.equal(parseCursor('{"type":"system","session_id":"s2"}').ok, false);
});

test('plain English resolves to exact models', () => {
  const models = {
    agy: parseAgyModels('Fetching...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-carbon-low\tGemini 4 Carbon (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)'),
    cursor: parseCursorModels('Available models\n\ngemini-4-neon-high - Gemini 4 Neon High\nclaude-fable-5-2-high - Fable\nclaude-fable-5-2-high-fast - Fable Fast\nclaude-fable-5-2-xhigh - Fable XH\ngrok-4.7-medium-fast - Grok 4.7 Medium Fast​​\nclaude-opus-5-5-high - Opus'),
  };
  const id = (q, p) => { const r = resolveModel(q, models, p); return r.error ? 'ERR' : `${r.provider}:${r.id}`; };
  assert.equal(id('cursor fable 5.2 high'), 'cursor:claude-fable-5-2-high');
  assert.equal(id('Fable 5.2 extra high'), 'cursor:claude-fable-5-2-xhigh');
  assert.equal(id('use grok 4.7 medium fast'), 'cursor:grok-4.7-medium-fast');
  assert.equal(id('neon high'), 'agy:gemini-4-neon-high', 'gemini defaults to agy');
  assert.equal(id('cursor neon high'), 'cursor:gemini-4-neon-high');
  assert.equal(id('opus 5.5 high'), 'ERR', 'same model on both providers is ambiguous');
  assert.equal(id('antigravity opus 5.5 high'), 'agy:claude-opus-5-5-high');
  assert.equal(id('fable 5.2'), 'ERR', 'effort missing -> ambiguous');
  const miss = resolveModel('carbon max', models);
  assert.ok(miss.error && miss.candidates.some((c) => c.id === 'gemini-4-carbon-low'));
});

test('agy /usage parsing', () => {
  const p = parseAgyUsage('Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-16T06:20:28Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t');
  assert.equal(p['Gemini Models'].weekly.remaining_pct, 99);
  assert.equal(p['Claude and GPT models'].five_hour.remaining_pct, 100);
});

test('cursor safe-storage token unseals', () => {
  const jwt = 'aaa.eyJzdWIiOiJhdXRoMHx1c2VyXzEyMyJ9.sig';
  const key = crypto.pbkdf2Sync('pw', 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const sealed = 'cursor-safe-storage:v1:' + Buffer.concat([Buffer.from('v10'), c.update(jwt), c.final()]).toString('base64');
  assert.equal(unsealCursorToken(sealed, 'pw'), jwt);
  assert.equal(unsealCursorToken(jwt, ''), jwt);
});

// ---------- end to end ----------

const CLI = path.join(here, '../bin/agent-bridge.mjs');
const repo = path.join(tmp, 'repo');
const sh = (cmd, args, cwd = repo, env = {}) => spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
const bridgeIn = (cwd, args, env) => {
  const r = sh(process.execPath, [CLI, ...args], cwd, env);
  try { return JSON.parse(r.stdout); } catch { return { raw: r.stdout, stderr: r.stderr, code: r.status }; }
};
const bridge = (...args) => bridgeIn(repo, args);
const commit = (dir, msg) => { sh('git', ['add', '-A'], dir); sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg], dir); };
function mkRepo(name, files) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  sh('git', ['init', '-q'], dir);
  commit(dir, 'init');
  return dir;
}
const jobFiles = () => {
  const repos = path.join(process.env.AGENT_BRIDGE_HOME, 'repos');
  return fs.readdirSync(repos).flatMap((r) => fs.readdirSync(path.join(repos, r, 'jobs')).map((f) => path.join(repos, r, 'jobs', f)));
};
const savedJob = (id) => JSON.parse(fs.readFileSync(jobFiles().find((f) => f.endsWith(`${id}.json`)), 'utf8'));
const bridgeEnv = (extraEnv, ...args) => bridgeIn(repo, args, extraEnv);

test('end to end: run -> verify fails -> fix same session -> passes -> apply -> review -> handoff -> bakeoff -> report', () => {
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'math.mjs'), 'export const add = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(repo, 'test.mjs'), "import { add } from './math.mjs';\nif (add(2, 3) !== 5) { console.error('add(2,3) = ' + add(2, 3)); process.exit(1); }\n");
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  sh('git', ['init', '-q']);
  sh('git', ['add', '-A']);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi, uncommitted edit\n');
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'untracked\n');

  const r1 = bridge('run', '--model', 'hydrogen low', '--edit', '--verify', 'node test.mjs', 'make add correct');
  assert.equal(r1.status, 'verify_failed', JSON.stringify(r1));
  assert.match(r1.verify.output_tail, /add\(2,3\) = 6/);
  assert.deepEqual(r1.changed_files, ['math.mjs'], 'snapshot of uncommitted work is not counted as worker changes');
  assert.ok(fs.existsSync(path.join(r1.worktree, 'notes.txt')), 'untracked files copied into the worktree');
  assert.match(r1.quota, /WARNING: agy Gemini Models five-hour quota at 15%/);

  const r2 = bridge('fix', r1.job, 'use + not *');
  assert.equal(r2.status, 'passed', JSON.stringify(r2));
  assert.equal(r2.round, 2);
  const job = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(r1.log)), 'jobs', `${r1.job}.json`)));
  assert.equal(job.history.length, 2);

  const rv = bridge('review', r1.job, '--model', 'cursor grok 4.7 medium');
  assert.equal(rv.status, 'completed', JSON.stringify(rv));
  const rv2 = bridge('review', r1.job, '--model', 'neon high');
  assert.equal(rv2.findings, 2);
  assert.match(rv2.warning, /both google/);
  assert.equal(bridge('mark', rv2.job, '--confirmed', '1').confirmed, 1);
  assert.ok(bridge('mark', rv2.job, '--confirmed', '5').error);

  const ap = bridge('apply', r1.job);
  assert.match(ap.result, /not staged/, JSON.stringify(ap));
  assert.equal(fs.readFileSync(path.join(repo, 'math.mjs'), 'utf8'), 'export const add = (a, b) => a + b;\n');
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'hi, uncommitted edit\n', 'user edits untouched');
  assert.deepEqual(bridge('cleanup', r1.job).cleaned, [r1.job]);
  assert.ok(!fs.existsSync(r1.worktree));
  sh('git', ['checkout', '--', 'math.mjs']);

  const q = bridge('run', '--model', 'neon high', '--edit', 'QUOTA_PLEASE do something');
  assert.equal(q.status, 'quota_exceeded', JSON.stringify(q));
  const h = bridge('handoff', q.job, '--model', 'cursor fable 5.2 high');
  assert.equal(h.status, 'completed', JSON.stringify(h));
  assert.equal(h.provider, 'cursor');
  assert.match(h.privacy, /zero-data-retention/);

  const ro = bridge('run', '--model', 'hydrogen low', 'what does add do?');
  assert.equal(ro.summary, 'answer from gemini-4-hydrogen-low');
  assert.equal(bridge('run', '--model', 'carbon max', 'x').candidates !== undefined, true);

  const br = bridge('brief', '--model', 'hydrogen low');
  assert.ok(br.brief_path && fs.existsSync(br.brief_path), JSON.stringify(br));
  assert.equal(bridge('brief', '--model', 'hydrogen low').brief, 'fresh');
  assert.equal(bridge('run', '--model', 'hydrogen low', 'q').brief, 'fresh');

  const b = bridge('bakeoff', '--model', 'hydrogen low', '--model', 'cursor fable 5.2 high', '--verify', 'node test.mjs', 'make add correct');
  assert.deepEqual(b.compare.map((c) => c.status).sort(), ['passed', 'verify_failed'], JSON.stringify(b.compare));

  const rep = sh(process.execPath, [CLI, 'report']).stdout;
  assert.match(rep, /SCORECARD/);
  assert.match(rep, /gemini-4-hydrogen-low\s+2\s+0%\s+50%\s+2\.0/, rep);
  assert.match(rep, /precision 50%/);
});

test('slow job: live progress, status bar, cancel keeps partial result, compact log, effort timeout', async () => {
  const child = spawn(process.execPath, [CLI, 'run', '--model', 'cursor fable 5.2 high', 'SLOW_PLEASE look around'], { cwd: repo });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  const until = async (fn) => { for (let i = 0; i < 100; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error('timed out waiting'); };
  const line = await until(() => { const l = sh(process.execPath, [CLI, 'status']).stdout; return /running[\s\S]*1 tool call · last: read math\.mjs · thinking/.test(l) && l; });
  const id = line.match(/(j\d{4}-[0-9a-f]{8})\s+running/)[1];
  assert.match(sh(process.execPath, [CLI, 'statusline']).stdout.replace(/\x1b\[[\d;]*m/g, ''), /◆ fable-5-2-high\s+0:\d\d\/20:00 \S+ 🔧1 💭 thinking · read math\.mjs/);
  const job = JSON.parse(fs.readFileSync(path.join(process.env.AGENT_BRIDGE_HOME, 'repos', fs.readdirSync(path.join(process.env.AGENT_BRIDGE_HOME, 'repos')).find((d) => d.startsWith('repo-')), 'jobs', `${id}.json`)));
  assert.equal(job.timeout, 1200, 'high effort -> 20 minutes');
  assert.equal(bridge('cancel', id).cancelling, true);
  await new Promise((r) => child.on('close', r));
  const res = JSON.parse(stdout);
  assert.equal(res.status, 'cancelled');
  assert.match(res.next, /handoff/);
  const log = fs.readFileSync(res.log, 'utf8');
  assert.match(log, /\{"type":"thinking","text":"I should read"\}/, 'reasoning deltas merged into one line');
  assert.doesNotMatch(log, /"subtype":"delta"/);
  assert.match(bridge('cancel', id).error, /not running/);
});

test('several models answer a read-only question in parallel; bad numbers are rejected', () => {
  const r = bridge('run', '--model', 'hydrogen low', '--model', 'cursor grok 4.7 medium', 'what does add do?');
  assert.equal(r.results.length, 2);
  assert.deepEqual(r.results.map((x) => x.provider).sort(), ['agy', 'cursor']);
  assert.match(bridge('run', '--model', 'hydrogen low', '--model', 'neon high', '--edit', 'x').error, /bakeoff/);
  assert.match(bridge('run', '--model', 'hydrogen low', '--timeout', '10m', 'x').error, /positive number/);
});

test('quota helpers: agy substring pool match, cursorPool via family, cursorQuota sqlite3 error', async () => {
  const pools = { 'Gemini 4 Models': { weekly: { remaining_pct: 80 } }, 'Claude / GPT': { weekly: { remaining_pct: 50 } } };
  assert.equal(findAgyPool(pools, 'gemini-4-neon-high')[0], 'Gemini 4 Models');
  assert.equal(findAgyPool(pools, 'claude-opus-5-5-high')[0], 'Claude / GPT');
  assert.equal(cursorPool('auto'), 'auto_used_pct');
  assert.equal(cursorPool('composer-1'), 'auto_used_pct');
  assert.equal(cursorPool('cursor-composer-1'), 'auto_used_pct');
  assert.equal(cursorPool('cursor-claude-opus'), 'api_used_pct');
  assert.equal(cursorPool('claude-fable-5-2-high'), 'api_used_pct');

  if (process.platform === 'darwin') {
    const fakeBin = path.join(tmp, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeSqlite = path.join(fakeBin, 'sqlite3');
    fs.writeFileSync(fakeSqlite, '#!/bin/sh\necho "args:$*" >&2\nexit 1\n', { mode: 0o755 });
    const prevOff = process.env.AGENT_BRIDGE_CURSOR_QUOTA;
    const prevPath = process.env.PATH;
    try {
      delete process.env.AGENT_BRIDGE_CURSOR_QUOTA;
      process.env.PATH = `${fakeBin}:${prevPath}`;
      const q = await cursorQuota();
      assert.match(q.error, /args:.*-cmd \.timeout 2000/, 'sqlite3 receives .timeout 2000 and returns stderr on failure');
      assert.doesNotMatch(q.error, /no Cursor login found/);
    } finally {
      process.env.AGENT_BRIDGE_CURSOR_QUOTA = prevOff;
      process.env.PATH = prevPath;
    }
  }
});

test('newJobId uses 4 random bytes (8 hex chars) and diff_cmd single-quotes worktree', () => {
  assert.match(newJobId(), /^j\d{4}-[0-9a-f]{8}$/);
  const r = bridge('run', '--model', 'hydrogen low', '--edit', 'quote test');
  assert.ok(r.diff_cmd.startsWith(`git -C '${r.worktree}' diff `), r.diff_cmd);
  bridge('cleanup', r.job, '--force');
});

test('requireWorktree guards cleaned jobs for fix, handoff and review', () => {
  const r = bridge('run', '--model', 'hydrogen low', '--edit', 'clean me');
  assert.deepEqual(bridge('cleanup', r.job, '--force').cleaned, [r.job]);
  assert.match(bridge('fix', r.job, 'more').error, /was cleaned up; its worktree is gone/);
  assert.match(bridge('handoff', r.job, '--model', 'cursor fable 5.2 high').error, /was cleaned up; its worktree is gone/);
  assert.match(bridge('review', r.job, '--model', 'cursor grok 4.7 medium').error, /was cleaned up; its worktree is gone/);
  assert.match(bridge('apply', r.job).error, /was cleaned up; its worktree is gone/);
});

test('review counts numbered/bold findings, warns on reviewer commit without overwriting, and report uses last mark', () => {
  const isoHome = path.join(tmp, 'home-review');
  const env = { AGENT_BRIDGE_HOME: isoHome };
  const r = bridgeEnv(env, 'run', '--model', 'hydrogen low', '--edit', 'edit for review');
  const rv = bridgeEnv({
    ...env,
    FAKE_COMMIT_IN_REVIEW: '1',
    FAKE_REVIEW_RESPONSE: '1. **[HIGH]** math.mjs:1 — bug\\n2) [MED] math.mjs:2 — edge\\n**[LOW]** math.mjs:3 — nit',
  }, 'review', r.job, '--model', 'neon high');
  assert.equal(rv.findings, 3, JSON.stringify(rv));
  assert.match(rv.warning, /read-only worker modified files; the changes were discarded/, 'HEAD commit by reviewer flagged and discarded');
  assert.match(rv.warning, /both google/, 'same-family warning preserved alongside violation');
  const rvJob = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(rv.log)), 'jobs', `${rv.job}.json`), 'utf8'));
  assert.notEqual(rvJob.worktree, r.worktree, 'reviewer runs in its own worktree, not the author worktree');
  assert.ok(!fs.existsSync(path.join(rvJob.worktree, 'sneaky.txt')), 'reviewer changes discarded by reset+clean');
  assert.ok(!fs.existsSync(path.join(r.worktree, 'sneaky.txt')), 'author worktree untouched');

  bridgeEnv(env, 'mark', rv.job, '--confirmed', '3');
  bridgeEnv(env, 'mark', rv.job, '--confirmed', '1');
  const jobFile = path.join(path.dirname(path.dirname(rv.log)), 'jobs', `${rv.job}.json`);
  assert.equal(JSON.parse(fs.readFileSync(jobFile, 'utf8')).marked, 1);

  const rep = sh(process.execPath, [CLI, 'report'], repo, { ...process.env, ...env }).stdout;
  assert.match(rep, /precision 33%/, rep);
  bridgeEnv(env, 'cleanup', r.job, '--force');
});

test('report scorecard attributes handoff tokens and pass to the model that made each call', () => {
  const isoHome = path.join(tmp, 'home-handoff');
  const env = { AGENT_BRIDGE_HOME: isoHome };
  const r1 = bridgeEnv(env, 'run', '--model', 'hydrogen low', '--edit', '--verify', 'node test.mjs', 'fix add');
  assert.equal(r1.status, 'verify_failed');
  const r2 = bridgeEnv(env, 'handoff', r1.job, '--model', 'cursor fable 5.2 high');
  assert.equal(r2.status, 'passed', JSON.stringify(r2));
  const rep = sh(process.execPath, [CLI, 'report'], repo, { ...process.env, ...env }).stdout;
  assert.match(rep, /gemini-4-hydrogen-low\s+1\s+0%\s+0%\s+-\s+1\.1k/, rep);
  assert.match(rep, /claude-fable-5-2-high\s+1\s+0%\s+100%\s+2\.0\s+2\.1k/, rep);
  bridgeEnv(env, 'cleanup', r1.job, '--force');
});

test('brief saves full text without truncation, refuses [truncated prefix, and skips newJob when fresh', () => {
  const isoHome = path.join(tmp, 'home-brief');
  const env = { AGENT_BRIDGE_HOME: isoHome };

  const bad = bridgeEnv({ ...env, FAKE_BRIEF_RESPONSE: '[truncated: bad] ' + 'x'.repeat(300) }, 'brief', '--model', 'hydrogen low');
  assert.equal(bad.brief_path, undefined, 'refuses to save text starting with [truncated');

  const longText = '# Full Brief\\n' + 'A'.repeat(13000);
  const ok = bridgeEnv({ ...env, FAKE_BRIEF_RESPONSE: longText }, 'brief', '--model', 'hydrogen low');
  assert.ok(ok.brief_path && fs.existsSync(ok.brief_path));
  const saved = fs.readFileSync(ok.brief_path, 'utf8');
  assert.ok(saved.startsWith('# Full Brief\n') && saved.length > 13000, 'full untruncated brief saved');

  const jobsDir = path.join(path.dirname(ok.brief_path), 'jobs');
  const beforeCount = fs.readdirSync(jobsDir).length;
  const fresh = bridgeEnv(env, 'brief', '--model', 'hydrogen low');
  assert.equal(fresh.brief, 'fresh');
  assert.equal(fs.readdirSync(jobsDir).length, beforeCount, 'fresh brief creates no orphan job file');
});

test('cleanup refuses unapplied work; apply never leaves conflict markers and refuses to apply twice', () => {
  const dir = mkRepo('repo2', { 'math.mjs': 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n' });
  const b = (...args) => bridgeIn(dir, args);
  const appended = b('run', '--model', 'hydrogen low', '--edit', 'APPEND_PLEASE');
  const rewritten = b('run', '--model', 'hydrogen low', '--edit', 'rewrite it');
  assert.equal(rewritten.status, 'completed', JSON.stringify(rewritten));

  assert.match(b('cleanup', rewritten.job).error, /would be lost/);
  assert.ok(fs.existsSync(rewritten.worktree), 'unapplied worktree kept');

  fs.writeFileSync(path.join(dir, 'math.mjs'), 'l1\nl2\nl3\nl4\nl5\nL6\nl7\nl8\n');
  commit(dir, 'user edit');
  const conflict = b('apply', rewritten.job);
  assert.match(conflict.error, /conflict/, JSON.stringify(conflict));
  assert.deepEqual(conflict.conflicts, ['math.mjs']);
  assert.equal(fs.readFileSync(path.join(dir, 'math.mjs'), 'utf8'), 'l1\nl2\nl3\nl4\nl5\nL6\nl7\nl8\n', 'no conflict markers');
  assert.equal(sh('git', ['status', '--porcelain'], dir).stdout, '', 'tree and index untouched');
  assert.equal(savedJob(rewritten.job).status, 'completed');

  const ap = b('apply', appended.job);
  assert.match(ap.result, /merged with your current changes/, JSON.stringify(ap));
  assert.equal(fs.readFileSync(path.join(dir, 'math.mjs'), 'utf8'), 'l1\nl2\nl3\nl4\nl5\nL6\nl7\nl8\n// worker\n');
  assert.match(b('apply', appended.job).error, /already applied/);

  assert.deepEqual(b('cleanup', rewritten.job, '--force').cleaned, [rewritten.job]);
  assert.ok(!fs.existsSync(rewritten.worktree));
});

test('non-UTF-8 diffs survive snapshot and apply; dependency dirs are cloned on macOS, not shared', () => {
  const latin1 = (s) => Buffer.from(s, 'latin1');
  const dir = mkRepo('repo3', { '.gitignore': 'node_modules\n', 'latin1.txt': latin1('caf\xe9\n') });
  fs.mkdirSync(path.join(dir, 'node_modules/dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/dep/index.js'), 'x\n');
  fs.writeFileSync(path.join(dir, 'latin1.txt'), latin1('caf\xe9\nna\xefve\n')); // uncommitted
  const r = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', 'LATIN1_PLEASE']);
  assert.equal(r.status, 'completed', JSON.stringify(r));
  assert.deepEqual(r.changed_files, ['latin1.txt']);
  const want = latin1('caf\xe9\nna\xefve\nd\xe8s\n');
  assert.ok(fs.readFileSync(path.join(r.worktree, 'latin1.txt')).equals(want), 'snapshot kept the bytes');
  assert.ok(fs.existsSync(path.join(r.worktree, 'node_modules/dep/index.js')));
  assert.equal(fs.lstatSync(path.join(r.worktree, 'node_modules')).isSymbolicLink(), process.platform !== 'darwin');
  assert.match(bridgeIn(dir, ['apply', r.job]).result, /not staged/);
  assert.ok(fs.readFileSync(path.join(dir, 'latin1.txt')).equals(want), 'apply kept the bytes');
});

test('a failed worktree setup leaves no worktree or branch behind', async () => {
  const dir = mkRepo('repo5', { 'a.txt': 'a\n' });
  fs.symlinkSync('/nonexistent/target', path.join(dir, 'dangling')); // untracked symlinks are copied as symlinks
  const J = await import('../lib/jobs.mjs');
  const state = J.stateDir(dir);
  const ok = J.createWorktree(dir, state, 'jok');
  assert.equal(fs.readlinkSync(path.join(ok.worktree, 'dangling')), '/nonexistent/target');
  fs.mkdirSync(path.join(dir, 'locked'));
  fs.writeFileSync(path.join(dir, 'locked/secret'), 'x');
  fs.chmodSync(path.join(dir, 'locked/secret'), 0); // unreadable: copying untracked files fails after `worktree add`
  if (process.getuid?.() !== 0) {
    assert.throws(() => J.createWorktree(dir, state, 'jbad'));
    assert.ok(!fs.existsSync(path.join(state, 'worktrees', 'jbad')));
    assert.equal(sh('git', ['branch', '--list', 'agent-bridge/jbad'], dir).stdout, '');
    assert.doesNotMatch(sh('git', ['worktree', 'list'], dir).stdout, /jbad/);
  }
});

test('jobs never stay "running": verify timeout, internal error, killed bridge, stale job', async () => {
  const dir = mkRepo('repo4', { 'math.mjs': 'x\n' });
  const t0 = Date.now();
  const slow = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', '--verify', 'sleep 30', 'x'], { AGENT_BRIDGE_VERIFY_TIMEOUT_MS: '300' });
  assert.equal(slow.status, 'verify_failed', JSON.stringify(slow));
  assert.equal(slow.verify.timed_out, true);
  assert.ok(Date.now() - t0 < 15000, 'the check was killed, not waited for');
  assert.equal(savedJob(slow.job).status, 'verify_failed');

  const broken = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', 'BREAK_GIT']);
  assert.equal(broken.status, 'failed', JSON.stringify(broken));
  assert.match(broken.error, /git/);
  assert.equal(savedJob(broken.job).status, 'failed');

  const child = spawn(process.execPath, [CLI, 'run', '--model', 'cursor fable 5.2 high', '--edit', 'SLOW_PLEASE KILL_ME'], { cwd: dir, stdio: 'ignore' });
  const closed = new Promise((r) => child.on('close', r));
  const find = () => jobFiles().map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))).find((j) => j.task.includes('KILL_ME'));
  for (let i = 0; i < 100 && !(find()?.status === 'running' && fs.existsSync(path.join(find().worktree, 'partial.txt'))); i++) await new Promise((r) => setTimeout(r, 100));
  child.kill('SIGTERM');
  await closed;
  const killed = find();
  assert.equal(killed.status, 'died', 'saved as died, not left running');
  assert.equal(sh('git', ['show', 'HEAD:partial.txt'], killed.worktree).stdout, 'half done\n', 'partial work committed');

  // a "running" job whose pid is alive (here: reused by this test process) but which went silent long ago is dead
  const file = jobFiles().find((f) => f.endsWith(`${killed.id}.json`));
  fs.writeFileSync(file, JSON.stringify({ ...killed, status: 'running', pid: process.pid, updated: new Date().toISOString() }));
  assert.equal(bridgeIn(dir, ['status', killed.id]).status, 'running');
  fs.writeFileSync(file, JSON.stringify({ ...killed, status: 'running', pid: process.pid, updated: new Date(Date.now() - (killed.timeout + 16 * 60) * 1000).toISOString() }));
  assert.equal(bridgeIn(dir, ['status', killed.id]).status, 'died');
  assert.match(sh(process.execPath, [CLI, 'status'], dir).stdout, new RegExp(`${killed.id}\\s+died`));
});

// ---------- orchestration features ----------

test('text helpers: findings, consensus, structured report', async () => {
  const { parseFindings, matchFindings, extractReport } = await import('../lib/text.mjs');
  const a = parseFindings('intro\n1. **[HIGH] [lib/a.mjs:10](file:///x)** — bad\n   - detail\n\n- [LOW] b.mjs:3 — nit\n---\nSummary: done');
  assert.deepEqual(a.map((f) => [f.n, f.severity, f.file, f.line]), [[1, 'HIGH', 'lib/a.mjs', 10], [2, 'LOW', 'b.mjs', 3]]);
  assert.match(a[0].text, /detail/);
  const b = parseFindings('- [MED] `src/lib/a.mjs:12` — same bug\n- [LOW] c.mjs:1 — other');
  const c = matchFindings(a, b);
  assert.equal(c.agreed.length, 1);
  assert.deepEqual([c.onlyA.length, c.onlyB.length], [1, 1]);
  const r = extractReport('did it\n```json\n{"items":[{"id":"1","done":true}],"tests":"ok","concerns":[]}\n```');
  assert.equal(r.report.items[0].id, '1');
  assert.equal(r.text, 'did it');
  assert.equal(extractReport('no block').report, null);
});

test('locked acceptance tests are restored before verification, so cheating fails', () => {
  const dir = mkRepo('repo-lock', { 'math.mjs': 'export const add = (a, b) => a - b;\n' });
  fs.writeFileSync(path.join(dir, 'test.mjs'), "import { add } from './math.mjs';\nif (add(2, 3) !== 5) process.exit(1);\n"); // Claude's new test, uncommitted
  const r = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', '--lock', 'test.mjs', '--verify', 'node test.mjs', 'CHEAT_PLEASE']);
  assert.equal(r.status, 'verify_failed', JSON.stringify(r));
  assert.deepEqual(r.locked_restored, ['test.mjs']);
  assert.match(r.warning, /changed locked files/);
  assert.deepEqual(r.changed_files, [], 'the edit to the locked test is not part of the diff');
  assert.match(bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', '--lock', 'nope.mjs', 'x']).error, /--lock paths not found: nope.mjs/);
});

test('--from/--items hands a worker exactly the chosen findings; edit jobs return a structured report', () => {
  const dir = mkRepo('repo-from', { 'math.mjs': 'export const add = (a, b) => a - b;\n', 'test.mjs': "import { add } from './math.mjs';\nif (add(2, 3) !== 5) process.exit(1);\n" });
  fs.appendFileSync(path.join(dir, 'math.mjs'), '// wip\n');
  const rv = bridgeIn(dir, ['review', '--model', 'neon high']);
  assert.equal(rv.findings, 2, JSON.stringify(rv));
  const r = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', '--verify', 'node test.mjs', '--from', rv.job, '--items', '2', 'REPORT_PLEASE fix the listed item']);
  assert.equal(r.status, 'passed', JSON.stringify(r));
  assert.deepEqual(r.report.items.map((i) => i.id), ['1']);
  assert.doesNotMatch(r.summary, /```json/);
  const log = fs.readFileSync(r.log, 'utf8');
  assert.match(log, /ITEM 2:\n {2}\| - \[LOW\] math\.mjs:1 — no docs/);
  assert.doesNotMatch(log, /ITEM 1:/);
  assert.match(log, /final fenced block/, 'edit prompts ask for the structured report');
  assert.match(bridgeIn(dir, ['run', '--model', 'hydrogen low', '--from', rv.job, '--items', '9', 'x']).error, /no findings numbered 9/);
});

test('overlapping jobs are flagged; sync merges current code and the same worker resolves conflicts', () => {
  const dir = mkRepo('repo-sync', { 'math.mjs': 'export const add = (a, b) => a - b;\n' });
  const a = bridgeIn(dir, ['run', '--model', 'cursor fable 5.2 high', '--edit', 'fix add']); // writes a + b
  const b = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', 'make add multiply']); // writes a * b
  assert.deepEqual(b.overlaps, [{ job: a.job, files: ['math.mjs'] }], JSON.stringify(b));
  assert.match(bridgeIn(dir, ['apply', a.job]).result, /not staged/);
  const conflict = bridgeIn(dir, ['apply', b.job]);
  assert.match(conflict.next, /agent-bridge sync/);

  const s = bridgeIn(dir, ['sync', b.job]);
  assert.equal(s.status, 'completed', JSON.stringify(s));
  assert.deepEqual(s.conflicts, ['math.mjs']);
  assert.match(s.resolution_cmd, /-- 'math\.mjs'$/);
  assert.equal(s.warning, undefined, 'no conflict markers left');
  const log = fs.readFileSync(s.log, 'utf8');
  assert.match(log, /resume /, 'conflicts went back to the same worker session');
  assert.deepEqual(s.changed_files, ['math.mjs']);
  assert.match(bridgeIn(dir, ['apply', b.job]).result, /not staged/, 'applies cleanly on top of the accepted work');
  assert.equal(fs.readFileSync(path.join(dir, 'math.mjs'), 'utf8'), 'export const add = (a, b) => a + b;\nexport const extra = 1;\n');
  assert.equal(bridgeIn(dir, ['sync', b.job]).error !== undefined, true, 'applied jobs are not synced');

  const c = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', 'APPEND_PLEASE']);
  assert.equal(bridgeIn(dir, ['sync', c.job]).sync, 'already up to date');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'new\n');
  const c2 = bridgeIn(dir, ['sync', c.job]);
  assert.deepEqual([c2.status, c2.conflicts], ['completed', []], JSON.stringify(c2));
});

test('two reviewers cross-check: agreed vs single-reviewer findings', () => {
  const dir = mkRepo('repo-consensus', { 'math.mjs': 'export const add = (a, b) => a - b;\n' });
  fs.writeFileSync(path.join(dir, 'math.mjs'), 'export const add = (a, b) => a * b;\n');
  const r = bridgeIn(dir, ['review', '--model', 'neon high', '--model', 'cursor grok 4.7 medium']);
  assert.equal(r.reviews.length, 2, JSON.stringify(r));
  assert.equal(r.agreed.length, 1);
  assert.equal(r['only_gemini-4-neon-high'].length, 1);
  assert.equal(r['only_grok-4.7-medium'].length, 1);
  assert.match(r['only_grok-4.7-medium'][0], /other\.mjs:10/);
  assert.ok(r.reviews.every((x) => fs.existsSync(x.output)));
});

test('config brief_model writes the brief automatically once; report measures Claude tokens', () => {
  const home = path.join(tmp, 'home-auto');
  const env = { AGENT_BRIDGE_HOME: home };
  const dir = mkRepo('repo-auto', { 'a.txt': 'a\n' });
  assert.equal(bridgeIn(dir, ['config', 'brief_model', 'hydrogen low'], env).brief_model, 'hydrogen low');
  const r1 = bridgeIn(dir, ['run', '--model', 'hydrogen low', 'question'], env);
  assert.equal(r1.auto_brief?.status, 'completed', JSON.stringify(r1));
  assert.equal(r1.brief, 'fresh');
  assert.equal(bridgeIn(dir, ['run', '--model', 'hydrogen low', 'q2'], env).auto_brief, undefined);
  assert.equal(bridgeIn(dir, ['config', 'brief_model', ''], env).brief_model, null);

  const transcript = path.join(tmp, 'transcript.jsonl');
  const now = new Date().toISOString();
  fs.writeFileSync(transcript, [
    { timestamp: now, message: { id: 'm1', usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 1000, output_tokens: 20 } } },
    { timestamp: now, message: { id: 'm1', usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 1000, output_tokens: 30 } } },
    { timestamp: now, message: { id: 'm2', usage: { input_tokens: 10, output_tokens: 5 } } },
  ].map((x) => JSON.stringify(x)).join('\n'));
  const sl = spawnSync(process.execPath, [CLI, 'statusline'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env }, input: JSON.stringify({ session_id: 'sess1', transcript_path: transcript }) });
  assert.equal(sl.status, 0, sl.stderr);
  const rep = sh(process.execPath, [CLI, 'report'], dir, env).stdout;
  assert.match(rep, /CLAUDE \(measured from 1 Claude Code session transcript/, rep);
  assert.match(rep, /input 110 · cache writes 50 · cache reads 1\.0k · output 35/, 'streamed duplicates counted once');
});

test('item 1: readonly/review worktrees, subdir cwd, promote, and cleanup --all', () => {
  const isoHome = path.join(tmp, 'home-item1');
  const env = { AGENT_BRIDGE_HOME: isoHome };
  const dir = mkRepo('repo-item1', {
    'math.mjs': 'export const add = (a, b) => a - b;\n',
    'test.mjs': "import { add } from './math.mjs';\nif (add(2, 3) !== 5) process.exit(1);\n",
  });
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub/note.txt'), 'hi\n');

  // Read-only in git repo subdir gets its own worktree with cwd at relative subdir
  const ro = bridgeIn(path.join(dir, 'sub'), ['run', '--model', 'hydrogen low', 'inspect math'], env);
  assert.equal(ro.status, 'completed', JSON.stringify(ro));
  const roJob = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(ro.log)), 'jobs', `${ro.job}.json`), 'utf8'));
  assert.ok(roJob.worktree && fs.existsSync(roJob.worktree), 'readonly job in git repo has worktree');
  assert.equal(roJob.cwd, path.join(roJob.worktree, 'sub'), 'cwd is relative subdir inside worktree');

  // Non-git folder stays in place with no worktree
  const plain = path.join(tmp, 'plain-dir');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, 'a.txt'), 'hi\n');
  const roPlain = bridgeIn(plain, ['run', '--model', 'hydrogen low', 'inspect plain'], env);
  const roPlainJob = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(roPlain.log)), 'jobs', `${roPlain.job}.json`), 'utf8'));
  assert.equal(roPlainJob.worktree, undefined, 'non-git folder has no worktree');

  // Promote read-only job into edit job keeping session, worktree, base, with --verify and --lock
  const ro2 = bridgeIn(dir, ['run', '--model', 'hydrogen low', 'read math'], env);
  const ro2Before = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(ro2.log)), 'jobs', `${ro2.job}.json`), 'utf8'));
  const pr = bridgeIn(dir, ['promote', ro2.job, '--verify', 'node test.mjs', '--lock', 'test.mjs', 'REPORT_PLEASE fix add'], env);
  assert.equal(pr.status, 'passed', JSON.stringify(pr));
  assert.equal(pr.action, 'promote');
  assert.equal(pr.mode, 'edit');
  const ro2After = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(ro2.log)), 'jobs', `${ro2.job}.json`), 'utf8'));
  assert.equal(ro2After.worktree, ro2Before.worktree);
  assert.equal(ro2After.base, ro2Before.base);
  assert.equal(ro2After.session_id, ro2Before.session_id);
  const prLog = fs.readFileSync(pr.log, 'utf8');
  assert.match(prLog, /You may now edit files in this same workspace \(the one you just read\)\./);
  assert.match(prLog, new RegExp(`resume ${ro2Before.session_id}`));

  // Promote working-tree review is allowed; promote review of another job is rejected
  fs.appendFileSync(path.join(dir, 'math.mjs'), '// wip\n');
  const wtRv = bridgeIn(dir, ['review', '--model', 'hydrogen low'], env);
  const wtPr = bridgeIn(dir, ['promote', wtRv.job, '--verify', 'node test.mjs', 'REPORT_PLEASE fix it'], env);
  assert.equal(wtPr.status, 'passed', JSON.stringify(wtPr));

  const jobRv = bridgeIn(dir, ['review', ro2.job, '--model', 'neon high'], env);
  const badPr = bridgeIn(dir, ['promote', jobRv.job, 'fix it'], env);
  assert.match(badPr.error, /use run --edit --from .* --items <n,\.\.\.> on the author's task instead/);

  // cleanup: readonly/review jobs clean without --force; cleanup --all removes finished readonly/review worktrees
  assert.deepEqual(bridgeIn(dir, ['cleanup', ro.job], env).cleaned, [ro.job]);
  assert.ok(!fs.existsSync(roJob.worktree));
  const roExtra = bridgeIn(dir, ['run', '--model', 'hydrogen low', 'another question'], env);
  const allCleaned = bridgeIn(dir, ['cleanup', '--all'], env).cleaned;
  assert.ok(allCleaned.includes(jobRv.job) && allCleaned.includes(roExtra.job), JSON.stringify(allCleaned));
  assert.ok(!allCleaned.includes(ro2.job), 'unapplied edit job not removed by cleanup --all');
  bridgeIn(dir, ['cleanup', ro2.job, '--force'], env);
  bridgeIn(dir, ['cleanup', wtRv.job, '--force'], env);
});

test('item 2: --files (repeatable and comma-separated) in run, bakeoff, promote, and review', () => {
  const isoHome = path.join(tmp, 'home-files');
  const env = { AGENT_BRIDGE_HOME: isoHome };
  const dir = mkRepo('repo-files', { 'math.mjs': 'export const add = (a, b) => a - b;\n', 'other.mjs': 'export const x = 1;\n' });
  const want = /START WITH THESE FILES \(read them first; only explore beyond them if the task needs it\): math\.mjs, other\.mjs/;

  const r = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--files', 'math.mjs,other.mjs', 'check files'], env);
  assert.match(fs.readFileSync(r.log, 'utf8'), want);

  const p = bridgeIn(dir, ['promote', r.job, '--files', 'math.mjs', '--files', 'other.mjs', 'fix it'], env);
  assert.match(fs.readFileSync(p.log, 'utf8'), want);

  const rv = bridgeIn(dir, ['review', r.job, '--model', 'neon high', '--files', 'math.mjs, other.mjs'], env);
  assert.match(fs.readFileSync(rv.log, 'utf8'), want);

  const bk = bridgeIn(dir, ['bakeoff', '--model', 'hydrogen low', '--model', 'cursor fable 5.2 high', '--files', 'math.mjs', '--files', 'other.mjs', 'fix add'], env);
  for (const res of bk.results) assert.match(fs.readFileSync(res.log, 'utf8'), want);
});

test('item 3: report SCORECARD tok/pass and REVIEWERS tok/confirmed', () => {
  const isoHome = path.join(tmp, 'home-report-metrics');
  const env = { AGENT_BRIDGE_HOME: isoHome };
  const dir = mkRepo('repo-metrics', {
    'math.mjs': 'export const add = (a, b) => a - b;\n',
    'test.mjs': "import { add } from './math.mjs';\nif (add(2, 3) !== 5) process.exit(1);\n",
  });
  // hydrogen fails round 1 (1050 tok), passes round 2 (1050 tok) -> 2100 tok / 1 pass = 2.1k
  const r1 = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', '--verify', 'node test.mjs', 'fix add'], env);
  assert.equal(r1.status, 'verify_failed');
  const r2 = bridgeIn(dir, ['fix', r1.job, 'use +'], env);
  assert.equal(r2.status, 'passed');

  // neon review (1050 tok), marked 0 then 2 confirmed -> 1050 / 2 = 525
  const rv = bridgeIn(dir, ['review', r1.job, '--model', 'neon high'], env);
  bridgeIn(dir, ['mark', rv.job, '--confirmed', '0'], env);
  bridgeIn(dir, ['mark', rv.job, '--confirmed', '2'], env);

  // grok review (2080 tok), marked 0 -> tok/confirmed '-'
  const rv2 = bridgeIn(dir, ['review', r1.job, '--model', 'cursor grok 4.7 medium'], env);
  bridgeIn(dir, ['mark', rv2.job, '--confirmed', '0'], env);

  const rep = sh(process.execPath, [CLI, 'report'], dir, env).stdout;
  assert.match(rep, /tok\/pass/, rep);
  assert.match(rep, /gemini-4-hydrogen-low\s+1\s+0%\s+100%\s+2\.0\s+2\.1k\s+2\.1k/, rep);
  assert.match(rep, /gemini-4-neon-high\s+1 reviews, 2 findings, precision 100%, tok\/confirmed 525/, rep);
  assert.match(rep, /grok-4\.7-medium\s+1 reviews, 2 findings, precision 0%, tok\/confirmed -/, rep);
});

test('item 4: lean output instructions in FINISH, REPORT_INSTRUCTIONS, and review prompt', () => {
  const isoHome = path.join(tmp, 'home-lean');
  const env = { AGENT_BRIDGE_HOME: isoHome };
  const dir = mkRepo('repo-lean', { 'math.mjs': 'export const add = (a, b) => a - b;\n' });
  const plainRef = /Write file references as plain path:line text, never as markdown links or file:\/\/ URLs\./;

  const ro = bridgeIn(dir, ['run', '--model', 'hydrogen low', 'explain add'], env);
  assert.match(fs.readFileSync(ro.log, 'utf8'), plainRef);

  const ed = bridgeIn(dir, ['run', '--model', 'hydrogen low', '--edit', 'fix add'], env);
  assert.match(fs.readFileSync(ed.log, 'utf8'), plainRef);

  const rv = bridgeIn(dir, ['review', ed.job, '--model', 'neon high'], env);
  const rvLog = fs.readFileSync(rv.log, 'utf8');
  assert.match(rvLog, plainRef);
  assert.match(rvLog, /At most 12 findings, most important first, one or two lines each\./);
});

test('item 5 & 6: Cursor quota guard, pacing, ahead-of-pace warning, and statusline bolt', async () => {
  assert.equal(minusOneMonth('2026-03-31T00:00:00.000Z'), '2026-02-28T00:00:00.000Z');
  assert.equal(minusOneMonth('2026-12-15T12:00:00.000Z'), '2026-11-15T12:00:00.000Z');

  const start = '2026-11-01T00:00:00.000Z';
  const end = '2026-12-01T00:00:00.000Z';
  const mid = Date.parse('2026-11-16T00:00:00.000Z'); // 50% elapsed
  const onPace = cursorPace({ cycle_start: start, cycle_end: end, auto_used_pct: 40, api_used_pct: 55.26 }, mid);
  assert.deepEqual(onPace, { used_pct: 55.3, elapsed_pct: 50 });
  assert.equal(isAheadOfPace(onPace), false);

  const aheadPace = cursorPace({ cycle_start: start, cycle_end: end, auto_used_pct: 20, api_used_pct: 70 }, mid);
  assert.deepEqual(aheadPace, { used_pct: 70, elapsed_pct: 50 });
  assert.equal(isAheadOfPace(aheadPace), true);

  // Blocked at >= 100% without allowOver; includes on-demand spend if > 0
  const blocked = await quotaCheck('cursor', 'claude-fable-5-2-high', {
    cursor: { api_used_pct: 100, auto_used_pct: 10, on_demand_cents: { used: 350, limit: 2000 }, pace: { used_pct: 100, elapsed_pct: 50 } },
  });
  assert.equal(blocked.blocked, true);
  assert.match(blocked.warning, /Cursor plan pool is used up; continuing would bill on-demand\. Rerun with --force only if the user explicitly agreed\./);
  assert.match(blocked.warning, /\$3\.50 of \$20\.00/);

  // Allowed when allowOver is true
  const forced = await quotaCheck('cursor', 'claude-fable-5-2-high', {
    allowOver: true,
    cursor: { api_used_pct: 100, auto_used_pct: 10, on_demand_cents: { used: 0, limit: 2000 }, pace: { used_pct: 100, elapsed_pct: 50 } },
  });
  assert.equal(forced.blocked, undefined);
  assert.match(forced.warning, /ahead of pace ⚠/);

  // Ahead-of-pace warning even when below 80% used
  const paceWarn = await quotaCheck('cursor', 'claude-fable-5-2-high', {
    cursor: { api_used_pct: 45, auto_used_pct: 10, pace: { used_pct: 45, elapsed_pct: 20 } },
  });
  assert.equal(paceWarn.blocked, undefined);
  assert.match(paceWarn.warning, /Pace: 45% used, 20% of the cycle elapsed → ahead of pace ⚠/);

  // statusline appends ' ⚡' after cursor percentage when ahead of pace
  const isoHome = path.join(tmp, 'home-pace-sl');
  fs.mkdirSync(isoHome, { recursive: true });
  const cacheFile = path.join(isoHome, 'quota-cache.json');
  fs.writeFileSync(cacheFile, JSON.stringify({
    at: Date.now(),
    agy: { pools: {} },
    cursor: { total_used_pct: 50, auto_used_pct: 20, api_used_pct: 60, pace: { used_pct: 60, elapsed_pct: 30 } },
  }));
  const slAhead = sh(process.execPath, [CLI, 'statusline'], repo, { AGENT_BRIDGE_HOME: isoHome }).stdout.replace(/\x1b\[[\d;]*m/g, '');
  assert.match(slAhead, /cursor \S+ 40%[\s\S]*⚡ahead/);

  fs.writeFileSync(cacheFile, JSON.stringify({
    at: Date.now(),
    agy: { pools: {} },
    cursor: { total_used_pct: 50, auto_used_pct: 20, api_used_pct: 40, pace: { used_pct: 40, elapsed_pct: 35 } },
  }));
  const slOk = sh(process.execPath, [CLI, 'statusline'], repo, { AGENT_BRIDGE_HOME: isoHome }).stdout.replace(/\x1b\[[\d;]*m/g, '');
  assert.match(slOk, /cursor \S+ 60%/);
  assert.doesNotMatch(slOk, /⚡/);
});

test('item 7: help text and SKILL.md document promote and --files', () => {
  const help = sh(process.execPath, [CLI, '--help']).stdout;
  assert.match(help, /promote <job>/);
  assert.match(help, /--files <paths>/);
  const skill = fs.readFileSync(path.join(here, '../skills/agent-bridge/SKILL.md'), 'utf8');
  assert.match(skill, /agent-bridge promote <job>/);
  assert.match(skill, /--files <paths>/);
});
