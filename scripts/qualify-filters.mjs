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
} from '../src/engine/verification/filter-qualification.ts';
import {
  MAX_QUALIFICATION_RECEIPT_BYTES,
  QUALIFICATION_RECEIPT_DIR,
} from '../src/engine/verification/gpu-qualification-receipt.ts';

const PREFIX = '[qualify:filters]';
const ROOT = path.resolve(import.meta.dirname, '..');
const LABEL_ENV = 'PH_QUALIFY_MACHINE_LABEL';

const git = (args) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

/** Paths with any change (staged, unstaged, untracked) in the worktree; ignored files are not listed. */
function changedPaths() {
  const out = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const paths = [];
  const records = out.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.length < 4) continue;
    paths.push(record.slice(3));
    if (record[0] === 'R' || record[0] === 'C') i += 1; // the next record is the rename source
  }
  return paths;
}

function gitState() {
  return {
    commit: git(['rev-parse', '--verify', 'HEAD^{commit}']).trim(),
    tree: git(['rev-parse', '--verify', 'HEAD^{tree}']).trim(),
    clean: changedPaths().length === 0,
  };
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
function readBlob(oid, maxBytes) {
  const size = Number(git(['cat-file', '-s', oid]).trim());
  if (!Number.isSafeInteger(size) || size > maxBytes) return null;
  return execFileSync('git', ['cat-file', 'blob', oid], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: maxBytes + 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function local() {
  if (isCiEnvironment(process.env)) {
    console.error(`${PREFIX} refused: qualification is a local hardware run; CI has no GPU`);
    return 2;
  }
  const given = process.env[LABEL_ENV];
  const label = typeof given === 'string' ? machineLabel(given) : null;
  if (label === null) {
    console.error(
      `${PREFIX} refused: set ${LABEL_ENV} to a name for this machine (lower-case letters, digits and dashes, 1-40; e.g. owner-laptop)` +
        (given === undefined ? '' : `; ${JSON.stringify(given)} is not one`)
    );
    return 2;
  }
  const before = gitState();
  if (!before.clean) {
    console.error(
      `${PREFIX} refused: the worktree has changes; a receipt must describe a commit. Commit or move them first:`
    );
    for (const p of changedPaths().slice(0, 20)) console.error(`  ${p}`);
    return 2;
  }
  const resultsFile = path.join(ROOT, FILTER_QUALIFICATION_RESULTS);
  rmSync(resultsFile, { force: true });
  const ranAt = new Date().toISOString();
  console.log(`${PREFIX} machine ${label}, commit ${before.commit.slice(0, 12)}; running the qualification specs`);
  const run = spawnSync(
    process.execPath,
    ['scripts/e2e-run.mjs', '--verbose', '--config', 'playwright.filters-gpu.config.ts'],
    {
      cwd: ROOT,
      env: process.env,
      stdio: 'inherit',
      windowsHide: true,
    }
  );
  console.log(`${PREFIX} the run exited ${run.status ?? run.signal}`);
  const after = gitState();
  const assembled = assembleLocalReceipt({
    resultsText: readBounded(resultsFile, MAX_RESULTS_BYTES),
    git: after,
    gitBefore: before,
    headEntries: readTreeEntries(after.commit, { cwd: ROOT }),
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
  const target = path.join(ROOT, assembled.path);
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

function check() {
  const headEntries = readTreeEntries('HEAD', { cwd: ROOT });
  // Committed receipts only: the blobs in HEAD's tree, capped before any is read, each sized before reading.
  const blobs = receiptBlobsIn(headEntries);
  const receiptFiles = blobs.files.slice(0, MAX_RECEIPT_FILES).map((entry) => ({
    name: entry.name,
    text: entry.regular ? readBlob(entry.oid, MAX_QUALIFICATION_RECEIPT_BYTES) : null,
    unreadable: entry.regular ? undefined : 'not a regular file (a symlink or a submodule); not read',
  }));
  const treeAt = (commit) => {
    try {
      return readTreeEntries(commit, { cwd: ROOT });
    } catch {
      return null;
    }
  };
  const treeOidAt = (commit) => {
    try {
      return git(['rev-parse', '--verify', '--end-of-options', `${commit}^{tree}`]).trim();
    } catch {
      return null;
    }
  };
  const changed = changedPaths();
  const dirtySurfacePaths = changed.filter((p) =>
    FILTER_GPU_SURFACE_PATTERNS.some((pattern) => patternSelects(pattern, p))
  );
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
