// Quota readers. Neither starts a model: agy's /usage is answered locally, Cursor's comes from its dashboard API.
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { run } from './jobs.mjs';
import { BIN, family } from './workers.mjs';

const WARN_REMAINING = 20; // percent

// ---------- Antigravity ----------

export function parseAgyUsage(text) {
  const pools = {};
  for (const line of text.split('\n')) {
    const [pool, window, pct, reset] = line.split('\t').map((s) => s?.trim());
    const m = pct?.match(/^(\d+(?:\.\d+)?)%$/);
    if (!pool || !window || !m) continue;
    const key = /week/i.test(window) ? 'weekly' : /five|5/i.test(window) ? 'five_hour' : window;
    (pools[pool] ||= {})[key] = { remaining_pct: Number(m[1]), resets: reset || null };
  }
  return pools;
}

export function agyQuota() {
  try {
    const r = run(BIN.agy, ['-p=/usage'], { timeout: 60000 });
    const pools = parseAgyUsage(r.out);
    return Object.keys(pools).length ? { pools } : { error: (r.out + r.err).trim().slice(0, 300) || 'no output' };
  } catch (e) { return { error: e.message }; }
}
export function findAgyPool(pools, id) {
  const re = family(id) === 'google' ? /gemini/i : /claude|gpt/i;
  const name = Object.keys(pools || {}).find((k) => re.test(k));
  return name ? [name, pools[name]] : null;
}

// ---------- Cursor ----------
// The app stores its token in state.vscdb sealed with Chromium "safe storage" (v10):
// AES-128-CBC, key = PBKDF2-SHA1(Keychain "Cursor Safe Storage" password, "saltysalt", 1003, 16), IV = 16 spaces.
// The token never leaves this process except as the cookie sent to cursor.com.
// ponytail: macOS only; Linux/Windows store the key differently.

const CURSOR_DB = path.join(os.homedir(), 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
const SEAL = 'cursor-safe-storage:v1:';

export function unsealCursorToken(stored, password) {
  if (!stored.startsWith(SEAL)) return stored; // older plain JWT
  const raw = Buffer.from(stored.slice(SEAL.length), 'base64');
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([d.update(raw.subarray(3)), d.final()]).toString('utf8'); // skip "v10" header
}

export function cursorSessionCookie(token) {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  const sub = String(payload.sub).replace(/^auth0\|/, '');
  return `WorkosCursorSessionToken=${sub}%3A%3A${token}`;
}

const round1 = (n) => (typeof n === 'number' ? Math.round(n * 10) / 10 : null);

export function minusOneMonth(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() - 1);
  if (d.getUTCDate() !== day) d.setUTCDate(0);
  return d.toISOString();
}

