import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  linkSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  rmSync,
  readdirSync,
  readlinkSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, resolve, sep } from 'node:path';

import { isCopilotNativeChatId, isNativeChatId } from '../native-chat-id.mjs';

export const OWNER_SCHEMA = 1;
export const OWNER_FILE = 'ph-owner.json';
export const ACTIVITY_FILE = 'ph-activity';
export const ACTIVITY_THRESHOLDS = Object.freeze({
  active: 30 * 60_000,
  idle: 4 * 60 * 60_000,
  abandoned: 24 * 60 * 60_000,
});

function git(cwd, args, { env = process.env, timeout = 10_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('git ' + args.join(' ') + ': ' + result.error.message);
  if (result.status !== 0)
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  return String(result.stdout ?? '').trim();
}

export function ownerFile(gitDir) {
  return join(gitDir, OWNER_FILE);
}

export function activityFile(gitDir) {
  return join(gitDir, ACTIVITY_FILE);
}

export function currentGitDir(cwd = process.cwd()) {
  return git(cwd, ['rev-parse', '--path-format=absolute', '--absolute-git-dir']);
}

export function currentBranch(cwd = process.cwd()) {
  return git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
}

function nativeChatIdMatchesHost(host, nativeChatId) {
  if (host === 'kilo') return /^ses_[A-Za-z0-9]{26}$/.test(nativeChatId);
  if (host === 'codex')
    return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(
      nativeChatId
    );
  if (host === 'copilot') return isCopilotNativeChatId(nativeChatId);
  return false;
}

export function validateOwnerRecord(record, { worktreePath, branch } = {}) {
  if (!record || record.schema !== OWNER_SCHEMA) throw new Error('owner record schema is unsupported');
  if (typeof record.id !== 'string' || !/^[0-9a-f]{32}$/.test(record.id)) throw new Error('owner record id is invalid');
  if (typeof record.token !== 'string' || !/^[0-9a-f]{32}$/.test(record.token))
    throw new Error('owner record token is invalid');
  if (typeof record.worktreePath !== 'string' || !record.worktreePath)
    throw new Error('owner record worktreePath is invalid');
  if (typeof record.branch !== 'string' || !record.branch) throw new Error('owner record branch is invalid');
  if (!['kilo', 'codex', 'copilot'].includes(record.host)) throw new Error('owner record host is invalid');
  if (record.nativeChatId !== null) {
    if (!isNativeChatId(record.nativeChatId)) throw new Error('owner record nativeChatId is invalid');
    if (!nativeChatIdMatchesHost(record.host, record.nativeChatId))
      throw new Error('owner record nativeChatId does not match its host');
  }
  if (typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt)))
    throw new Error('owner record createdAt is invalid');
  if (worktreePath) {
    const recordedPath = realpathSync(record.worktreePath);
    const expectedPath = realpathSync(worktreePath);
    if (recordedPath !== expectedPath) throw new Error('owner record path does not match this worktree');
  }
  if (branch && record.branch !== branch) throw new Error('owner record branch does not match this worktree');
  return record;
}

export function readOwnerRecord(gitDir, options = {}) {
  const path = ownerFile(gitDir);
  if (!existsSync(path)) return null;
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('owner record is not a regular file');
  if ((metadata.mode & 0o077) !== 0) throw new Error('owner record permissions must be 0600');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  return validateOwnerRecord(record, options);
}

