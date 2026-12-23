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
 * `git branch --no-merged` appears in no other script here, so that decision is currently only
 * ever made by remembering.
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
import { execFileSync, spawnSync } from 'node:child_process';

import { isEntryPoint } from './lib/entrypoint.mjs';
const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

const pad = (value, width) => String(value).padEnd(width);

/**
 * Branches whose tip `base` does not contain, with no worktree holding them.
 *
 * `--no-merged` is the definition of unmerged: git itself decides, so this cannot drift from
 * `git branch --merged` the way a merge-base comparison written by hand would.
 *
 * A branch WITH a worktree is excluded, because `worktree-inventory.mjs` already reports it with
 * an action attached, and printing it here too would be two homes for one branch.
 */
export function collectOrphanBranches({ cwd, base = 'main' } = {}) {
  const root = cwd ?? process.cwd();
  // Prefer a local branch for short names. Git otherwise prefers a same-named
  // tag, which can silently turn a real orphan into an apparently merged one.
  const localRef = 'refs/heads/' + base;
  const lookup = base.startsWith('refs/')
    ? null
    : spawnSync('git', ['show-ref', '--verify', '--quiet', localRef], { cwd: root });
  if (lookup && (lookup.error || lookup.signal || ![0, 1].includes(lookup.status))) {
    throw new Error('Could not inspect local base reference');
  }
  const baseCommit = git(
    ['rev-parse', '--verify', '--end-of-options', (lookup?.status === 0 ? localRef : base) + '^{commit}'],
    root
  ).trim();
  const merged = new Set();
  for (const line of git(['worktree', 'list', '--porcelain'], root).split('\n')) {
    if (!line.startsWith('branch refs/heads/')) continue;
    merged.add(line.slice('branch refs/heads/'.length).trim());
  }

  const listing = git(
    ['branch', '--no-merged', baseCommit, '--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)'],
    root
  )
    .split('\n')
    .filter(Boolean);

  const rows = [];
  for (const line of listing) {
    const [ref, tip, date] = line.split('\t');
    if (!ref?.startsWith('refs/heads/')) continue;
    const name = ref.slice('refs/heads/'.length);
    if (!name || merged.has(name)) continue;
    rows.push(describeBranch(root, { name, tip, date, base, baseCommit }));
  }
  // Unknown results first, then conflicts, because a branch nobody can merge differs from a branch
  // nobody has looked at; then how far behind, because that is the cost of looking late.
  rows.sort((a, b) => {
    if (a.conflicts < 0 !== b.conflicts < 0) return a.conflicts < 0 ? -1 : 1;
    return b.conflicts - a.conflicts || b.behind - a.behind || (a.name < b.name ? -1 : 1);
  });
  return rows;
}

/**
 * Count distinct unmerged index paths from Git's NUL-delimited output.
 * A conflicted result without paths is unknown, including failures for which
 * Git also returns status 1. Never interpret diagnostic prose as a clean merge.
 */
export function parseMergeTreeResult(status, output) {
  if ((status !== 0 && status !== 1) || !Buffer.isBuffer(output) || output.at(-1) !== 0) return -1;
  const firstEnd = output.indexOf(0);
  if (firstEnd < 0) return -1;
  const tree = output.subarray(0, firstEnd).toString('ascii');
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree)) return -1;
  const paths = new Set();
  for (let start = firstEnd + 1; start < output.length;) {
    const end = output.indexOf(0, start);
    if (end <= start) return -1;
    // Keep distinct byte sequences distinct even for non-UTF-8 Git paths.
    paths.add(output.subarray(start, end).toString('hex'));
    start = end + 1;
  }
  if (status === 0) return paths.size === 0 ? 0 : -1;
  return paths.size || -1;
}

function describeBranch(root, { name, tip, date, base, baseCommit }) {
  const behind = count(root, ['rev-list', '--count', `${tip}..${baseCommit}`]);
  const ahead = count(root, ['rev-list', '--count', `${baseCommit}..${tip}`]);
  return {
    name,
    base,
    lastCommit: (date ?? '').slice(0, 10),
    behind,
    ahead,
    conflicts: conflicts(root, tip, baseCommit),
  };
}

function conflicts(root, name, base) {
  const result = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', base, name], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.signal) return -1;
  return parseMergeTreeResult(result.status, result.stdout);
}

function count(root, args) {
  return Number(git(args, root).trim() || 0);
}

export function report(rows, { base = 'main', total = rows.length } = {}) {
  if (total === 0) return `orphan-branches: none. Every branch \`${base}\` does not contain has a worktree.`;
  const lines = [
    `orphan-branches — ${total} branch(es) \`${base}\` does not contain, with no worktree holding them.`,
    `Behind is how far \`${base}\` has moved; ahead is how many commits it lacks; conflicts counts unmerged paths (? = unknown).`,
    '',
  ];
  if (rows.length === 0) lines.push('  No branches shown.');
  for (const r of rows) {
    const conflicts = r.conflicts < 0 ? '?' : String(r.conflicts);
    lines.push(
      `  ${pad(r.name, 46)} ${pad(conflicts, 4)} conflicts  ${pad(r.behind, 6)} behind  ` +
        `${pad(r.ahead, 4)} ahead  last commit ${r.lastCommit}`
    );
  }
  lines.push('');
  lines.push(
    '  Nothing here is retired by this command. Read `docs/ORCHESTRATION.md#landing` before landing or disposing one.'
  );
  return lines.join('\n');
}

export function main(argv, { cwd = process.cwd() } = {}) {
  const base = valueOf(argv, '--base') ?? 'main';
  const limits = argv.filter((arg) => arg === '--limit' || arg.startsWith('--limit='));
  const max = valueOf(argv, '--limit');
  if (
    limits.length > 1 ||
    limits.some((arg) => arg !== '--limit') ||
    (limits.length && (max === null || !/^(0|[1-9]\d*)$/.test(max) || Number(max) > 10_000))
  ) {
    throw new Error('--limit must be an integer from 0 to 10000');
  }
  const rows = collectOrphanBranches({ cwd, base });
  const json = argv.includes('--json');
  const shown = max !== null ? rows.slice(0, Number(max)) : rows;
  const payload = json
    ? { base, count: rows.length, branches: shown }
    : `${report(shown, { base, total: rows.length })}\n\n  ${rows.length} total.`;
  process.stdout.write(`${json ? JSON.stringify(payload) : payload}\n`);
  return 0;
}

function valueOf(argv, flag) {
  const at = argv.indexOf(flag);
  return at === -1 ? null : (argv[at + 1] ?? null);
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`orphan-branches: could not read this repository — ${err.message}\n`);
    process.exit(1);
  }
}
