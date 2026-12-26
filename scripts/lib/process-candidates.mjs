/**
 * Read-only inspection of runaway Node processes that may belong to an abandoned
 * test run (PEWORK-1438).
 *
 * WHAT IT DOES AND DOES NOT DO
 * ----------------------------
 * It lists the few Node processes that burn CPU for a sustained time, gathers the
 * identity and ownership evidence a person needs, and says whether the evidence
 * is complete. It never sends a signal. A process is `abandoned-owned` only when
 * every proof is present; anything else is `preserve-report`, to be looked at by
 * its owner or an operator.
 *
 * WHAT NEVER PROVES ABANDONMENT
 * -----------------------------
 * Parent pid 1, high CPU, long age, the executable being `node`, a missing
 * heartbeat or an expired claim. Each of those is also true of a healthy
 * long-running worker. Ownership has to be shown with a receipt that names the
 * pid AND the start token the process had when the receipt was written, so a
 * recycled pid cannot inherit it.
 *
 * Termination is out of scope on purpose: `revalidateCandidate` only decides
 * whether a one-pid manual step is still safe, and it refuses when anything the
 * first inspection recorded has changed.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, posix } from 'node:path';

import { processStartToken } from './process-identity.mjs';

export const DEFAULTS = Object.freeze({
  minCpuFraction: 0.8,
  minAgeSec: 30 * 60,
  samples: 3,
  intervalMs: 5000,
  maxCandidates: 20,
});

/** Every reason code the classifier can return. */
export const REASONS = Object.freeze([
  'zombie',
  'state-unknown',
  'application-unknown',
  'not-node',
  'cpu-unmeasured',
  'cpu-below-threshold',
  'cpu-not-sustained',
  'too-young',
  'known-application',
  'identity-unavailable',
  'cwd-unknown',
  'cwd-outside-repository',
  'ownership-unproven',
  'receipt-identity-mismatch',
  'parent-alive',
  'parent-unknown',
  'live-descendants',
  'descendants-unknown',
]);

/* ------------------------------------------------------------------ parsing */

/** `[[d-]hh:]mm:ss[.ff]` as seconds, or null. Covers both `etime` and `time` on macOS and Linux. */
export function parseDuration(text) {
  if (typeof text !== 'string') return null;
  const match = /^(?:(\d+)-)?(\d+(?::\d+){1,2})(?:\.(\d+))?$/.exec(text.trim());
  if (!match) return null;
  const parts = match[2].split(':').map(Number);
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  seconds += Number(match[1] ?? 0) * 86_400;
  if (match[3] !== undefined) seconds += Number(`0.${match[3]}`);
  return seconds;
}

/**
 * Parse `ps -axo pid=,ppid=,pgid=,stat=,etime=,time=,command=`. A row that does
 * not fit is counted, never guessed at.
 */
export function parsePsTable(text) {
  if (typeof text !== 'string') return { rows: [], malformed: 0 };
  const rows = [];
  let malformed = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    const elapsedSec = match ? parseDuration(match[5]) : null;
    const cpuSec = match ? parseDuration(match[6]) : null;
    if (!match || elapsedSec === null || cpuSec === null) {
      malformed += 1;
      continue;
    }
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      stat: match[4],
      elapsedSec,
      cpuSec,
      command: match[7],
    });
  }
  return { rows, malformed };
}

const SECRET_NAME = /(token|secret|passw|key|auth|cookie|credential|session|bearer|signature|jwt)/i;
const VALUE = `("[^"]*"|'[^']*'|\\S+)`;

/** Remove anything that looks like a credential from a command line, and cap its length. */
export function redactCommand(command, maxLength = 240) {
  let text = String(command ?? '');
  // Everything between "://" and the last "@" before the next slash is user information.
  text = text.replace(/(:\/\/)[^\s/]*@/g, '$1[redacted]@');
  text = text.replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 [redacted]');
  text = text.replace(new RegExp(`(--?[A-Za-z0-9_-]*)(=|\\s+)${VALUE}`, 'g'), (whole, name, joiner) =>
    SECRET_NAME.test(name) ? `${name}${joiner}[redacted]` : whole
  );
  text = text.replace(new RegExp(`\\b([A-Za-z0-9_]+)=${VALUE}`, 'g'), (whole, name) =>
    SECRET_NAME.test(name) ? `${name}=[redacted]` : whole
  );
  text = text.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_.-]+/g, '[redacted]');
  text = text.replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|AKIA)[-_A-Za-z0-9]{8,}/g, '[redacted]');
  // A whole token of 40 or more key-like characters with no path or file-name punctuation is a secret, not a path.
  text = text.replace(/(?<![\w/.:=-])[A-Za-z0-9+_-]{40,}(?![\w/.:=-])/g, '[redacted]');
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

