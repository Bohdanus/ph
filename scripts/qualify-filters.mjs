#!/usr/bin/env node
/**
 * Filter GPU qualification (PEWORK-1029). Two commands, both ON-DEMAND and LOCAL; nothing in CI or in the
 * publish gate calls them (scripts/__tests__/filter-qualification-ci-isolation.test.mjs pins that).
 *
 *   node scripts/qualify-filters.mjs local   (npm run qualify:filters:local)
 *     On a machine with a hardware GPU, from a CLEAN worktree: runs the qualification specs through
 *     `scripts/e2e-run.mjs --config playwright.filters-gpu.config.ts` (which holds the machine's suite, e2e
 *     and heavy slots, so nothing else heavy runs beside it), reads the JSON report, and writes
 *     qualification/filters/<surfaceDigest>.<machineLabel>.json when every spec passed on a hardware
 *     renderer. It never commits: it prints the `git add` line for a human.
 *     PH_QUALIFY_MACHINE_LABEL names the machine and is REQUIRED (lower-case letters, digits, dashes; e.g.
 *     owner-laptop, gpu-box-1): a label the owner chose, never derived from the hostname, so a public commit
 *     carries nothing about the machine's network name. The run must exit 0, or no receipt is written.
 *     The run tests the app its own web server starts: a PLAYWRIGHT_BASE_URL that is not the same address as
 *     http://127.0.0.1:<PLAYWRIGHT_PORT> is refused before anything runs (PEWORK-1469).
 *
 *   node scripts/qualify-filters.mjs check   (npm run qualify:filters:check)
 *     Pure and quick, and reads COMMITTED objects only: the receipts are the regular-file blobs under
 *     qualification/filters/ in HEAD's tree (a working-tree file that is untracked or modified is listed and
 *     not trusted; a symlink is refused). Provenance comes from the TREE each receipt tested (a tree id survives
 *     a squash that keeps the content): when that tree is here its surface digest must be the one claimed; the
 *     commit, when still here, must point at that tree. A missing object is a note, not a failure. Exit 0 when HEAD's filter GPU file set has a valid hardware receipt; exit 1
 *     otherwise, listing the surface files changed since the newest receipt; exit 2 on an error.
 *
 * See docs/briefs/filter-gpu-qualification.md.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { FILTER_GPU_SURFACE_PATTERNS, patternSelects, readTreeEntries } from './lib/filter-gpu-surface.mjs';
import {
  assembleLocalReceipt,
  checkFilterQualification,
  MAX_RECEIPT_FILES,
  receiptBlobsIn,
} from './lib/filter-qualification-run.mjs';
import {
  FILTER_QUALIFICATION_RESULTS,
  isCiEnvironment,
  machineLabel,
  MAX_RESULTS_BYTES,
  qualificationAppProblem,
} from '../src/engine/verification/filter-qualification.ts';
import {
  MAX_QUALIFICATION_RECEIPT_BYTES,
  QUALIFICATION_RECEIPT_DIR,
} from '../src/engine/verification/gpu-qualification-receipt.ts';

const PREFIX = '[qualify:filters]';
const ROOT = path.resolve(import.meta.dirname, '..');
const LABEL_ENV = 'PH_QUALIFY_MACHINE_LABEL';

const git = (args, root = ROOT) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

/** Paths with any change (staged, unstaged, untracked) in the worktree; ignored files are not listed. */
function changedPaths(root = ROOT) {
  const out = git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root);
  const paths = [];
  const records = out.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.length < 4) continue;
    paths.push(record.slice(3));
    // A rename or copy, staged or not, is followed by a record holding the bare source path. A rename changed the
    // source too; a copy left it as it was.
    const renamed = record[0] === 'R' || record[1] === 'R';
    if (renamed || record[0] === 'C' || record[1] === 'C') {
      i += 1;
      if (renamed && records[i]) paths.push(records[i]);
    }
  }
  return paths;
}

