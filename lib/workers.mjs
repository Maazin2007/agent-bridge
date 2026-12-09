// Worker CLIs (agy, cursor-agent): model lists, plain-English model matching, spawning, output parsing.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, run, readJson, writeJson } from './jobs.mjs';

export const BIN = { agy: process.env.AGY_BIN || 'agy', cursor: process.env.CURSOR_BIN || 'cursor-agent' };
const MODELS_FILE = path.join(HOME, 'models.json');
const MODELS_TTL_MS = 24 * 3600 * 1000;

// ---------- model lists ----------

export function parseAgyModels(text) {
  return text.split('\n').map((l) => l.split('\t')).filter((p) => p.length >= 2 && p[0].trim())
    .map(([id, label]) => ({ id: id.trim(), label: label.trim() }));
}
export function parseCursorModels(text) {
  return text.split('\n').map((l) => l.replace(/[​-‍﻿]/g, '').match(/^(\S+) - (.+)$/))
    .filter(Boolean).map((m) => ({ id: m[1], label: m[2].trim() }));
}

export function loadModels(refresh = false) {
  const cached = readJson(MODELS_FILE);
  if (!refresh && cached && Date.now() - cached.fetched < MODELS_TTL_MS) return cached;
  const fetchOne = (provider, args, parse) => {
    try { const r = run(BIN[provider], args, { timeout: 60000 }); return parse(r.out); } catch { return []; }
  };
  const models = {
    fetched: Date.now(),
    agy: fetchOne('agy', ['models'], parseAgyModels),
    cursor: fetchOne('cursor', ['models'], parseCursorModels),
  };
  // Keep the old list for a provider whose fetch failed rather than forgetting its models.
  for (const p of ['agy', 'cursor']) if (!models[p].length && cached?.[p]?.length) models[p] = cached[p];
  writeJson(MODELS_FILE, models);
  return models;
}

// ---------- plain English -> exact model ----------

const PROVIDER_WORDS = { cursor: 'cursor', 'cursor-agent': 'cursor', agy: 'agy', antigravity: 'agy', 'anti-gravity': 'agy', google: 'agy' };
const FILLER = new Set(['use', 'using', 'with', 'the', 'model', 'on', 'via', 'in', 'through', 'level', 'effort',
  'reasoning', 'please', 'run', 'a', 'and', 'at', 'of', 'for', 'to', 'it', 'give', 'send', 'this']);
const norm = (s) => s.toLowerCase().replace(/\./g, '-');

export function family(id) {
  const first = id.replace(/^cursor-/, '').split('-')[0];
  return { claude: 'anthropic', gemini: 'google', gpt: 'openai', grok: 'xai', composer: 'cursor', auto: 'cursor', muse: 'meta' }[first] || first;
}

// Returns { provider, id, label } or { error, candidates }.
export function resolveModel(query, models, providerHint = null) {
  let q = query.toLowerCase().trim()
    .replace(/\bextra[\s-]?high\b|\bx-high\b/g, 'xhigh')
    .replace(/\bmaximum\b/g, 'max').replace(/\bmed\b/g, 'medium');
  let provider = providerHint;
  const chunks = [];
  for (const word of q.split(/[\s,]+/).map((w) => w.replace(/^[^\w.]+|[^\w.]+$/g, '')).filter(Boolean)) {
    if (PROVIDER_WORDS[word]) { provider ||= PROVIDER_WORDS[word]; continue; }
    if (FILLER.has(word)) continue;
    chunks.push(norm(word));
  }
  const all = ['agy', 'cursor'].filter((p) => !provider || p === provider)
    .flatMap((p) => (models[p] || []).map((m) => ({ provider: p, ...m })));
  if (!chunks.length) return { error: 'no model named', candidates: [] };

  const exact = all.filter((m) => norm(m.id) === chunks.join('-'));
  const matches = exact.length ? exact
    : all.filter((m) => chunks.every((c) => `-${norm(m.id)}-`.includes(`-${c}-`)));
  if (!matches.length) {
    // Suggest models matching all but one word, e.g. "carbon max" -> the carbon models.
    const near = all.filter((m) => chunks.filter((c) => `-${norm(m.id)}-`.includes(`-${c}-`)).length >= Math.max(1, chunks.length - 1));
    return { error: `no model matches "${query}"`, candidates: near.slice(0, 15) };
  }
  // Fewest extra segments wins: "fable 5.2 high" picks claude-fable-5-2-high over ...-high-fast.
  const segs = (m) => norm(m.id).split('-').length;
  const best = Math.min(...matches.map(segs));
  let top = matches.filter((m) => segs(m) === best);
  // Same Gemini model on both providers -> agy (that's the Gemini subscription).
  if (top.length > 1 && new Set(top.map((m) => m.id)).size === 1 && family(top[0].id) === 'google') {
    top = top.filter((m) => m.provider === 'agy');
  }
  if (top.length === 1) return top[0];
  return { error: `"${query}" is ambiguous`, candidates: matches.slice(0, 15) };
}

