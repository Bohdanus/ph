/**
 * Read-only capacity and retention report for a fleet of Git worktrees on one
 * machine (PEWORK-1442).
 *
 * WHAT IT IS FOR
 * --------------
 * A Mac data volume filled up while hundreds of task worktrees sat under one
 * directory. The question that matters when that happens is not "what can I
 * delete" but "what is provably safe to delete, what must be kept, and what is
 * unknown". This module answers it for one worktree at a time and never acts:
 * it opens no write handle, takes no Git lock and removes nothing. Removal is
 * left to `scripts/dispose-worktree.mjs`, which archives before it deletes.
 *
 * THE RULE
 * --------
 * A worktree is `disposable` only when EVERY check passes. Any reason at all,
 * and any check that could not be made, makes it `preserve`. There is no
 * "probably". The classifier is pure and table-tested; the collector only
 * gathers the facts it reads.
 *
 * WHAT THE BYTE NUMBERS MEAN
 * --------------------------
 * Only known scratch directories at the top of a worktree are measured, with
 * `du -sk`, and a symlink is reported as a link and never followed. `du`
 * counts allocated blocks per directory, so APFS clones and hard links shared
 * between worktrees are counted once per copy: totals are an upper bound.
 * Tracked source files are not measured. The report says so in `uncertainty`.
 */

import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync, statfsSync } from 'node:fs';
import path, { basename, dirname, join, resolve } from 'node:path';

import { probeOperationMarkers } from './git-operation-marker-status.mjs';
import { listWorktrees } from './worktree-inventory/git.mjs';

/** Top-level ignored entries that are regenerable scratch, never source of truth. */
export const KNOWN_SCRATCH = Object.freeze([
  'node_modules',
  '.vite',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
  'blob-report',
]);

/** Below this age since the last Git activity a worktree is treated as in use. */
export const ACTIVE_WINDOW_MS = 4 * 60 * 60 * 1000;

/** Every reason code `classifyWorktree` can return, so callers can enumerate them. */
export const PRESERVE_REASONS = Object.freeze([
  'main-checkout',
  'foreign-root',
  'dangling-gitdir',
  'detached-head',
  'locked',
  'operation-in-progress',
  'operation-unknown',
  'unmerged-paths',
  'staged-changes',
  'unstaged-changes',
  'untracked-files',
  'hidden-index-flags',
  'ignored-unrecognised',
  'status-unreadable',
  'public-containment-unknown',
  'not-in-public-main',
  'landed-local-main-only',
  'active-process',
  'process-unknown',
  'recent-activity',
  'activity-unknown',
]);

const MAX_BUFFER = 64 * 1024 * 1024;

/** Variables that would point Git at some other repository than the one being asked about. */
const GIT_REDIRECTION_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

function cleanEnvironment(extra) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...extra };
  for (const name of GIT_REDIRECTION_VARIABLES) delete env[name];
  return env;
}

function runCommand(file, args, { cwd, timeoutMs = 20_000, env = {} } = {}) {
  return new Promise((resolveRun) => {
    execFile(
      file,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: MAX_BUFFER, env: cleanEnvironment(env) },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
        resolveRun({
          ok: !error,
          code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          timedOut: Boolean(error?.killed),
        });
      }
    );
  });
}

/** Run Git read-only: never refresh or lock the index. */
function git(cwd, args, options) {
  return runCommand('git', ['--no-optional-locks', ...args], { cwd, ...options });
}

/* -------------------------------------------------------------------- paths */

/**
 * The one native spelling of an existing path, or null when it cannot be resolved. Git reports long, forward-slash
 * paths on Windows while the file system APIs may hand out 8.3 short names (`RUNNER~1`); only `realpathSync.native`
 * expands those, so every path that is compared goes through here. Links are followed, never compared by spelling.
 */
export function canonicalPath(target, { realpath = realpathSync.native, pathApi = path } = {}) {
  try {
    return pathApi.resolve(realpath(pathApi.resolve(target)));
  } catch {
    return null;
  }
}

/** Is `child` the directory `root` or below it? A sibling that merely shares a name prefix is not. */
export function isSameOrInside(child, root, pathApi = path) {
  return child === root || child.startsWith(root + pathApi.sep);
}