export function ensureOwnerRecord({
  worktreePath,
  gitDir = currentGitDir(worktreePath),
  branch = currentBranch(worktreePath),
  host = 'codex',
  nativeChatId = process.env.PH_NATIVE_CHAT_ID || null,
  now = new Date(),
  link = linkSync,
} = {}) {
  const realPath = realpathSync(worktreePath);
  if (!['kilo', 'codex', 'copilot'].includes(host)) throw new Error('host must be kilo, codex, or copilot');
  if (nativeChatId !== null && !isNativeChatId(nativeChatId)) {
    throw new Error('PH_NATIVE_CHAT_ID must be a host-native ID described in docs/CHAT-ID.md');
  }
  if (nativeChatId !== null && !nativeChatIdMatchesHost(host, nativeChatId)) {
    throw new Error('PH_NATIVE_CHAT_ID must match the declared host');
  }
  const requireRequestedOwner = (found) => {
    const record = validateOwnerRecord(found, { worktreePath: realPath, branch });
    if (record.host !== host) throw new Error('owner record host does not match the requested host');
    if (record.nativeChatId !== nativeChatId)
      throw new Error('owner record nativeChatId does not match the requested chat');
    return record;
  };
  const existing = readOwnerRecord(gitDir);
  if (existing) return requireRequestedOwner(existing);
  const record = {
    schema: OWNER_SCHEMA,
    id: randomBytes(16).toString('hex'),
    worktreePath: realPath,
    branch,
    createdAt: now.toISOString(),
    host,
    nativeChatId,
    token: randomBytes(16).toString('hex'),
  };
  const path = ownerFile(gitDir);
  const temporary = path + '.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp';
  writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  chmodSync(temporary, 0o600);
  try {
    // A hard link publishes the complete private file atomically without
    // replacing an owner record written by a concurrent adopter.
    link(temporary, path);
    unlinkSync(temporary);
  } catch (error) {
    rmSync(temporary, { force: true });
    // The concurrent winner may be another chat, so it gets the same identity check as an existing record.
    if (error?.code === 'EEXIST') return requireRequestedOwner(readOwnerRecord(gitDir));
    throw error;
  }
  return record;
}

export function touchActivity({ cwd = process.cwd(), gitDir = null, now = new Date() } = {}) {
  const targetGitDir = gitDir ?? currentGitDir(cwd);
  const path = activityFile(targetGitDir);
  if (existsSync(path)) {
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('activity marker is not a regular file');
    utimesSync(path, now, now);
  } else {
    const fd = openSync(path, 'wx', 0o600);
    closeSync(fd);
    utimesSync(path, now, now);
  }
  return path;
}

export function activityTimestamp(gitDir, { stat = statSync } = {}) {
  const paths = [join(gitDir, 'index'), join(gitDir, 'logs', 'HEAD'), activityFile(gitDir)];
  const times = [];
  for (const path of paths) {
    try {
      const info = stat(path);
      if (!info.isFile()) continue;
      times.push(info.mtimeMs);
    } catch (error) {
      if (error?.code !== 'ENOENT') return { ok: false, reason: 'cannot read activity timestamp: ' + path };
    }
  }
  if (!times.length) return { ok: false, reason: 'no Git activity markers are readable' };
  return { ok: true, mtimeMs: Math.max(...times) };
}

export function currentAncestorPids() {
  const pids = new Set([process.pid]);
  if (process.platform === 'darwin') return darwinAncestorPids(pids);
  if (process.platform !== 'linux') return pids;
  let pid = process.pid;
  for (let count = 0; count < 64 && pid > 1; count += 1) {
    try {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = stat
        .slice(close + 2)
        .trim()
        .split(/\s+/);
      const parent = Number(fields[1]);
      if (!Number.isInteger(parent) || parent <= 0 || parent === pid) break;
      pids.add(parent);
      pid = parent;
    } catch (error) {
      if (error?.code === 'ENOENT') break;
      return { error: 'cannot inspect the current process ancestry: ' + error.message };
    }
  }
  return pids;
}

// macOS has no /proc: read every pid/ppid pair once with ps (run from `/` so it never
// sits in a worktree being scanned) and walk up from this process. Without this, the
// npm and shell parents of `npm run dispose -- --self` would count as other users.
function darwinAncestorPids(pids) {
  const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], {
    cwd: '/',
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    return { error: 'cannot inspect the current process ancestry: ps failed' };
  }
  const parents = new Map();
  for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(parent)) parents.set(pid, parent);
  }
  let pid = process.pid;
  for (let count = 0; count < 64 && pid > 1; count += 1) {
    const parent = parents.get(pid);
    if (!Number.isInteger(parent) || parent <= 0 || parent === pid) break;
    pids.add(parent);
    pid = parent;
  }
  return pids;
}