// ---------- output parsing ----------

// agy --output-format json emits raw newlines inside strings (invalid JSON); escape control chars in strings.
export function fixJson(s) {
  let out = '', inStr = false, esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      else if (ch < ' ') { out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : ''; continue; }
    } else if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}

export function parseAgy(stdout) {
  let j = null;
  // stream-json: the last {"event":"result"} line carries the same object --output-format json prints
  const resultLine = stdout.split('\n').filter((l) => l.startsWith('{"event":"result"')).at(-1);
  if (resultLine) { try { j = JSON.parse(fixJson(resultLine)).result; } catch { /* fall through */ } }
  const start = stdout.indexOf('{'), end = stdout.lastIndexOf('}');
  if (!j && start >= 0 && end > start) { try { j = JSON.parse(fixJson(stdout.slice(start, end + 1))); } catch { /* fall through */ } }
  if (!j) return { ok: false, text: stdout.trim(), session_id: null, usage: null, error: 'could not parse agy output' };
  const u = j.usage || {};
  const text = String(j.response ?? '').trim();
  // agy reports SUCCESS with an empty response when it gave up (e.g. a denied tool); that is not success.
  const denied = (j.denied_actions || []).map((d) => d.display_name || d.action).join(', ');
  const ok = j.status === 'SUCCESS' && !!text;
  const err = j.error?.message || j.error || (ok ? null : j.status === 'SUCCESS'
    ? `agy returned no answer${denied ? ` (it was denied: ${denied})` : ''}` : j.status || 'agy reported failure');
  return {
    ok, text: text || String(err), session_id: j.conversation_id || null,
    usage: { in: u.input_tokens || 0, out: u.output_tokens || 0, cached: u.cache_read_tokens || 0, thinking: u.thinking_tokens || 0 },
    error: ok ? null : String(err),
  };
}

export function parseCursor(stdout) {
  let session_id = null, result = null, error = null;
  const texts = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    session_id = e.session_id || session_id;
    if (e.type === 'assistant') {
      const t = (e.message?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      if (t.trim()) texts.push(t);
    } else if (e.type === 'result') result = e;
    else if (e.type === 'error' || e.is_error) error = e.message?.toString?.() || e.error || JSON.stringify(e).slice(0, 500);
  }
  const u = result?.usage || {};
  const finalText = (result?.result ?? texts.at(-1) ?? '').toString().trim();
  const ok = !!result && !result.is_error && !error && !!finalText;
  return {
    ok, session_id,
    text: finalText || (ok ? '' : stdout.trim().slice(-2000)),
    usage: result ? { in: u.inputTokens || 0, out: u.outputTokens || 0, cached: u.cacheReadTokens || 0, thinking: u.reasoningTokens || 0 } : null,
    error: ok ? null : (error || (result?.is_error ? String(result.result || 'cursor reported an error') : result ? 'cursor-agent returned no answer' : 'no result from cursor-agent')),
  };
}

const QUOTA_RE = /quota|rate.?limit|resource.?exhausted|\b429\b|usage limit|limit (reached|exceeded)|out of credits|exhausted/i;
const AUTH_RE = /not (logged in|authenticated)|login required|unauthenticated|please log ?in/i;

export function classify(parsed, stderr, code, timedOut) {
  if (timedOut) return 'timeout';
  const problem = `${parsed.error || ''}\n${stderr}\n${parsed.ok ? '' : parsed.text}`;
  // Never read a successful reply's text for this: "added a rate limiter that returns 429" is an answer, not an error.
  if (QUOTA_RE.test(problem) && !parsed.ok) return 'quota_exceeded';
  if (AUTH_RE.test(problem) && !parsed.ok) return 'auth_failed';
  return parsed.ok && code === 0 ? 'completed' : 'failed';
}