/** The executable of a command line, without its directory. Paths with spaces are not guessed at. */
export function executableName(command) {
  const first = String(command ?? '')
    .trim()
    .split(/\s+/)[0];
  return first ? basename(first) : '';
}

export function isNodeExecutable(command) {
  return /^(node|nodejs)(\.exe)?$/i.test(executableName(command));
}

/**
 * Applications and long-lived servers a person is using on purpose. They are never candidates. Matching is on
 * the application bundle name, the executable, or a script's own file name, never on a substring of a path: a
 * PH test process runs under `.kilo/worktrees` and inside `vite-node`, and must not be excluded for that.
 */
const APPLICATION_BUNDLE = /\.app\/Contents\//;
const APPLICATION_EXECUTABLE =
  /^(claude|codex|kilo|opencode|cursor|code|electron|chrome|chromium|google-chrome|firefox|safari|slack|idea|webstorm)$/i;
const SERVER_SCRIPT = /^(vite|vite\.js|storybook|webpack-dev-server|tsserver|tsserver\.js|eslint_d|next)$/i;

/** The script a Node command runs: the first two arguments that are not option flags. */
function scriptTokens(command) {
  return String(command ?? '')
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter((token) => !token.startsWith('-'))
    .slice(0, 2);
}

export function isKnownApplication(command) {
  const text = String(command ?? '');
  if (APPLICATION_BUNDLE.test(text)) return true;
  if (APPLICATION_EXECUTABLE.test(executableName(text))) return true;
  const serves = scriptTokens(text).some((token) => SERVER_SCRIPT.test(basename(token)));
  return serves && !text.split(/\s+/).includes('build');
}

/** Hint only, never proof: what kind of test launcher this looks like. */
export function launcherHint(command) {
  const text = String(command ?? '');
  const hits = ['vitest', 'playwright', 'stryker', 'mutat', 'supervise-test', 'e2e-run'].filter((word) =>
    text.toLowerCase().includes(word)
  );
  return hits;
}

/**
 * CPU use as a fraction of one core, from cumulative CPU seconds taken at wall
 * clock times. `samples` is `[{ atMs, cpuSec }]`. Returns null when it cannot be
 * measured; `min` is the lowest interval, so one busy burst does not count.
 */
export function cpuLoad(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const intervals = [];
  for (let i = 1; i < samples.length; i += 1) {
    const wall = (samples[i].atMs - samples[i - 1].atMs) / 1000;
    const cpu = samples[i].cpuSec - samples[i - 1].cpuSec;
    if (!(wall > 0) || !Number.isFinite(cpu) || cpu < 0) return null;
    intervals.push(cpu / wall);
  }
  const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
  return { avg, min: Math.min(...intervals), intervals };
}

/* -------------------------------------------------------------- classifier */

/**
 * Decide what to do with one process. Pure.
 *
 * @param {object} facts
 * @param {object} [options] `minCpuFraction`, `minAgeSec`
 * @returns {{ verdict: 'ignore' | 'exclude' | 'preserve-report' | 'abandoned-owned', reasons: string[] }}
 */
export function classifyCandidate(facts, options = {}) {
  const { minCpuFraction, minAgeSec } = { ...DEFAULTS, ...options };
  const f = facts ?? {};

  if (typeof f.stat === 'string' && f.stat.startsWith('Z')) return { verdict: 'ignore', reasons: ['zombie'] };
  if (f.isNode !== true) return { verdict: 'ignore', reasons: ['not-node'] };
  if (f.knownApplication === true) return { verdict: 'exclude', reasons: ['known-application'] };
  const unknowns = [];
  if (typeof f.stat !== 'string' || f.stat === '') unknowns.push('state-unknown');
  if (f.knownApplication !== false) unknowns.push('application-unknown');
  if (unknowns.length > 0) return { verdict: 'preserve-report', reasons: unknowns };

  const load = f.cpu;
  if (load === null || typeof load !== 'object' || !Number.isFinite(load.avg) || !Number.isFinite(load.min)) {
    return { verdict: 'preserve-report', reasons: ['cpu-unmeasured'] };
  }
  if (load.avg < minCpuFraction) return { verdict: 'ignore', reasons: ['cpu-below-threshold'] };
  if (load.min < minCpuFraction) return { verdict: 'ignore', reasons: ['cpu-not-sustained'] };
  if (!Number.isFinite(f.elapsedSec) || f.elapsedSec < minAgeSec) return { verdict: 'ignore', reasons: ['too-young'] };

  const reasons = [];
  const add = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (typeof f.startToken !== 'string' || f.startToken === '') add('identity-unavailable');
  if (typeof f.cwd !== 'string' || f.cwd === '') add('cwd-unknown');
  else if (f.cwdInRepository !== true) add('cwd-outside-repository');

  const receipt = f.receipt;
  if (receipt === null || typeof receipt !== 'object') add('ownership-unproven');
  else if (receipt.pid !== f.pid || typeof f.startToken !== 'string' || receipt.startToken !== f.startToken) {
    add('receipt-identity-mismatch');
  }

  if (f.parent === 'alive') add('parent-alive');
  else if (f.parent !== 'gone') add('parent-unknown');

  if (!Number.isInteger(f.liveDescendants)) add('descendants-unknown');
  else if (f.liveDescendants > 0) add('live-descendants');

  return { verdict: reasons.length === 0 ? 'abandoned-owned' : 'preserve-report', reasons };
}