/* ------------------------------------------------------------------ parsers */

/**
 * Parse `git status --porcelain=v1 -z`. Returns counts by kind, or null when the
 * text is not a well-formed porcelain stream.
 */
export function parsePorcelainStatus(text) {
  if (typeof text !== 'string') return null;
  const counts = { staged: 0, stagedOnly: 0, unstaged: 0, untracked: 0, unmerged: 0 };
  const fields = text.split('\0');
  if (fields.at(-1) === '') fields.pop();
  const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length < 4 || field[2] !== ' ') return null;
    const x = field[0];
    const y = field[1];
    if (x === '!' && y === '!') continue;
    if (x === '?' && y === '?') {
      counts.untracked += 1;
      continue;
    }
    if (UNMERGED.has(x + y)) counts.unmerged += 1;
    else {
      if (x !== ' ') counts.staged += 1;
      if (y !== ' ') counts.unstaged += 1;
      if (x !== ' ' && y === ' ') counts.stagedOnly += 1;
    }
    // A rename or copy carries its source path as the next NUL field.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1;
  }
  return counts;
}

/**
 * Parse `git ls-files -v -z`. A lowercase tag is assume-unchanged, `S` is
 * skip-worktree: both hide a working-tree change from `git status`.
 */
export function parseIndexFlags(text) {
  if (typeof text !== 'string') return null;
  let hidden = 0;
  for (const entry of text.split('\0')) {
    if (entry === '') continue;
    if (entry.length < 3 || entry[1] !== ' ') return null;
    const tag = entry[0];
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) hidden += 1;
  }
  return hidden;
}

/** Top-level names from `git ls-files --others --ignored --directory -z`. */
export function parseIgnoredTopLevel(text) {
  if (typeof text !== 'string') return null;
  const names = new Set();
  for (const entry of text.split('\0')) {
    if (entry === '') continue;
    names.add(entry.replace(/\/+$/, '').split('/')[0]);
  }
  return [...names].sort();
}

/**
 * Parse `lsof -d cwd -Fn`: the working directory of every process. Each process
 * block is `p<pid>`, then `fcwd`, then `n<path>`.
 */
export function parseLsofCwd(text) {
  if (typeof text !== 'string') return null;
  const paths = [];
  let inCwd = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('f')) inCwd = line === 'fcwd';
    else if (line.startsWith('n') && inCwd) paths.push(line.slice(1));
  }
  return paths;
}

/* --------------------------------------------------------------- classifier */

/**
 * Turn one worktree's facts into a decision. Pure.
 *
 * @param {object} facts see `collectFacts`; every field is optional and a missing
 *   or `null` field means "could not be established", which never reads as safe.
 * @returns {{ class: 'disposable' | 'preserve', reasons: string[] }}
 */
export function classifyWorktree(facts) {
  const reasons = [];
  const add = (reason) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const f = facts ?? {};

  // The main checkout is never a candidate, so nothing else about it is worth reporting.
  if (f.primary === true) return { class: 'preserve', reasons: ['main-checkout'] };
  if (f.foreign !== false) add('foreign-root');
  if (f.dangling !== false) add('dangling-gitdir');
  if (f.detached !== false) add('detached-head');
  if (f.locked !== false) add('locked');

  if (f.operations === 'present') add('operation-in-progress');
  else if (f.operations !== 'absent') add('operation-unknown');

  const s = f.status;
  const counted = (name) => Number.isInteger(s?.[name]) && s[name] >= 0;
  if (!['staged', 'stagedOnly', 'unstaged', 'untracked', 'unmerged'].every(counted)) add('status-unreadable');
  else {
    if (s.unmerged > 0) add('unmerged-paths');
    if (s.staged > 0) add('staged-changes');
    if (s.unstaged > 0) add('unstaged-changes');
    if (s.untracked > 0) add('untracked-files');
  }

  if (!Number.isInteger(f.hiddenFlags)) add('status-unreadable');
  else if (f.hiddenFlags > 0) add('hidden-index-flags');

  if (!Array.isArray(f.ignoredUnrecognised)) add('status-unreadable');
  else if (f.ignoredUnrecognised.length > 0) add('ignored-unrecognised');

  if (f.publicContained === true) {
    // Published: nothing to add.
  } else if (f.publicContained === false) {
    add(f.privateContained === true ? 'landed-local-main-only' : 'not-in-public-main');
  } else add('public-containment-unknown');

  if (f.process === 'active') add('active-process');
  else if (f.process !== 'clear') add('process-unknown');

  if (!Number.isFinite(f.idleMs)) add('activity-unknown');
  else if (f.idleMs < ACTIVE_WINDOW_MS) add('recent-activity');

  return { class: reasons.length === 0 ? 'disposable' : 'preserve', reasons };
}