// ---------- spawning ----------

export function workerArgs({ provider, model, prompt, cwd, readonly, session, timeoutSec }) {
  if (provider === 'agy') {
    return ['--model', model, '--output-format', 'stream-json', '--print-timeout', `${Math.max(30, timeoutSec - 15)}s`,
      // Headless agy auto-denies shell commands it can't ask about, so read-only still needs them allowed;
      // plan mode + sandbox keep it from editing, and the bridge checks git status afterwards.
      ...(readonly ? ['--mode', 'plan', '--dangerously-skip-permissions', '--sandbox'] : ['--dangerously-skip-permissions']),
      ...(session ? ['--conversation', session] : []),
      `-p=${prompt}`]; // agy's -p swallows the next flag unless the prompt is attached with '='
  }
  return ['-p', '--trust', '--output-format', 'stream-json', '--model', model, '--workspace', cwd,
    ...(readonly ? ['--mode', 'ask'] : ['--force']),
    ...(session ? ['--resume', session] : []),
    prompt];
}

export const live = new Set();
// Run on SIGINT/SIGTERM/SIGHUP after the workers are killed, so the bridge can record its jobs before exiting.
export const exitHooks = [];
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    for (const c of live) killTree(c, 'SIGKILL');
    for (const hook of exitHooks) { try { hook(); } catch { /* exiting anyway */ } }
    process.exit(130);
  });
}
// `agent-bridge cancel` sends SIGUSR2: stop the worker, but let the bridge record the partial result.
let cancelRequested = false;
if (process.platform !== 'win32') {
  process.on('SIGUSR2', () => {
    cancelRequested = true;
    for (const c of live) killTree(c, 'SIGTERM');
    setTimeout(() => { for (const c of live) killTree(c, 'SIGKILL'); }, 5000).unref();
  });
}

export function killTree(child, signal) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') { run('taskkill', ['/PID', String(child.pid), '/T', '/F']); return; }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
}

// Default time limit from the model's effort level; --timeout overrides.
const EFFORT_TIMEOUT = { none: 300, minimal: 300, low: 300, medium: 600, high: 1200, xhigh: 1500, max: 1800 };
export function effortOf(id) {
  return id.match(/-(none|minimal|low|medium|high|xhigh|max)(?=-|$)/)?.[1] || 'medium';
}
export const defaultTimeout = (id) => EFFORT_TIMEOUT[effortOf(id)];

// Runs one worker turn. Raw output goes to logFile; the parsed, compact result is returned.
// Cursor streams reasoning one word per JSON line; those are merged into one line per thought (~20x smaller logs).
// ponytail: Windows .cmd shims need shell:true since Node 20.12; not handled, macOS/Linux only for now.
export function runWorker(opts) {
  const { provider, cwd, logFile, timeoutSec } = opts;
  const args = workerArgs(opts);
  const started = Date.now();
  const log = fs.createWriteStream(logFile, { flags: 'a' });
  log.write(`\n===== ${new Date().toISOString()} ${provider} ${opts.model} ${opts.session ? `resume ${opts.session}` : 'new session'}\n`);
  log.write(`----- prompt\n${opts.prompt.replace(/^/gm, '  | ')}\n----- end of prompt\n`);
  return new Promise((resolve) => {
    const child = spawn(BIN[provider], args, { cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child);
    let stdout = '', stderr = '', pending = '', thinking = '', timedOut = false;
    const flushThinking = () => {
      if (thinking) log.write(JSON.stringify(provider === 'agy' ? { event: 'text', text: thinking } : { type: 'thinking', text: thinking }) + '\n');
      thinking = '';
    };
    const keep = (line) => { flushThinking(); stdout += line; log.write(line); };
    child.stdout.on('data', (d) => {
      pending += d;
      for (let i; (i = pending.indexOf('\n')) >= 0;) {
        const line = pending.slice(0, i + 1);
        pending = pending.slice(i + 1);
        if (provider === 'agy' && line.includes('"state":"ACTIVE"') && line.includes('"text_delta"')) {
          try { thinking += JSON.parse(line).step_update.text_delta || ''; continue; } catch { /* keep as-is */ }
        }
        if (provider === 'cursor' && line.startsWith('{"type":"thinking"')) {
          try {
            const e = JSON.parse(line);
            thinking += e.text || '';
            if (e.subtype === 'completed') flushThinking();
            continue;
          } catch { /* keep as-is */ }
        }
        keep(line);
      }
    });
    child.stderr.on('data', (d) => { stderr += d; log.write(d); });
    const flusher = setInterval(flushThinking, 3000); // so `status` can see an in-progress thought
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      setTimeout(() => killTree(child, 'SIGKILL'), 5000).unref();
    }, timeoutSec * 1000);
    let done = false;
    const finish = (code, spawnError) => {
      if (done) return; // 'error' and 'close' can both fire
      done = true;
      clearTimeout(timer);
      clearInterval(flusher);
      live.delete(child);
      if (pending) keep(pending);
      flushThinking();
      log.end(`\n===== exit ${code}${timedOut ? ' (timed out)' : ''}${cancelRequested ? ' (cancelled)' : ''}\n`);
      const parsed = spawnError
        ? { ok: false, text: '', session_id: null, usage: null, error: `could not start ${BIN[provider]}: ${spawnError.message}` }
        : (provider === 'agy' ? parseAgy : parseCursor)(stdout);
      const status = cancelRequested ? 'cancelled' : classify(parsed, stderr, code, timedOut);
      resolve({ ...parsed, status, elapsed_sec: Math.round((Date.now() - started) / 1000) });
    };
    child.on('error', (e) => finish(-1, e));
    child.on('close', (code) => finish(code));
  });
}

