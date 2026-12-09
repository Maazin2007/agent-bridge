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
  return `j${p(d.getMonth() + 1)}${p(d.getDate())}-${crypto.randomBytes(4).toString('hex')}`;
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

// A commit of the repo exactly as it is on disk right now: HEAD plus uncommitted and untracked (not ignored) files,
// including other jobs' applied-but-uncommitted changes. Built in a throwaway index, so the user's index is untouched.
// Git stores the bytes and symlinks as they are, so nothing is re-encoded or dereferenced.
// `parent` defaults to HEAD; sync passes the job's previous base so a merge compares exactly what changed since.
export function snapshotCommit(root, parent = null) {
  const head = parent || git(root, 'rev-parse', 'HEAD');
  const tmpIndex = path.join(os.tmpdir(), `agent-bridge-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  const g = (...args) => {
    const r = run('git', ['-C', root, ...args], { env });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed while snapshotting: ${(r.err || r.out).trim()}`);
    return r.out.trim();
  };
  try {
    fs.copyFileSync(path.resolve(root, git(root, 'rev-parse', '--git-path', 'index')), tmpIndex);
    g('add', '-A'); // respects .gitignore, so node_modules etc. stay out (ponytail: unless the repo forgot to ignore them)
    const tree = g('write-tree');
    if (tree === git(root, 'rev-parse', `${head}^{tree}`)) return head;
    return g('-c', 'user.name=agent-bridge', '-c', 'user.email=agent-bridge@localhost', 'commit-tree', tree, '-p', head,
      '-m', 'agent-bridge: snapshot of the working tree');
  } finally { fs.rmSync(tmpIndex, { force: true }); }
}

// Worktree starts from `from` (if given) or snapshotCommit(), so the worker sees the exact tree and changes are base..HEAD.
export function createWorktree(root, dir, id, from = null) {
  const worktree = path.join(dir, 'worktrees', id);
  const branch = `agent-bridge/${id}`;
  const base = from || snapshotCommit(root); // throws before anything is created if a file cannot be read
  git(root, 'worktree', 'add', '-q', '-b', branch, worktree, base);
  const realWorktree = fs.realpathSync(worktree);
  try {
    for (const name of LINKED) {
      const src = path.join(root, name), dst = path.join(realWorktree, name);
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      if (process.platform === 'darwin' && run('cp', ['-cR', src, dst]).code === 0) continue;
      fs.rmSync(dst, { recursive: true, force: true }); // a failed partial copy
      fs.symlinkSync(src, dst);
    }
    return { worktree: realWorktree, branch, base };
  } catch (e) {
    removeWorktree(root, { worktree: realWorktree, branch }); // do not leak a registered worktree and branch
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

// Full worker replies, so later jobs (--from) and Claude can use them without the summary cap.
export const outputFile = (job) => path.join(job.state_dir, 'outputs', `${job.id}.md`);
export function saveOutput(job, text) {
  fs.mkdirSync(path.join(job.state_dir, 'outputs'), { recursive: true });
  fs.writeFileSync(outputFile(job), text || '');
}
export function readOutput(job) {
  try { return fs.readFileSync(outputFile(job), 'utf8'); } catch { return job.last_result?.summary || ''; }
}

const CONFIG_FILE = path.join(HOME, 'config.json');
export const readConfig = () => readJson(CONFIG_FILE, {});
export const writeConfig = (c) => writeJson(CONFIG_FILE, c);