/**
 * Compare what was recorded at inspection with a fresh look, immediately before
 * a person sends a signal. Refuses on any difference: a recycled pid keeps its
 * number and loses everything else.
 */
export function revalidateCandidate(recorded, fresh, options = {}) {
  if (!recorded || typeof recorded !== 'object') return { ok: false, reason: 'no-recorded-inspection' };
  if (typeof recorded.command !== 'string' || !Number.isInteger(recorded.ppid) || !Number.isInteger(recorded.pgid)) {
    return { ok: false, reason: 'incomplete-recorded-inspection' };
  }
  if (!fresh || typeof fresh !== 'object') return { ok: false, reason: 'process-gone' };
  if (fresh.pid !== recorded.pid) return { ok: false, reason: 'pid-differs' };
  if (typeof recorded.startToken !== 'string' || recorded.startToken === '')
    return { ok: false, reason: 'identity-unavailable' };
  if (fresh.startToken !== recorded.startToken) return { ok: false, reason: 'start-token-changed' };
  if (fresh.command !== recorded.command) return { ok: false, reason: 'command-changed' };
  if (fresh.ppid !== recorded.ppid || fresh.pgid !== recorded.pgid) return { ok: false, reason: 'parentage-changed' };
  const verdict = classifyCandidate(fresh, options);
  if (verdict.verdict !== 'abandoned-owned')
    return { ok: false, reason: `no-longer-abandoned:${verdict.reasons.join(',')}` };
  return { ok: true, reason: null };
}

/* --------------------------------------------------------------- collector */

function runPs(run) {
  const result = run('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,time=,command='], {
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error || result.status !== 0) return null;
  return parsePsTable(String(result.stdout ?? ''));
}

/** Working directories of the given pids from `lsof -Fpn`, as a Map. Missing means unknown. */
export function parseLsofPidCwd(text) {
  const map = new Map();
  let pid = null;
  let inCwd = false;
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
      inCwd = false;
    } else if (line.startsWith('f')) inCwd = line === 'fcwd';
    else if (line.startsWith('n') && inCwd && Number.isInteger(pid)) map.set(pid, line.slice(1));
  }
  return map;
}

function lookupCwds(pids, run) {
  if (pids.length === 0) return new Map();
  const result = run('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], {
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.signal) return new Map();
  return parseLsofPidCwd(result.stdout);
}

/**
 * The paths `git worktree list` registers: exactly the checkouts this repository owns. Collection only runs for a
 * POSIX `platform` (win32 returns before it), so these paths and the working directories follow POSIX rules,
 * whatever machine is evaluating them.
 */