function gitState(root = ROOT) {
  return {
    commit: git(['rev-parse', '--verify', 'HEAD^{commit}'], root).trim(),
    tree: git(['rev-parse', '--verify', 'HEAD^{tree}'], root).trim(),
    clean: changedPaths(root).length === 0,
  };
}

/** More flagged paths than this cannot be proven to match HEAD one by one, so they are refused as a whole. */
const MAX_HIDDEN_FLAGGED = 200;

/**
 * Tracked paths whose index entry hides worktree edits from `git status`: `assume-unchanged` (shown by
 * `ls-files -v` as a lower-case tag) and `skip-worktree` (`S`, or `s` when both are set). `git status` reports
 * nothing for such a path even when its bytes differ from HEAD, so a clean status proves nothing about them.
 */
function hiddenFlaggedPaths(root) {
  const flagged = [];
  for (const record of git(['ls-files', '-v', '-z'], root).split('\0')) {
    if (record.length < 3 || record[1] !== ' ') continue;
    const tag = record[0];
    const lowerCase = tag !== tag.toUpperCase();
    if (lowerCase || tag === 'S') flagged.push({ tag, path: record.slice(2) });
  }
  return flagged;
}

/**
 * The id of the worktree file's RAW bytes at `file` (no clean filters: the run reads the bytes on disk, and a
 * line-ending conversion must not be normalised back onto HEAD's blob), or null when absent / 'non-regular'
 * when not a regular file.
 */
function worktreeOid(root, file) {
  const absolute = path.join(root, file);
  if (!existsSync(absolute)) return null;
  if (!lstatSync(absolute).isFile()) return 'non-regular';
  return git(['hash-object', '--no-filters', '--', file], root).trim();
}

/**
 * Every hidden-flag path with the blob id HEAD records for it and the id of the file actually in the worktree,
 * so a flag that hides a real edit shows as two different ids. Bounded: past `MAX_HIDDEN_FLAGGED` paths it
 * reports the count and reads nothing further.
 */
function hiddenState(root, headEntries) {
  const flagged = hiddenFlaggedPaths(root);
  if (flagged.length > MAX_HIDDEN_FLAGGED) return { tooMany: flagged.length, entries: [] };
  const headOids = new Map();
  const wanted = new Set(flagged.map((entry) => entry.path));
  for (const entry of headEntries) if (wanted.has(entry.path)) headOids.set(entry.path, entry.oid);
  return {
    tooMany: 0,
    entries: flagged
      .map(({ tag, path: file }) => ({
        tag,
        path: file,
        headOid: headOids.get(file) ?? null,
        worktreeOid: worktreeOid(root, file),
      }))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)),
  };
}

const onSurface = (file) => FILTER_GPU_SURFACE_PATTERNS.some((pattern) => patternSelects(pattern, file));

const flagKind = (tag) =>
  tag === 's' ? 'assume-unchanged and skip-worktree' : tag === 'S' ? 'skip-worktree' : 'assume-unchanged';

/**
 * Why a hidden-flag state cannot back a receipt (empty when it can). A flagged qualification-surface path is
 * refused even when its bytes match HEAD, because `git status` cannot tell the run's inputs from HEAD's; any
 * other flagged path is refused only when its raw bytes differ from HEAD's blob. Conservative on purpose, and
 * the false refusals it accepts are: a sparse checkout (skip-worktree paths absent from the worktree), an
 * unchanged symlink or submodule entry, and a file a line-ending setting converts on checkout. Not claimed: a
 * flagged file rewritten during the run and restored before it ends, which endpoint samples cannot see (the same
 * is true of unflagged files, which this command never watched mid-run).
 */
function hiddenProblems(state) {
  if (state.tooMany > 0) {
    return [
      `${state.tooMany} tracked paths carry assume-unchanged or skip-worktree flags (more than ${MAX_HIDDEN_FLAGGED}); the worktree cannot be proven to match HEAD`,
    ];
  }
  const problems = [];
  for (const entry of state.entries) {
    if (onSurface(entry.path)) {
      problems.push(
        `${entry.path}: ${flagKind(entry.tag)} flag on a qualification surface source; git status cannot show whether it changed`
      );
    } else if (entry.worktreeOid !== entry.headOid) {
      problems.push(`${entry.path}: ${flagKind(entry.tag)} flag hides a difference from HEAD`);
    }
  }
  return problems;
}

