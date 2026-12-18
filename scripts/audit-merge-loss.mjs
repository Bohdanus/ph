#!/usr/bin/env node
/**
 * Advisory historical merge audit. Compares each parent's changes since the
 * merge base with the committed result. Missing added lines and restored
 * deleted lines are leads for review, not proof of an incorrect resolution.
 * Renames are treated as delete/add. Custom resolutions, formatting and line
 * movement can affect the ranking. Binary and unreadable content is reported
 * as unassessed. No refs, index or working tree are changed.
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { batchBlobs } from './merge-takeover-guard.mjs';

const ZERO = /^0+$/;
const OID = /^[a-f0-9]{40,64}$/;
const MAX_BATCH = 32 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function git(cwd, args, encoding = 'utf8') {
  return execFileSync('git', args, {
    cwd,
    encoding,
    maxBuffer: MAX_BATCH,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

/** Parse a recursive, no-renames raw tree diff. Paths are NUL-delimited. */
export function parseRawDiff(buffer) {
  const records = new Map();
  const parts = splitNul(buffer);
  if (parts.length % 2 !== 0) throw new Error('incomplete raw diff');
  for (let i = 0; i < parts.length; i += 2) {
    const header = parts[i].toString('ascii');
    const match = /^:(\d{6}) (\d{6}) ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) ([AMDT])$/.exec(header);
    if (!match) throw new Error('unexpected raw diff header');
    const path = decoder.decode(parts[i + 1]);
    if (!path || records.has(path)) throw new Error('invalid or duplicate raw diff path');
    records.set(path, {
      before: { mode: match[1], oid: match[3] },
      after: { mode: match[2], oid: match[4] },
    });
  }
  return records;
}

function splitNul(buffer) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] !== 0) continue;
    parts.push(buffer.subarray(start, i));
    start = i + 1;
  }
  if (start !== buffer.length) throw new Error('unterminated raw diff');
  return parts;
}

function rawDiff(cwd, from, to) {
  return parseRawDiff(
    git(cwd, ['diff-tree', '--no-commit-id', '-r', '--raw', '--no-abbrev', '--no-renames', '-z', from, to], null)
  );
}