/* ---------------------------------------------------------------- collector */

function readGitDir(worktreePath) {
  const dotGit = join(worktreePath, '.git');
  let stats;
  try {
    stats = lstatSync(dotGit);
  } catch {
    return { primary: false, gitDir: null, dangling: true };
  }
  if (stats.isDirectory()) return { primary: true, gitDir: dotGit, dangling: false };
  try {
    const text = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)\s*$/m.exec(text);
    if (!match) return { primary: false, gitDir: null, dangling: true };
    const gitDir = resolve(worktreePath, match[1]);
    statSync(gitDir);
    return { primary: false, gitDir, dangling: false };
  } catch {
    return { primary: false, gitDir: null, dangling: true };
  }
}

function lastActivityMs(gitDir, statFile = statSync) {
  let latest = null;
  for (const name of ['index', join('logs', 'HEAD'), 'ph-activity']) {
    try {
      const mtime = statFile(join(gitDir, name)).mtimeMs;
      if (latest === null || mtime > latest) latest = mtime;
    } catch {
      // A missing file is not evidence of anything.
    }
  }
  return latest;
}

async function containment(cwd, head, ref) {
  const result = await git(cwd, ['merge-base', '--is-ancestor', head, ref]);
  if (result.ok) return true;
  return result.code === 1 ? false : null;
}

async function measureScratch(worktreePath, { deadline, now, run }) {
  const out = { measured: true, bytes: 0, byName: {}, linked: [] };
  for (const name of KNOWN_SCRATCH) {
    const full = join(worktreePath, name);
    let stats;
    try {
      stats = lstatSync(full);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) {
      out.linked.push(name);
      continue;
    }
    if (!stats.isDirectory()) continue;
    if (now() > deadline) {
      out.measured = false;
      continue;
    }
    const result = await run('du', ['-sk', full], { timeoutMs: 60_000 });
    const kib = Number(/^(\d+)\s/.exec(result.stdout)?.[1]);
    if (!result.ok || !Number.isFinite(kib)) {
      out.measured = false;
      continue;
    }
    out.byName[name] = kib * 1024;
    out.bytes += kib * 1024;
  }
  return out;
}

/**
 * Gather every fact `classifyWorktree` reads, for one registered worktree.
 * Every Git call is read-only. A call that fails leaves its fact `null`, which
 * the classifier treats as a reason to preserve.
 */
