#!/usr/bin/env node
/**
 * Unmerged branches whose worktree is gone.
 *
 * WHY THIS IS NOT THE WORKTREE INVENTORY
 * --------------------------------------
 * Every other instrument in this repository is per-WORKTREE: `worktree-inventory.mjs`
 * enumerates worktrees, `npm run repo:state` reads one worktree's git markers, `npm run
 * dispose` acts on a named one, `npm run swarm --release-merged` acts on one. The thing that
 * actually goes stale is a BRANCH, and a branch is visible for exactly as long as somebody still
 * holds its worktree. The moment that session ends — a chat that dies, an agent that finishes, a
 * worktree that gets disposed — the branch goes dark, keeps its commits, and starts reporting
 * conflicts against a `main` it can no longer be merged into without a human deciding to.
 *
 * No other script here lists the unmerged branches, so that decision is currently only ever made
 * by remembering.
 *
 * MEASURED at `main` b16a8368: 58 unmerged branches, 58 with no worktree, 50 already conflicting
 * with main, a median 460 commits behind, holding 192 commits main does not have. Re-derive with
 * `node scripts/orphan-branches.mjs` and the figures move with main, which is the point.
 *
 * WHAT IT DOES NOT DECIDE. Nothing here lands, rebases, archives or deletes a branch. The report
 * carries the three numbers a decision needs — how far behind, how many conflicts, how many
 * commits main lacks — and a branch is retired by a person or by an agent that has read this.
 * A report that also acted would be a second `dispose` with none of `dispose`'s inventory, locks
 * and board checks, which is exactly the class of tool this repository keeps paying for.
 *
 * EXIT STATUS: 0 when it produced a report, 1 when it could not look. The same rule as
 * `npm run repo:state`, because a report that answered "it could not read the worktree list" with
 * exit 0 is the surface a person trusts most.
 */
import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { isEntryPoint } from './lib/entrypoint.mjs';

const DEFAULT_SCAN_LIMIT = 100;
const DEFAULT_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 5_000;
const MAX_OUTPUT = 16 * 1024 * 1024;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const validHeadRef = (ref) => ref.startsWith('refs/heads/') && ref.length > 11 && !/[\x00-\x20\x7f]/.test(ref);
const pad = (value, width) => String(value).padEnd(width);

function parseWorktrees(output) {
  if (!Buffer.isBuffer(output) || !output.toString('latin1').endsWith('\0\0')) {
    throw new Error('Malformed worktree roster');
  }
  const branches = new Set();
  // Worktree paths are arbitrary filesystem bytes. Only branch names need UTF-8.
  for (const record of output.toString('latin1').slice(0, -2).split('\0\0')) {
    const fields = record.split('\0');
    if (!fields[0]?.startsWith('worktree ') || fields[0].length === 9) throw new Error('Malformed worktree roster');
    const refs = fields.filter((f) => f.startsWith('branch '));
    const detached = fields.includes('detached');
    const bare = fields.includes('bare');
    const heads = fields.filter((f) => f.startsWith('HEAD '));
    if (
      (!bare && (heads.length !== 1 || !OID.test(heads[0].slice(5)))) ||
      fields.slice(1).some((f) => !/^(HEAD |branch |detached$|bare$|locked(?: |$)|prunable(?: |$))/.test(f))
    ) {
      throw new Error('Malformed worktree roster');
    }
    if (refs.length > 1 || Number(refs.length > 0) + Number(detached) + Number(bare) !== 1) {
      throw new Error('Ambiguous worktree roster');
    }
    if (refs.length) {
      const bytes = Buffer.from(refs[0].slice(7), 'latin1');
      if (!isUtf8(bytes)) throw new Error('Malformed worktree branch');
      const ref = bytes.toString('utf8');
      if (!validHeadRef(ref)) throw new Error('Malformed worktree branch');
      branches.add(ref);
    }
  }
  return branches;
}

