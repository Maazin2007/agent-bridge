// Storage, git and worktree helpers. All state lives under ~/.agent-bridge so user repos stay clean.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const HOME = process.env.AGENT_BRIDGE_HOME || path.join(os.homedir(), '.agent-bridge');
// Dependency dirs made available in worktrees so workers can run tests without reinstalling.
// ponytail: macOS gets copy-on-write clones (cp -c), so a worker's `npm install` stays in the worktree; elsewhere
// they are symlinked and an install also touches the main repo's copy. Use `cp --reflink=auto` on Linux if that bites.
const LINKED = ['node_modules', '.venv', 'venv'];

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

export function git(cwd, ...args) {
  const r = run('git', ['-C', cwd, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.err || r.out).trim()}`);
  return r.out.trimEnd();
}
export const tryGit = (cwd, ...args) => { try { return git(cwd, ...args); } catch { return null; } };
export const repoRoot = (cwd) => tryGit(cwd, 'rev-parse', '--show-toplevel');

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

// One state folder per repo (or per plain folder for read-only jobs outside git).
export function stateDir(root) {
  const hash = crypto.createHash('sha1').update(root).digest('hex').slice(0, 8);
  const dir = path.join(HOME, 'repos', `${path.basename(root)}-${hash}`);
  for (const sub of ['jobs', 'logs']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  return dir;
}

export function newJobId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `j${p(d.getMonth() + 1)}${p(d.getDate())}-${crypto.randomBytes(2).toString('hex')}`;
}

export function saveJob(job) {
  job.updated = new Date().toISOString();
  writeJson(path.join(job.state_dir, 'jobs', `${job.id}.json`), job);
}

export function allJobs() {
  const reposDir = path.join(HOME, 'repos');
  if (!fs.existsSync(reposDir)) return [];
  return fs.readdirSync(reposDir).flatMap((r) => {
    const dir = path.join(reposDir, r, 'jobs');
    return fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(dir, f))).filter(Boolean)
      : [];
  });
}

export function loadJob(id) {
  const job = allJobs().find((j) => j.id === id);
  if (!job) throw new Error(`no job ${id}. Run \`agent-bridge status\` to list jobs.`);
  if (jobDied(job)) job.status = 'died';
  return job;
}

// A 'running' job is dead if its bridge process is gone, or (the pid may have been reused by another process)
// if it was last saved longer ago than its worker timeout plus the 15 minutes verification may take.
export function jobDied(job) {
  return job.status === 'running'
    && (!pidAlive(job.pid) || Date.now() - Date.parse(job.updated) > ((job.timeout || 0) + 900) * 1000);
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Worktree starts from HEAD plus the user's uncommitted work (tracked diff + untracked files),
// committed as a "snapshot" so the worker's own changes are exactly base..HEAD.
export function createWorktree(root, dir, id) {
  const worktree = path.join(dir, 'worktrees', id);
  const branch = `agent-bridge/${id}`;
  git(root, 'worktree', 'add', '-q', '-b', branch, worktree, 'HEAD');
  try {
    // Buffers end to end: decoding the diff as UTF-8 would corrupt files in other encodings.
    const diff = run('git', ['-C', root, 'diff', 'HEAD', '--binary', '--ignore-submodules=dirty'], { encoding: 'buffer' }).out;
    if (diff.length) {
      const r = run('git', ['-C', worktree, 'apply', '--whitespace=nowarn'], { input: diff, encoding: 'buffer' });
      if (r.code !== 0) throw new Error(`could not copy uncommitted changes into worktree: ${String(r.err).trim()}`);
    }
    const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
    for (const f of untracked) {
      fs.mkdirSync(path.dirname(path.join(worktree, f)), { recursive: true });
      const src = path.join(root, f), dst = path.join(worktree, f);
      // cpSync refuses a symlink whose target is missing, so top-level links are recreated by hand
      if (fs.lstatSync(src).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
      else fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    }
    for (const name of LINKED) {
      const src = path.join(root, name), dst = path.join(worktree, name);
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      if (process.platform === 'darwin' && run('cp', ['-cR', src, dst]).code === 0) continue;
      fs.rmSync(dst, { recursive: true, force: true }); // a failed partial copy
      fs.symlinkSync(src, dst);
    }
    commitAll(worktree, 'agent-bridge: snapshot of uncommitted work');
    return { worktree, branch, base: git(worktree, 'rev-parse', 'HEAD') };
  } catch (e) {
    removeWorktree(root, { worktree, branch }); // do not leak a registered worktree and branch
    throw e;
  }
}

export function commitAll(worktree, message) {
  git(worktree, 'add', '-A');
  for (const name of LINKED) tryGit(worktree, 'reset', '-q', '--', name);
  if (run('git', ['-C', worktree, 'diff', '--cached', '--quiet']).code === 0) return false;
  git(worktree, '-c', 'user.name=agent-bridge', '-c', 'user.email=agent-bridge@localhost',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', message);
  return true;
}

export function diffInfo(worktree, base) {
  return {
    changed_files: git(worktree, 'diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean),
    diff_stat: git(worktree, 'diff', '--stat', base, 'HEAD'),
  };
}

export function removeWorktree(root, job) {
  tryGit(root, 'worktree', 'remove', '--force', job.worktree);
  if (fs.existsSync(job.worktree)) fs.rmSync(job.worktree, { recursive: true, force: true });
  tryGit(root, 'worktree', 'prune');
  tryGit(root, 'branch', '-D', job.branch);
}

export function ledger(entry) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.appendFileSync(path.join(HOME, 'ledger.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}
export function readLedger() {
  const file = path.join(HOME, 'ledger.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
export function tail(s, lines) {
  const all = stripAnsi(s).trimEnd().split('\n');
  return (all.length > lines ? [`[... ${all.length - lines} earlier lines in log]`, ...all.slice(-lines)] : all).join('\n');
}
export function cap(s, max, note = 'see log for full text') {
  s = stripAnsi(s || '').replace(/\n{3,}/g, '\n\n').trim();
  return s.length <= max ? s : `[truncated: ${note}]\n…${s.slice(-(max - 60))}`;
}