// Lines of the latest worker run in a job's log. Runs start with "===== <ISO date> <provider> ..."; other
// "=====" markers (exit, verify) belong to the same run, so they must not reset progress.
const RUN_START = /\n===== \d{4}-\d\d-\d\dT[^\n]*\n/g;
function latestRun(job) {
  let text = '';
  try { text = fs.readFileSync(job.log, 'utf8'); } catch { return { lines: [], exited: false }; }
  let at = 0;
  for (const m of text.matchAll(RUN_START)) at = m.index;
  const run = text.slice(at);
  return { lines: run.split('\n').filter((l) => l.startsWith('{')), exited: /\n===== exit /.test(run) };
}

// Structured live progress: tool calls, last tool target, and what the worker is doing now.
export function progressInfo(job) {
  const { lines, exited } = latestRun(job);
  let tools = 0, last = null, activity = null;
  const where = (t) => String(t || '').replace(job.worktree || job.root, '.').replace(/^\.\//, '').slice(0, 40);
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (job.provider === 'cursor') {
      if (e.type === 'tool_call' && e.subtype === 'started') {
        tools++;
        const [kind, v] = Object.entries(e.tool_call || {}).find(([k]) => k.endsWith('ToolCall')) || [];
        const a = v?.args || {};
        last = `${(kind || 'tool').replace(/ToolCall$/, '')} ${where(a.path || a.globPattern || a.pattern || a.command)}`.trim();
        activity = 'tool';
      } else if (e.type === 'thinking') activity = 'thinking';
      else if (e.type === 'assistant') activity = 'writing';
    } else {
      const u = e.step_update;
      if (e.event === 'text') activity = 'writing';
      else if (u?.step_type === 'agent_response') activity = 'thinking';
      if (u?.step_type === 'tool' && u.state === 'ACTIVE') {
        tools++;
        last = `${u.tool_name || 'tool'} ${where(Object.values(u.tool_info?.parameters || {})[0])}`.trim();
        activity = 'tool';
      }
    }
  }
  // The worker is done but the job still runs: the bridge is running the tests / committing.
  if (exited) activity = 'testing';
  const sec = job.started_at ? Math.max(0, Math.floor((Date.now() - Date.parse(job.started_at)) / 1000)) : 0;
  return { tools, last, activity, sec };
}

export function progress(job) {
  const p = progressInfo(job);
  return [`${Math.round(p.sec / 60)}m`, `${p.tools} tool call${p.tools === 1 ? '' : 's'}`, p.last && `last: ${p.last}`,
    ['thinking', 'writing', 'testing'].includes(p.activity) && p.activity].filter(Boolean).join(' · ');
}