function parseRoster(output, held) {
  if (!Buffer.isBuffer(output) || !isUtf8(output)) throw new Error('Malformed branch roster');
  const raw = output.toString();
  if (raw && !raw.endsWith('\n')) throw new Error('Truncated branch roster');
  const seen = new Set();
  const candidates = [];
  for (const line of raw ? raw.slice(0, -1).split('\n') : []) {
    const fields = line.split('\t');
    const [ref, tip, date] = fields;
    if (
      fields.length !== 3 ||
      !validHeadRef(ref) ||
      !OID.test(tip) ||
      !/^\d{4}-\d\d-\d\dT/.test(date) ||
      seen.has(ref)
    ) {
      throw new Error('Malformed branch roster');
    }
    seen.add(ref);
    if (!held.has(ref)) candidates.push({ name: ref.slice(11), tip, date });
  }
  // Git's output order may be affected by configuration. Pin our own order for partial scans.
  return candidates.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Enumerate pinned candidates first, then inspect a bounded, deterministic prefix.
 * Git may write merge-tree objects to the object database. No ref, index or
 * worktree is changed. The roster is a point-in-time observation, not a lock.
 * A negative detail means unknown. The injected runner and clock support
 * deterministic failure and deadline tests.
 */
export function scanOrphanBranches({
  cwd,
  base = 'main',
  limit = null,
  scanLimit = DEFAULT_SCAN_LIMIT,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  run = spawnSync,
  now = () => performance.now(),
} = {}) {
  if (
    !Number.isSafeInteger(scanLimit) ||
    scanLimit < 0 ||
    scanLimit > 1000 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120_000 ||
    (limit !== null && (!Number.isSafeInteger(limit) || limit < 0 || limit > 10_000))
  ) {
    throw new Error('Invalid scan limits');
  }
  const root = cwd ?? process.cwd();
  const deadline = now() + timeoutMs;
  const invoke = (args) => {
    const remaining = Math.floor(deadline - now());
    if (remaining < 1) return null;
    return run('git', args, {
      cwd: root,
      encoding: 'buffer',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_OUTPUT,
      timeout: Math.min(COMMAND_TIMEOUT_MS, remaining),
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
  };
  const requireOutput = (args) => {
    const r = invoke(args);
    if (!r || r.error || r.signal || r.status !== 0 || !Buffer.isBuffer(r.stdout)) {
      throw new Error('Could not read repository roster or base');
    }
    return r.stdout;
  };
  let baseRef = base;
  if (!base.startsWith('refs/')) {
    const lookup = invoke(['show-ref', '--verify', '--quiet', 'refs/heads/' + base]);
    if (!lookup || lookup.error || lookup.signal || ![0, 1].includes(lookup.status)) {
      throw new Error('Could not inspect local base reference');
    }
    if (lookup.status === 0) baseRef = 'refs/heads/' + base;
  }
  const baseCommit = requireOutput(['rev-parse', '--verify', '--end-of-options', baseRef + '^{commit}'])
    .toString()
    .trim();
  if (!OID.test(baseCommit)) throw new Error('Malformed base commit');
  const held = parseWorktrees(requireOutput(['worktree', 'list', '--porcelain', '-z']));
  const candidates = parseRoster(
    // for-each-ref, not `git branch`: in a detached worktree `git branch` also prints a "(HEAD detached ...)" row.
    requireOutput([
      'for-each-ref',
      '--no-merged=' + baseCommit,
      '--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)',
      'refs/heads/',
    ]),
    held
  );
  const count = (args) => {
    const r = invoke(args);
    if (!r || r.error || r.signal || r.status !== 0 || !Buffer.isBuffer(r.stdout)) return -1;
    const value = r.stdout.toString('latin1').trim();
    if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) return -1;
    return Number(value);
  };
  const conflicts = (tip) => {
    const r = invoke(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', baseCommit, tip]);
    if (!r || r.error || r.signal || (Buffer.isBuffer(r.stderr) && r.stderr.length)) return -1;
    return parseMergeTreeResult(r.status, r.stdout);
  };
  const rows = [];
  const cap = limit === 0 ? 0 : scanLimit;
  for (const { name, tip, date } of candidates) {
    if (rows.length >= cap || now() >= deadline) break;
    rows.push({
      name,
      base,
      tip,
      lastCommit: date.slice(0, 10),
      behind: count(['rev-list', '--count', tip + '..' + baseCommit]),
      ahead: count(['rev-list', '--count', baseCommit + '..' + tip]),
      conflicts: conflicts(tip),
    });
  }
  const unknown = rows.filter((r) => r.behind < 0 || r.ahead < 0 || r.conflicts < 0).length;
  rows.sort((a, b) => {
    const au = a.behind < 0 || a.ahead < 0 || a.conflicts < 0;
    const bu = b.behind < 0 || b.ahead < 0 || b.conflicts < 0;
    if (au !== bu) return au ? -1 : 1;
    return b.conflicts - a.conflicts || b.behind - a.behind || (a.name < b.name ? -1 : 1);
  });
  const inspected = rows.length;
  const incomplete = inspected < candidates.length || unknown > 0;
  const stopReason =
    inspected < candidates.length
      ? limit === 0
        ? 'limit-zero'
        : now() >= deadline
          ? 'deadline'
          : 'scan-limit'
      : unknown
        ? 'unknown-results'
        : null;
  return {
    base,
    baseCommit,
    count: candidates.length,
    total: candidates.length,
    scanLimit,
    timeoutMs,
    inspected,
    unknown,
    incomplete,
    stopReason,
    ranking: inspected < candidates.length ? 'inspected-only' : unknown ? 'unknown-first' : 'complete',
    branches: limit === null ? rows : rows.slice(0, limit),
  };
}

// Legacy array callers cannot see scan metadata. Refuse a truncated roster
// rather than silently returning an incomplete list.
export function collectOrphanBranches(options = {}) {
  const scan = scanOrphanBranches({ ...options, limit: null });
  if (scan.inspected < scan.count) {
    throw new Error('Incomplete orphan scan; use scanOrphanBranches for partial results');
  }
  return scan.branches;
}

/**
 * Count distinct unmerged paths from Git's NUL-delimited output.
 * A conflicted result without paths is unknown.
 */
export function parseMergeTreeResult(status, output) {
  if ((status !== 0 && status !== 1) || !Buffer.isBuffer(output) || output.at(-1) !== 0) return -1;
  const firstEnd = output.indexOf(0);
  if (firstEnd < 0) return -1;
  const tree = output.subarray(0, firstEnd).toString('latin1');
  if (!OID.test(tree)) return -1;
  const paths = new Set();
  for (let start = firstEnd + 1; start < output.length;) {
    const end = output.indexOf(0, start);
    if (end <= start) return -1;
    paths.add(output.subarray(start, end).toString('hex'));
    start = end + 1;
  }
  if (status === 0) return paths.size === 0 ? 0 : -1;
  return paths.size || -1;
}

export function report(rows, { base = 'main', total = rows.length, scan } = {}) {
  if (total === 0) return 'orphan-branches: none. Every branch not contained by ' + base + ' has a worktree.';
  const lines = [
    'orphan-branches — ' + total + ' branch(es) ' + base + ' does not contain, with no worktree holding them.',
    'Behind is how far the base has moved; ahead is how many commits it lacks; ? = unknown.',
  ];
  if (scan && scan.incomplete) {
    lines.push(
      'Incomplete scan: ' +
        scan.inspected +
        '/' +
        total +
        ' inspected, ' +
        scan.unknown +
        ' unknown (' +
        scan.stopReason +
        (scan.inspected < total ? '). Ranking covers inspected branches only.' : '). Unknown details are ranked first.')
    );
  }
  lines.push('');
  if (rows.length === 0) lines.push('  No branches shown.');
  for (const r of rows) {
    const value = (n) => (n < 0 ? '?' : String(n));
    lines.push(
      '  ' +
        pad(r.name, 46) +
        ' ' +
        pad(value(r.conflicts), 4) +
        ' conflicts  ' +
        pad(value(r.behind), 6) +
        ' behind  ' +
        pad(value(r.ahead), 4) +
        ' ahead  last commit ' +
        r.lastCommit
    );
  }
  lines.push(
    '',
    '  Nothing here is retired by this command. Read docs/ORCHESTRATION.md#landing before landing or disposing one.'
  );
  return lines.join('\n');
}

function integerOption(argv, flag, max, min = 0) {
  const occurrences = argv.filter((arg) => arg === flag || arg.startsWith(flag + '='));
  if (!occurrences.length) return null;
  const at = argv.indexOf(flag);
  const value = at < 0 ? null : argv[at + 1];
  if (
    occurrences.length !== 1 ||
    value === null ||
    !/^(0|[1-9]\d*)$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < min ||
    Number(value) > max
  ) {
    throw new Error(flag + ' must be an integer from ' + min + ' to ' + max);
  }
  return Number(value);
}

export function main(argv, { cwd = process.cwd() } = {}) {
  const baseAt = argv.indexOf('--base');
  const base = baseAt < 0 ? 'main' : argv[baseAt + 1];
  if (!base || base.startsWith('--')) throw new Error('--base requires a reference');
  const limit = integerOption(argv, '--limit', 10_000);
  const scanLimit = integerOption(argv, '--scan-limit', 1000) ?? DEFAULT_SCAN_LIMIT;
  const timeoutMs = integerOption(argv, '--timeout-ms', 120_000, 1) ?? DEFAULT_TIMEOUT_MS;
  const scan = scanOrphanBranches({ cwd, base, limit, scanLimit, timeoutMs });
  const json = argv.includes('--json');
  const payload = json
    ? scan
    : report(scan.branches, { base, total: scan.count, scan }) + '\n\n  ' + scan.count + ' total.';
  process.stdout.write((json ? JSON.stringify(payload) : payload) + '\n');
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write('orphan-branches: could not read this repository — ' + err.message + '\n');
    process.exit(1);
  }
}