export function cursorPace({ cycle_start, cycle_end, auto_used_pct, api_used_pct }, now = Date.now()) {
  const start = cycle_start ? Date.parse(cycle_start) : NaN;
  const end = cycle_end ? Date.parse(cycle_end) : NaN;
  const nums = [auto_used_pct, api_used_pct].filter((n) => typeof n === 'number');
  if (!nums.length || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const used_pct = round1(Math.max(...nums));
  const elapsed_pct = round1(Math.max(0, Math.min(100, ((now - start) / (end - start)) * 100)));
  return { used_pct, elapsed_pct };
}

export const isAheadOfPace = (pace) => Boolean(pace && pace.used_pct > pace.elapsed_pct + 10);

export async function cursorQuota() {
  try {
    if (process.env.AGENT_BRIDGE_CURSOR_QUOTA === 'off') return { error: 'disabled by AGENT_BRIDGE_CURSOR_QUOTA=off' };
    if (process.platform !== 'darwin') return { error: 'Cursor quota is only implemented for macOS' };
    // node:sqlite, not the sqlite3 CLI: macOS's /usr/bin/sqlite3 fails to open Cursor's WAL database (error 14).
    const warn = process.emitWarning;
    process.emitWarning = () => {}; // node:sqlite prints an ExperimentalWarning on Node 22
    const { DatabaseSync } = await import('node:sqlite').finally(() => { process.emitWarning = warn; });
    const db = new DatabaseSync(CURSOR_DB, { readOnly: true });
    const stored = String(db.prepare("select value from ItemTable where key='cursorAuth/accessToken'").get()?.value ?? '').trim();
    db.close();
    if (!stored) return { error: 'no Cursor login found; sign in to the Cursor app' };
    let password = '';
    if (stored.startsWith(SEAL)) {
      const k = run('security', ['find-generic-password', '-s', 'Cursor Safe Storage', '-a', 'Cursor Key', '-w'], { timeout: 5000 });
      if (k.code !== 0) return { error: 'Keychain access to "Cursor Safe Storage" was denied' };
      password = k.out.trim();
    }
    const token = unsealCursorToken(stored, password);
    const res = await fetch('https://cursor.com/api/usage-summary', {
      headers: { Cookie: cursorSessionCookie(token), Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return { error: `cursor.com answered ${res.status}; try signing in to the Cursor app again` };
    const s = await res.json();
    const plan = s.individualUsage?.plan || {};
    const cycle_end = s.billingCycleEnd || null;
    const cycle_start = s.billingCycleStart || (cycle_end ? minusOneMonth(cycle_end) : null);
    const auto_used_pct = round1(plan.autoPercentUsed);
    const api_used_pct = round1(plan.apiPercentUsed);
    return {
      membership: s.membershipType || null,
      cycle_start,
      cycle_end,
      total_used_pct: round1(plan.totalPercentUsed),
      auto_used_pct, // Cursor's own models (Auto, Composer)
      api_used_pct, // everything else (Fable, GPT, Gemini, ...)
      pace: cursorPace({ cycle_start, cycle_end, auto_used_pct, api_used_pct }),
      on_demand_cents: s.individualUsage?.onDemand ? { used: s.individualUsage.onDemand.used, limit: s.individualUsage.onDemand.limit } : null,
    };
  } catch (e) { return { error: `Cursor quota unavailable: ${e.message}` }; }
}
// ponytail: guess at which models bill to the "auto" pool; check against the dashboard if it looks off.
export const cursorPool = (id) => (family(id) === 'cursor' ? 'auto_used_pct' : 'api_used_pct');

// ---------- pre-job check ----------
// Never throws. blocked = pool is empty; warning = low, ahead of pace, or unreadable.
export async function quotaCheck(provider, model, { allowOver = false, cursor = null } = {}) {
  if (provider === 'agy') {
    const q = agyQuota();
    if (q.error) return { warning: `agy quota unreadable: ${q.error}` };
    const hit = findAgyPool(q.pools, model);
    if (!hit) return {};
    const [poolName, pool] = hit;
    const windows = Object.entries(pool).filter(([, v]) => typeof v.remaining_pct === 'number');
    const [name, worst] = windows.sort((a, b) => a[1].remaining_pct - b[1].remaining_pct)[0] || [];
    if (!worst) return {};
    const where = `agy ${poolName} ${name.replace('_', '-')} quota at ${worst.remaining_pct}% remaining${worst.resets ? ` (resets ${worst.resets})` : ''}`;
    if (worst.remaining_pct <= 0) return { blocked: true, warning: where };
    return worst.remaining_pct < WARN_REMAINING ? { warning: where } : { info: where };
  }
  const q = cursor || await cursorQuota();
  if (q.error) return { warning: q.error };
  const used = q[cursorPool(model)];
  if (typeof used !== 'number') return {};
  const where = `Cursor ${cursorPool(model) === 'auto_used_pct' ? 'Cursor-models' : 'other-models'} pool at ${used}% used this cycle`;
  const onDemand = q.on_demand_cents?.used > 0
    ? ` (on-demand spend already $${(q.on_demand_cents.used / 100).toFixed(2)}${q.on_demand_cents.limit ? ` of $${(q.on_demand_cents.limit / 100).toFixed(2)}` : ''})`
    : '';
  const ahead = isAheadOfPace(q.pace)
    ? `Pace: ${q.pace.used_pct}% used, ${q.pace.elapsed_pct}% of the cycle elapsed → ahead of pace ⚠`
    : '';
  if (used >= 100) {
    const msg = `Cursor plan pool is used up; continuing would bill on-demand. Rerun with --force only if the user explicitly agreed.${onDemand}`;
    return allowOver
      ? { warning: [where + onDemand, ahead].filter(Boolean).join('; ') }
      : { blocked: true, warning: msg };
  }
  if (used >= 100 - WARN_REMAINING || ahead) {
    return { warning: [where + onDemand, ahead].filter(Boolean).join('; ') };
  }
  return { info: where + onDemand };
}