export async function collectFacts(entry, ctx) {
  const { roots, publicRef, privateRef, cwdPaths, realpath, now, deadline, run } = ctx;
  const worktreePath = entry.path;
  const facts = {
    path: worktreePath,
    branch: entry.branch ?? null,
    head: entry.head ?? null,
    primary: Boolean(entry.primary),
    foreign: null,
    dangling: null,
    detached: entry.detached === true || entry.branch === '(detached)',
    locked: Boolean(entry.locked),
    operations: null,
    ownerRecord: false,
    status: null,
    hiddenFlags: null,
    ignoredUnrecognised: null,
    publicContained: null,
    privateContained: null,
    aheadOfPublic: null,
    process: 'unknown',
    idleMs: null,
    scratch: null,
  };

  // A missing directory resolves to null: it is foreign here and dangling below.
  const real = canonicalPath(worktreePath, { realpath });
  facts.foreign = real === null ? true : !roots.some((root) => isSameOrInside(real, root));

  const location = readGitDir(worktreePath);
  facts.dangling = location.dangling || real === null;
  if (facts.dangling) return facts;
  if (location.primary) facts.primary = true;

  const gitDir = location.gitDir;
  try {
    const probe = probeOperationMarkers(gitDir);
    facts.operations = probe.state === 'present' ? 'present' : probe.state === 'absent' ? 'absent' : 'unknown';
  } catch {
    facts.operations = 'unknown';
  }
  try {
    statSync(join(gitDir, 'ph-owner.json'));
    facts.ownerRecord = true;
  } catch {
    facts.ownerRecord = false;
  }

  const activity = lastActivityMs(gitDir);
  facts.idleMs = activity === null ? null : Math.max(0, now() - activity);

  if (Array.isArray(cwdPaths)) {
    facts.process = cwdPaths.some((p) => isSameOrInside(p, real)) ? 'active' : 'clear';
  }

  if (!facts.primary) {
    const status = await git(worktreePath, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=normal',
      '--ignore-submodules=none',
    ]);
    facts.status = status.ok ? parsePorcelainStatus(status.stdout) : null;
    const flags = await git(worktreePath, ['ls-files', '-v', '-z']);
    facts.hiddenFlags = flags.ok ? parseIndexFlags(flags.stdout) : null;
    const ignored = await git(worktreePath, [
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '-z',
    ]);
    const names = ignored.ok ? parseIgnoredTopLevel(ignored.stdout) : null;
    // A known scratch name only counts as scratch when it is a directory or a link; an ignored FILE called
    // `dist` is something else and is left for a person to look at.
    const isScratch = (n) => {
      if (!KNOWN_SCRATCH.includes(n)) return false;
      try {
        const kind = lstatSync(join(worktreePath, n));
        return kind.isDirectory() || kind.isSymbolicLink();
      } catch {
        return false;
      }
    };
    facts.ignoredUnrecognised = names === null ? null : names.filter((n) => !isScratch(n));
    if (entry.head) {
      facts.publicContained = await containment(worktreePath, entry.head, publicRef);
      facts.privateContained = await containment(worktreePath, entry.head, privateRef);
      if (facts.publicContained === false) {
        const ahead = await git(worktreePath, ['rev-list', '--count', `${publicRef}..${entry.head}`]);
        facts.aheadOfPublic = ahead.ok ? Number(ahead.stdout.trim()) : null;
      }
    }
  }

  facts.scratch = await measureScratch(worktreePath, { deadline, now, run });
  return facts;
}

/**
 * Free and total bytes and inodes of the volume holding `path`. A file system that reports no inodes at all
 * (Windows) does not count them: both inode figures are then null, which is unavailable rather than exhausted.
 */
export function readVolume(path, statfs = statfsSync) {
  try {
    const s = statfs(path);
    const block = Number(s.bsize);
    const countsInodes = Number(s.files) > 0;
    return {
      path,
      totalBytes: Number(s.blocks) * block,
      freeBytes: Number(s.bavail) * block,
      files: countsInodes ? Number(s.files) : null,
      filesFree: countsInodes ? Number(s.ffree) : null,
    };
  } catch (error) {
    return { path, error: String(error?.message ?? error).split('\n')[0] };
  }
}

/** The directory that holds most registered worktrees: the fleet root. */
export function inferFleetRoot(paths) {
  const tally = new Map();
  for (const p of paths) tally.set(dirname(p), (tally.get(dirname(p)) ?? 0) + 1);
  let best = null;
  for (const [dir, count] of tally) if (best === null || count > best[1]) best = [dir, count];
  return best === null ? null : best[0];
}

