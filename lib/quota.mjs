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

export async function cursorQuota() {
  try {
    if (process.env.AGENT_BRIDGE_CURSOR_QUOTA === 'off') return { error: 'disabled by AGENT_BRIDGE_CURSOR_QUOTA=off' };
    if (process.platform !== 'darwin') return { error: 'Cursor quota is only implemented for macOS' };
    const db = run('sqlite3', ['-readonly', '-cmd', '.timeout 2000', CURSOR_DB, "select value from ItemTable where key='cursorAuth/accessToken'"], { timeout: 5000 });
    if (db.code !== 0) return { error: (db.err || db.out).trim() || `sqlite3 exited ${db.code}` };
    const stored = db.out.trim();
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
    return {
      membership: s.membershipType || null,
      cycle_end: s.billingCycleEnd || null,
      total_used_pct: round1(plan.totalPercentUsed),
      auto_used_pct: round1(plan.autoPercentUsed), // Cursor's own models (Auto, Composer)
      api_used_pct: round1(plan.apiPercentUsed), // everything else (Fable, GPT, Gemini, ...)
      on_demand_cents: s.individualUsage?.onDemand ? { used: s.individualUsage.onDemand.used, limit: s.individualUsage.onDemand.limit } : null,
    };
  } catch (e) { return { error: `Cursor quota unavailable: ${e.message}` }; }
}
// ponytail: guess at which models bill to the "auto" pool; check against the dashboard if it looks off.
export const cursorPool = (id) => (family(id) === 'cursor' ? 'auto_used_pct' : 'api_used_pct');

// ---------- pre-job check ----------
// Never throws. blocked = pool is empty; warning = low or unreadable.
export async function quotaCheck(provider, model) {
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
  const q = await cursorQuota();
  if (q.error) return { warning: q.error };
  const used = q[cursorPool(model)];
  if (typeof used !== 'number') return {};
  const where = `Cursor ${cursorPool(model) === 'auto_used_pct' ? 'Cursor-models' : 'other-models'} pool at ${used}% used this cycle`;
  // Past 100% Cursor bills on-demand (if a limit is set) rather than refusing, so warn only.
  return used >= 100 - WARN_REMAINING ? { warning: where } : { info: where };
}