function lines(buffer) {
  if (!buffer) return new Map();
  if (buffer.includes(0)) return null;
  let text;
  try {
    text = decoder.decode(buffer);
  } catch {
    return null;
  }
  const counts = new Map();
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function difference(a, b) {
  const result = new Map();
  for (const [line, count] of a) {
    const missing = count - (b.get(line) ?? 0);
    if (missing > 0) result.set(line, missing);
  }
  return result;
}

function overlapCount(a, b) {
  let count = 0;
  for (const [line, n] of a) count += Math.min(n, b.get(line) ?? 0);
  return count;
}

/** Compare one changed path using the base, parent and result blobs. */
export function assessPath(base, parent, result) {
  if (!parent && !result) return { missingLines: 0, restoredLines: 0, modeLost: 0 };
  if (!parent && result) return { restoredPath: 1, missingLines: 0, restoredLines: 0, modeLost: 0 };
  if (parent && !result) return { missingPath: 1, missingLines: 0, restoredLines: 0, modeLost: 0 };
  const modeLost = parent.mode !== base?.mode && parent.mode !== result.mode ? 1 : 0;
  const b = lines(base?.data);
  const p = lines(parent.data);
  const r = lines(result.data);
  if (!b || !p || !r) return { unassessed: true, modeLost };
  return {
    missingLines: overlapCount(difference(p, b), difference(p, r)),
    restoredLines: overlapCount(difference(b, p), difference(r, p)),
    modeLost,
  };
}

function parentFindings(cwd, base, parent, merge) {
  const changed = rawDiff(cwd, base, parent);
  const differs = rawDiff(cwd, parent, merge);
  const paths = [...changed].filter(([path]) => differs.has(path));
  const oids = new Set();
  for (const [path, delta] of paths) {
    for (const entry of [delta.before, delta.after, differs.get(path).after]) {
      if (!ZERO.test(entry.oid) && /^(100644|100755)$/.test(entry.mode)) oids.add(entry.oid);
    }
  }
  let blobs;
  try {
    blobs = batchBlobs([...oids], cwd, { maxBytes: MAX_BATCH });
  } catch (error) {
    return {
      findings: [],
      unassessed: paths.map(([path]) => ({ path, reason: 'blob batch unavailable' })),
      error: String(error.message),
    };
  }
  const entry = (value) => {
    if (ZERO.test(value.oid)) return null;
    // Non-regular entries are treated as binary, never decoded as text.
    return { ...value, data: blobs.get(value.oid) ?? Buffer.from([0]) };
  };
  const findings = [];
  const unassessed = [];
  for (const [path, delta] of paths) {
    const result = assessPath(entry(delta.before), entry(delta.after), entry(differs.get(path).after));
    if (result.unassessed) unassessed.push({ path, reason: 'non-text or unsupported blob' });
    const score =
      (result.missingLines ?? 0) +
      (result.restoredLines ?? 0) +
      (result.missingPath ?? 0) +
      (result.restoredPath ?? 0) +
      (result.modeLost ?? 0);
    if (score > 0) findings.push({ path, ...result, score });
  }
  return { findings, unassessed };
}

/** Inspect a single-parent commit separately from merge results. */
export function auditCommit({ cwd = process.cwd(), ref } = {}) {
  if (!ref) throw new Error('commit is required');
  const commit = git(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  const parents = git(cwd, ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ').slice(1);
  if (parents.length !== 1) throw new Error('commit inspection requires exactly one parent');
  const changes = rawDiff(cwd, parents[0], commit);
  const oids = new Set();
  for (const delta of changes.values()) {
    for (const entry of [delta.before, delta.after]) {
      if (!ZERO.test(entry.oid) && /^(100644|100755)$/.test(entry.mode)) oids.add(entry.oid);
    }
  }
  const blobs = batchBlobs([...oids], cwd, { maxBytes: MAX_BATCH });
  const content = (entry) =>
    ZERO.test(entry.oid) ? new Map() : blobs.has(entry.oid) ? lines(blobs.get(entry.oid)) : null;
  const findings = [];
  let unassessed = 0;
  for (const [path, delta] of changes) {
    const before = content(delta.before);
    const after = content(delta.after);
    if (!before || !after) {
      unassessed++;
      continue;
    }
    const removedLines = [...difference(before, after).values()].reduce((sum, n) => sum + n, 0);
    const removedPath = ZERO.test(delta.after.oid) ? 1 : 0;
    if (removedLines || removedPath) findings.push({ path, removedLines, removedPath });
  }
  findings.sort((a, b) => b.removedLines - a.removedLines || a.path.localeCompare(b.path));
  return { commit, parent: parents[0], changedPaths: changes.size, unassessed, findings };
}

/** Scan two-parent merges. Errors and ambiguous bases remain visible. */
export function auditMerges({ cwd = process.cwd(), ref = 'HEAD', since = '2026-10-01', limit } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error('since must be YYYY-MM-DD');
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('limit must be positive');
  const tip = git(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  if (!OID.test(tip)) throw new Error('invalid commit');
  const shallow = git(cwd, ['rev-parse', '--is-shallow-repository']).trim() === 'true';
  // Filter by date without pruning ancestry at an older-dated commit.
  const rows = git(cwd, ['rev-list', '--merges', '--parents', '--since-as-filter=' + since, tip]).trim();
  const merges = rows ? rows.split('\n').map((line) => line.split(' ')) : [];
  const selected = limit === undefined ? merges : merges.slice(0, limit);
  const ranked = [];
  const incomplete = [];
  const ambiguous = [];
  const unassessedPaths = [];
  for (const [merge, ...parents] of selected) {
    try {
      if (parents.length !== 2) throw new Error('not a two-parent merge');
      const bases = git(cwd, ['merge-base', '--all', ...parents])
        .trim()
        .split('\n')
        .filter(Boolean);
      if (!bases.length) throw new Error('missing merge base');
      const compare = (base) => {
        const sides = parents.map((parent) => parentFindings(cwd, base, parent, merge));
        const findings = sides.flatMap((side, index) => side.findings.map((item) => ({ parent: index + 1, ...item })));
        const unknown = sides.flatMap((side, index) => side.unassessed.map((item) => ({ parent: index + 1, ...item })));
        return { base, findings, unknown, error: sides.some((side) => side.error) };
      };
      if (bases.length > 1) {
        // Git may synthesize a virtual base. Show each real-base comparison
        // separately without treating any one of them as the definitive result.
        ambiguous.push({ merge, alternatives: bases.map(compare) });
        incomplete.push({ merge, reason: 'multiple merge bases' });
        continue;
      }
      const { findings, unknown, error } = compare(bases[0]);
      for (const item of unknown) unassessedPaths.push({ merge, ...item });
      if (error) incomplete.push({ merge, reason: 'blob batch unavailable' });
      if (findings.length)
        ranked.push({
          merge,
          score: findings.reduce((n, item) => n + item.score, 0),
          findings,
        });
    } catch (error) {
      incomplete.push({ merge, reason: String(error.message).split('\n')[0] });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.merge.localeCompare(b.merge));
  return {
    tip,
    since,
    shallow,
    total: merges.length,
    scanned: selected.length,
    truncated: selected.length !== merges.length,
    unassessed: unassessedPaths.length,
    unassessedPaths,
    incomplete,
    ambiguous,
    ranked,
  };
}

function main(args) {
  let ref = 'HEAD';
  let since = '2026-10-01';
  let limit;
  let json = false;
  let commit;
  let mergeOptions = false;
  const value = (index) => {
    if (!args[index] || args[index].startsWith('--')) throw new Error('missing argument value');
    return args[index];
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--commit') commit = value(++i);
    else if (args[i] === '--ref') {
      ref = value(++i);
      mergeOptions = true;
    } else if (args[i] === '--since') {
      since = value(++i);
      mergeOptions = true;
    } else if (args[i] === '--limit') {
      limit = Number(value(++i));
      mergeOptions = true;
    } else throw new Error('unknown argument: ' + args[i]);
  }
  if (!ref || !since) throw new Error('missing argument value');
  if (commit !== undefined) {
    if (!commit || mergeOptions) throw new Error('--commit requires a value and cannot be combined with merge options');
    const report = auditCommit({ ref: commit });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return report.unassessed ? 2 : 0;
  }
  const report = auditMerges({ ref, since, limit });
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    process.stdout.write('Advisory merge-loss candidates for ' + report.tip + '\n');
    process.stdout.write(
      JSON.stringify(
        {
          ...report,
          ranked: report.ranked.length,
          incomplete: report.incomplete.length,
          ambiguous: report.ambiguous.length,
          unassessedPaths: undefined,
        },
        null,
        2
      ) + '\n'
    );
    for (const row of report.ranked.slice(0, 50)) {
      process.stdout.write(row.merge + ' score=' + row.score + ' paths=' + row.findings.length + '\n');
    }
  }
  // Partial scans must never be mistaken for complete evidence.
  return report.shallow || report.truncated || report.unassessed || report.incomplete.length ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write('audit-merge-loss: ' + error.message + '\n');
    process.exitCode = 2;
  }
}