/** Aggregate classified records into the report the card asks for. Pure. */
export function summarizeFleet(records, { volume = null, budget = null, generatedAt = null } = {}) {
  const byClass = { disposable: { count: 0, bytes: 0 }, preserve: { count: 0, bytes: 0 } };
  const reasonCounts = {};
  const producers = new Map();
  let unmeasured = 0;
  for (const record of records) {
    const bucket = byClass[record.class];
    bucket.count += 1;
    bucket.bytes += record.scratch?.bytes ?? 0;
    if (record.scratch && record.scratch.measured === false) unmeasured += 1;
    if (!record.scratch) unmeasured += 1;
    for (const reason of record.reasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    for (const [name, bytes] of Object.entries(record.scratch?.byName ?? {})) {
      const row = producers.get(name) ?? { name, worktrees: 0, bytes: 0 };
      row.worktrees += 1;
      row.bytes += bytes;
      producers.set(name, row);
    }
  }
  return {
    generatedAt,
    volume,
    worktrees: records.length,
    unmeasured,
    byClass,
    reasonCounts,
    topProducers: [...producers.values()].sort((a, b) => b.bytes - a.bytes),
    budget,
    uncertainty: [
      'Bytes come from du -sk of known scratch directories only; tracked source files are not measured.',
      'du counts allocated blocks per directory, so APFS clones and hard links shared between worktrees are counted once per copy: totals are an upper bound.',
      'Symlinked scratch directories are reported as linked and not followed.',
      'A worktree whose process, activity, status or containment could not be read is preserved, never disposable.',
      'This report removes nothing. Disposal belongs to scripts/dispose-worktree.mjs.',
    ],
  };
}

async function lsofCwdPaths(run) {
  const result = await run('lsof', ['-d', 'cwd', '-Fn'], { timeoutMs: 30_000 });
  // lsof exits 1 when it cannot read some other user's process, which is expected. A timeout, a kill or an
  // overflowing buffer leaves a partial listing, and a partial listing must not read as "nobody is there".
  if (result.timedOut || result.code === null || (!result.ok && result.code !== 1)) return null;
  if (!result.ok && result.stdout === '') return null;
  return parseLsofCwd(result.stdout);
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

/**
 * Build the whole report for the repository at `cwd`.
 *
 * @param {object} options
 * @param {string} options.cwd any directory inside the repository
 * @param {number} [options.budgetMs] stop measuring bytes after this long
 * @param {number} [options.concurrency]
 * @param {string[]} [options.roots] fleet roots; defaults to the busiest parent directory
 * @param {Array<{path: string}>} [options.worktrees] test seam: skip `git worktree list`
 * @param {string[] | null} [options.cwdPaths] test seam: skip `lsof`
 * @param {(path: string) => string} [options.realpath] test seam: how a path is canonicalised
 */
export async function buildFleetReport({
  cwd,
  budgetMs = 180_000,
  concurrency = 4,
  roots = null,
  worktrees = null,
  cwdPaths,
  publicRef = 'refs/remotes/origin/main',
  privateRef = 'refs/heads/main',
  now = Date.now,
  run = runCommand,
  statfs = statfsSync,
  realpath = realpathSync.native,
  limit = null,
} = {}) {
  const started = now();
  let roster = worktrees;
  if (roster === null) roster = listWorktrees(cwd);
  roster = roster.map((w, index) => ({ ...w, primary: index === 0 }));
  const fleetRoots = (roots ?? [inferFleetRoot(roster.filter((w) => !w.primary).map((w) => w.path))])
    .filter(Boolean)
    .map((r) => canonicalPath(r, { realpath }) ?? resolve(r));

  // Each working directory is kept as listed and as canonicalised: either one inside a worktree marks it active.
  const listed = cwdPaths === undefined ? await lsofCwdPaths(run) : cwdPaths;
  const processes = Array.isArray(listed)
    ? listed.flatMap((p) => [resolve(p), canonicalPath(p, { realpath })]).filter(Boolean)
    : null;
  const selected = limit === null ? roster : roster.slice(0, limit);
  const deadline = started + budgetMs;
  const ctx = { roots: fleetRoots, publicRef, privateRef, cwdPaths: processes, realpath, now, deadline, run };

  const facts = await pool(selected, concurrency, (entry) => collectFacts(entry, ctx));
  const records = facts.map((f) => ({ ...f, ...classifyWorktree(f), name: basename(f.path) }));
  const summary = summarizeFleet(records, {
    volume: readVolume(cwd, statfs),
    budget: { ms: budgetMs, exhausted: now() > deadline, elapsedMs: now() - started },
    generatedAt: new Date(now()).toISOString(),
  });
  summary.roots = fleetRoots;
  const outside = new Map();
  for (const r of records) {
    if (r.foreign !== true) continue;
    const dir = canonicalPath(dirname(r.path), { realpath }) ?? resolve(dirname(r.path));
    outside.set(dir, (outside.get(dir) ?? 0) + 1);
  }
  summary.otherRoots = [...outside.entries()]
    .map(([dir, count]) => ({ dir, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);
  summary.registered = roster.length;
  summary.inspected = selected.length;
  return { summary, records };
}
