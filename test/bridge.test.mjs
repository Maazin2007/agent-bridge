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
const { parseAgyUsage, unsealCursorToken } = await import('../lib/quota.mjs');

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
  assert.match(progress({ provider: 'agy', log, root: '/r', started_at: new Date().toISOString() }), /0m · 1 tool call · last: read_file \.\/math\.mjs/);
});

test('agy quota error that exits 0 is classified as quota_exceeded', () => {
  const r = parseAgy('{"conversation_id":"c","status":"ERROR","response":"RESOURCE_EXHAUSTED: quota exceeded"}');
  assert.equal(classify(r, '', 0, false), 'quota_exceeded');
  const ok = parseAgy('{"conversation_id":"c","status":"SUCCESS","response":"Added a rate limiter that returns 429 when the limit is exceeded."}');
  assert.equal(classify({ ...ok, text: ok.text + ' '.repeat(400) }, '', 0, false), 'completed', 'long normal answers mentioning limits are not quota errors');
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
const sh = (cmd, args, cwd = repo) => spawnSync(cmd, args, { cwd, encoding: 'utf8' });
const bridge = (...args) => {
  const r = sh(process.execPath, [CLI, ...args]);
  try { return JSON.parse(r.stdout); } catch { return { raw: r.stdout, stderr: r.stderr, code: r.status }; }
};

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
  const line = await until(() => { const l = sh(process.execPath, [CLI, 'status']).stdout; return /running[\s\S]*1 tool call · last: read \.\/math\.mjs · thinking/.test(l) && l; });
  const id = line.match(/(j\d{4}-[0-9a-f]{4})\s+running/)[1];
  assert.match(sh(process.execPath, [CLI, 'statusline']).stdout.replace(/\x1b\[\d+m/g, ''), /◆ fable-5-2-high 0:\d\d 🔧1 💭/);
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