function isWithin(candidate, root) {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep));
}

export function findProcessesInWorktree(worktreePath, { allowPids = new Set(), platform = process.platform } = {}) {
  let root;
  try {
    root = realpathSync(worktreePath);
  } catch (error) {
    return { status: 'unknown', reason: 'cannot resolve worktree path: ' + error.message, pids: [] };
  }

  if (platform === 'linux') {
    let entries;
    try {
      entries = readdirSync('/proc');
    } catch (error) {
      return { status: 'unknown', reason: 'cannot enumerate /proc: ' + error.message, pids: [] };
    }
    const found = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const cwd = resolve(readlinkSync('/proc/' + entry + '/cwd'));
        if (!isWithin(cwd, root)) continue;
        if (!allowPids.has(pid)) found.push(pid);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        return { status: 'unknown', reason: 'cannot inspect process ' + pid + ': ' + error.message, pids: [] };
      }
    }
    return { status: found.length ? 'in-use' : 'clear', pids: found };
  }

  if (platform === 'darwin') {
    // lsof and the helper process it forks inherit the caller's cwd. Started inside the
    // scanned worktree (as `dispose --self` always is), they would report themselves.
    const result = spawnSync('lsof', ['-a', '-d', 'cwd', '+D', root], {
      cwd: '/',
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error || (result.status !== 0 && result.status !== 1) || String(result.stderr ?? '').trim()) {
      return { status: 'unknown', reason: 'lsof could not establish worktree process ownership', pids: [] };
    }
    const pids = String(result.stdout ?? '')
      .split(/\r?\n/)
      .slice(1)
      .map((line) => Number(line.trim().split(/\s+/)[1]))
      .filter(Number.isInteger);
    const active = pids.filter((pid) => !allowPids.has(pid));
    return { status: active.length ? 'in-use' : 'clear', pids: active };
  }
  return { status: 'unknown', reason: 'process cwd inspection is unsupported on ' + platform, pids: [] };
}

export function evaluateActivity({
  gitDir,
  worktreePath,
  nowMs = Date.now(),
  scanProcesses = findProcessesInWorktree,
} = {}) {
  const stamp = activityTimestamp(gitDir);
  if (!stamp.ok)
    return { state: 'unknown', lastActivityAt: null, ageMs: null, reason: stamp.reason, processCheck: 'not-run' };
  const ageMs = Math.max(0, nowMs - stamp.mtimeMs);
  let state = ageMs < ACTIVITY_THRESHOLDS.active ? 'active' : ageMs < ACTIVITY_THRESHOLDS.idle ? 'idle' : 'quiet';
  let processCheck = 'not-run';
  let pids = [];
  if (ageMs >= ACTIVITY_THRESHOLDS.abandoned) {
    const processState = scanProcesses(worktreePath);
    processCheck = processState.status;
    pids = processState.pids ?? [];
    if (processState.status === 'unknown') {
      state = 'unknown';
      return {
        state,
        lastActivityAt: new Date(stamp.mtimeMs).toISOString(),
        ageMs,
        reason: processState.reason,
        processCheck,
        pids,
      };
    }
    if (processState.status === 'clear') state = 'abandoned';
  }
  return { state, lastActivityAt: new Date(stamp.mtimeMs).toISOString(), ageMs, processCheck, pids };
}

export function ownerAndActivityForWorktree(worktreePath, gitDir) {
  let branch = null;
  try {
    branch = currentBranch(worktreePath);
  } catch {}
  let owner = null;
  let ownerError = null;
  try {
    owner = readOwnerRecord(gitDir, { worktreePath, branch: branch ?? undefined });
  } catch (error) {
    ownerError = error.message;
  }
  return {
    owner,
    ownerError,
    activity: evaluateActivity({ gitDir, worktreePath }),
  };
}