function machineFacts(label) {
  const cpus = os.cpus();
  return {
    label,
    os: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpu: (cpus[0]?.model ?? 'unknown').trim() || 'unknown',
    logicalCpus: Math.max(1, cpus.length),
    memGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
  };
}

/** A regular file's text when it is at most `maxBytes` (lstat: a symlink is not followed); else null. */
function readBounded(file, maxBytes) {
  if (!existsSync(file)) return null;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > maxBytes) return null;
  return readFileSync(file, 'utf8');
}

/** A committed blob's text when it is at most `maxBytes`; else null. Sized before it is read. */
function readBlob(oid, maxBytes, root = ROOT) {
  const size = Number(git(['cat-file', '-s', oid], root).trim());
  if (!Number.isSafeInteger(size) || size > maxBytes) return null;
  return execFileSync('git', ['cat-file', 'blob', oid], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: maxBytes + 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** Runs the qualification specs in `root`; replaceable so a test can stand in for the hardware run. */
function defaultRunQualification({ root, env }) {
  return spawnSync(
    process.execPath,
    ['scripts/e2e-run.mjs', '--verbose', '--config', 'playwright.filters-gpu.config.ts'],
    { cwd: root, env, stdio: 'inherit', windowsHide: true }
  );
}

export function local({ root = ROOT, env = process.env, runQualification = defaultRunQualification } = {}) {
  if (isCiEnvironment(env)) {
    console.error(`${PREFIX} refused: qualification is a local hardware run; CI has no GPU`);
    return 2;
  }
  const given = env[LABEL_ENV];
  const label = typeof given === 'string' ? machineLabel(given) : null;
  if (label === null) {
    console.error(
      `${PREFIX} refused: set ${LABEL_ENV} to a name for this machine (lower-case letters, digits and dashes, 1-40; e.g. owner-laptop)` +
        (given === undefined ? '' : `; ${JSON.stringify(given)} is not one`)
    );
    return 2;
  }
  const appProblem = qualificationAppProblem(env);
  if (appProblem !== null) {
    console.error(`${PREFIX} refused: ${appProblem}; a receipt must describe the tests of this checkout`);
    return 2;
  }
  const before = gitState(root);
  if (!before.clean) {
    console.error(
      `${PREFIX} refused: the worktree has changes; a receipt must describe a commit. Commit or move them first:`
    );
    for (const p of changedPaths(root).slice(0, 20)) console.error(`  ${p}`);
    return 2;
  }
  const hiddenBefore = hiddenState(root, readTreeEntries(before.commit, { cwd: root }));
  const hiddenBeforeProblems = hiddenProblems(hiddenBefore);
  if (hiddenBeforeProblems.length > 0) {
    console.error(
      `${PREFIX} refused: the index hides worktree state from git status, so a clean status does not prove the run tests a commit:`
    );
    for (const problem of hiddenBeforeProblems.slice(0, 20)) console.error(`  ${problem}`);
    console.error(
      '  (clear the flag with `git update-index --no-assume-unchanged` / `--no-skip-worktree` after checking the file)'
    );
    return 2;
  }
  const resultsFile = path.join(root, FILTER_QUALIFICATION_RESULTS);
  rmSync(resultsFile, { force: true });
  const ranAt = new Date().toISOString();
  console.log(`${PREFIX} machine ${label}, commit ${before.commit.slice(0, 12)}; running the qualification specs`);
  const run = runQualification({ root, env });
  console.log(`${PREFIX} the run exited ${run.status ?? run.signal}`);
  const after = gitState(root);
  const headEntries = readTreeEntries(after.commit, { cwd: root });
  // The same hidden-flag probe after the run: a flag set, cleared or moved, or a flagged file rewritten, while
  // the specs ran means the run's inputs are not the ones that were checked before it.
  const hiddenAfter = hiddenState(root, headEntries);
  const hiddenAfterProblems = hiddenProblems(hiddenAfter);
  if (hiddenAfterProblems.length > 0 || JSON.stringify(hiddenAfter) !== JSON.stringify(hiddenBefore)) {
    console.error(`${PREFIX} NO RECEIPT written:`);
    console.error('  - index flags or flagged file contents changed while the run was in progress');
    for (const problem of hiddenAfterProblems.slice(0, 20)) console.error(`  - ${problem}`);
    return 1;
  }
  const assembled = assembleLocalReceipt({
    resultsText: readBounded(resultsFile, MAX_RESULTS_BYTES),
    git: after,
    gitBefore: before,
    headEntries,
    ranAt,
    machine: machineFacts(label),
    command: 'npm run qualify:filters:local',
    runStatus: run.status,
  });
  if (!assembled.ok) {
    console.error(`${PREFIX} NO RECEIPT written:`);
    for (const reason of assembled.reasons) console.error(`  - ${reason}`);
    return 1;
  }
  const target = path.join(root, assembled.path);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, assembled.text);
  console.log(`${PREFIX} QUALIFIED on ${assembled.receipt.gpu.renderer}`);
  console.log(
    `${PREFIX} wrote ${assembled.path} (report: ${FILTER_QUALIFICATION_RESULTS}, sha256 ${assembled.receipt.resultsDigest})`
  );
  console.log(`${PREFIX} review it, then commit it yourself:`);
  console.log(`  git add ${assembled.path} && git commit -m "Qualify filters on ${label}"`);
  return 0;
}

export function check({ root = ROOT } = {}) {
  const headEntries = readTreeEntries('HEAD', { cwd: root });
  // Committed receipts only: the blobs in HEAD's tree, capped before any is read, each sized before reading.
  const blobs = receiptBlobsIn(headEntries);
  const receiptFiles = blobs.files.slice(0, MAX_RECEIPT_FILES).map((entry) => ({
    name: entry.name,
    text: entry.regular ? readBlob(entry.oid, MAX_QUALIFICATION_RECEIPT_BYTES, root) : null,
    unreadable: entry.regular ? undefined : 'not a regular file (a symlink or a submodule); not read',
  }));
  const treeAt = (commit) => {
    try {
      return readTreeEntries(commit, { cwd: root });
    } catch {
      return null;
    }
  };
  const treeOidAt = (commit) => {
    try {
      return git(['rev-parse', '--verify', '--end-of-options', `${commit}^{tree}`], root).trim();
    } catch {
      return null;
    }
  };
  const changed = changedPaths(root);
  // A surface path an index flag hides from `git status`, or any flagged path whose bytes differ from HEAD, is as
  // dirty as a visible edit: the verdict is for the committed tree, and the workspace may not be that tree.
  const hidden = hiddenState(root, headEntries);
  const hiddenDirty = hidden.entries
    .filter((entry) => onSurface(entry.path) || entry.worktreeOid !== entry.headOid)
    .map((entry) => `${entry.path} (${flagKind(entry.tag)} flag hides its state from git status)`);
  const dirtySurfacePaths = [
    ...changed.filter((p) => onSurface(p)),
    ...hiddenDirty,
    ...(hidden.tooMany > 0 ? [`(${hidden.tooMany} hidden-flag paths; not inspected)`] : []),
  ];
  const uncommittedReceipts = changed.filter((p) => p.startsWith(`${QUALIFICATION_RECEIPT_DIR}/`));
  const result = checkFilterQualification({
    headEntries,
    receiptFiles,
    receiptCount: blobs.files.length,
    treeAt,
    treeOidAt,
    dirtySurfacePaths,
    uncommittedReceipts,
  });
  for (const line of result.lines) console.log(`${PREFIX} ${line}`);
  return result.qualified ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
  const command = process.argv[2];
  try {
    if (command === 'local') process.exitCode = local();
    else if (command === 'check') process.exitCode = check();
    else {
      console.error('Usage: node scripts/qualify-filters.mjs <local|check>');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`${PREFIX} error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