function repositoryRoots(cwd, run) {
  const result = run('git', ['worktree', 'list', '--porcelain'], {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return [];
  return String(result.stdout)
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => posix.resolve(line.slice('worktree '.length)));
}

function inRepository(cwd, roots) {
  return roots.some((root) => cwd === root || cwd.startsWith(root + posix.sep));
}

/** Receipts are `[{ pid, startToken, ticket, attempt, launcher }]` in a JSON file. */
export function readReceipts(path, read = readFileSync) {
  const parsed = JSON.parse(read(path, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : parsed?.receipts;
  if (!Array.isArray(list)) throw new Error('receipt file must hold an array of receipts');
  return list.filter(
    (r) => r && Number.isSafeInteger(r.pid) && typeof r.startToken === 'string' && r.startToken !== ''
  );
}

function livesUnder(table, pid, pgid) {
  const children = new Map();
  for (const row of table.rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  let count = 0;
  const seen = new Set([pid]);
  // Members of the same process group are live too, even when they were reparented away from the tree.
  for (const row of table.rows) {
    if (row.pgid === pgid && row.pid !== pid && !row.stat.startsWith('Z')) {
      seen.add(row.pid);
      count += 1;
    }
  }
  const stack = [pid];
  while (stack.length > 0) {
    for (const child of children.get(stack.pop()) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (!child.stat.startsWith('Z')) count += 1;
      stack.push(child.pid);
    }
  }
  return count;
}

/**
 * Inspect the machine once. `run`, `sleep`, `now` and `startToken` are seams so
 * tests never touch the real process table.
 */
export async function inspectProcesses({
  cwd = process.cwd(),
  options = {},
  receipts = [],
  run = spawnSync,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = Date.now,
  startToken = processStartToken,
  platform = process.platform,
  onlyPid = null,
} = {}) {
  const settings = { ...DEFAULTS, ...options };
  if (platform === 'win32') {
    return {
      supported: false,
      reason:
        'native Windows is diagnosis-only: list candidates with Get-CimInstance Win32_Process and follow the runbook',
      candidates: [],
    };
  }

  const snapshots = [];
  for (let i = 0; i < settings.samples; i += 1) {
    if (i > 0) await sleep(settings.intervalMs);
    const table = runPs(run);
    if (table === null) return { supported: true, error: 'ps could not be read', candidates: [] };
    snapshots.push({ atMs: now(), table });
  }
  const last = snapshots.at(-1).table;
  const byPid = (table) => new Map(table.rows.map((r) => [r.pid, r]));
  const finalByPid = byPid(last);
  const firstByPid = byPid(snapshots[0].table);

  const pool = [];
  for (const row of last.rows) {
    if (!isNodeExecutable(row.command) || row.stat.startsWith('Z')) continue;
    const first = firstByPid.get(row.pid);
    if (!first || first.cpuSec > row.cpuSec) continue;
    const samples = snapshots
      .map((s) => ({ atMs: s.atMs, cpuSec: byPid(s.table).get(row.pid)?.cpuSec }))
      .filter((s) => Number.isFinite(s.cpuSec));
    const cpu = samples.length === snapshots.length ? cpuLoad(samples) : null;
    if (cpu && cpu.avg >= settings.minCpuFraction) pool.push({ row, cpu });
  }
  pool.sort((a, b) => b.cpu.avg - a.cpu.avg);
  if (onlyPid !== null) pool.splice(0, pool.length, ...pool.filter((c) => c.row.pid === onlyPid));
  const truncated = pool.length > settings.maxCandidates;
  const chosen = pool.slice(0, settings.maxCandidates);

  // Read the identity before and after the other lookups: if they differ, the pid was recycled in between and
  // nothing read for it can be joined to the row seen in the samples.
  const tokensBefore = new Map(chosen.map((c) => [c.row.pid, startToken(c.row.pid) ?? null]));
  const cwds = lookupCwds(
    chosen.map((c) => c.row.pid),
    run
  );
  const roots = repositoryRoots(cwd, run);
  const candidates = chosen.map(({ row, cpu }) => {
    const parent = finalByPid.get(row.ppid);
    const cwdOfRow = cwds.get(row.pid) ?? null;
    const facts = {
      pid: row.pid,
      ppid: row.ppid,
      pgid: row.pgid,
      stat: row.stat,
      elapsedSec: row.elapsedSec,
      cpu,
      isNode: true,
      knownApplication: isKnownApplication(row.command),
      command: redactCommand(row.command),
      launcher: launcherHint(row.command),
      startToken: tokensBefore.get(row.pid) === (startToken(row.pid) ?? null) ? tokensBefore.get(row.pid) : null,
      cwd: cwdOfRow,
      cwdInRepository: cwdOfRow === null ? null : inRepository(cwdOfRow, roots),
      parent: row.ppid <= 1 ? 'gone' : parent && !parent.stat.startsWith('Z') ? 'alive' : parent ? 'gone' : 'unknown',
      liveDescendants: livesUnder(last, row.pid, row.pgid),
      receipt: null,
    };
    const exact = receipts.find((r) => r.pid === facts.pid);
    facts.receipt = exact ?? null;
    return { ...facts, ...classifyCandidate(facts, settings) };
  });

  return {
    supported: true,
    platform,
    samples: snapshots.length,
    intervalMs: settings.intervalMs,
    malformedRows: last.malformed,
    truncated,
    candidates,
  };
}
