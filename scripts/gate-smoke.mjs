#!/usr/bin/env node
/**
 * The smoke tests of the publication gate. The manifest lives here: a pass stamp and a publication proof are
 * bound to the tree, so changing the manifest invalidates them without a separate hash.
 *
 * Two Vitest runs, because `-t` applies to a whole process: the whole files first, then the selected tests.
 * The exit status alone is not trusted. A file that ran nothing or a renamed title would exit 0, so the JSON
 * report is judged against the manifest (`judgeSmoke`). Full coverage stays with hosted CI.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { isEntryPoint } from './lib/entrypoint.mjs';

/** Every test in these files. `posixOnly`: the file skips its tests on Windows. */
export const SMOKE_FILES = [
  { file: 'scripts/__tests__/push-gate-stamp.test.mjs' },
  { file: 'scripts/__tests__/publication-graph.review.test.mjs', posixOnly: true },
  { file: 'src/contexts/__tests__/autosave-storage.test.ts' },
  { file: 'src/contexts/__tests__/durable-compositor.refusal.test.ts' },
  { file: 'src/engine/workspace/__tests__/workspace-store.test.ts' },
  { file: 'src/engine/memory/__tests__/architecture-workspace-memory-ledger-authority.test.ts' },
];

/** Selected tests of these files: exact `titles`, or every test under `describe`. */
export const SMOKE_SELECTED = [
  {
    file: 'scripts/__tests__/publication-batch.test.mjs',
    posixOnly: true,
    titles: [
      'happy path: one gate start, one update per remote, both confirmed',
      'a failing gate changes nothing',
      'a concurrent request of the same clone is BUSY and starts no second gate',
      'a refused mirror leg is PARTIAL, and a restart sends only that leg with the gate count still one',
      'a different candidate cannot overwrite unresolved proof',
      'a direct push to main of one remote is refused before any gate, by name, by URL or with a made-up batch',
    ],
  },
  {
    file: 'scripts/__tests__/main-landing-blocked-recovery.test.mjs',
    describe: 'continuity and classification (pure)',
  },
  {
    file: 'src/contexts/__tests__/architecture-history-overlap.test.tsx',
    titles: [
      'one Undo whose draw is refused, with nothing overlapping, rolls back to C',
      'serial Undos: the first is accepted, the second is refused, and rollback lands on the accepted B',
      'B parked before paint, A accepted, then B completes late: A stays and B paints nothing',
      'a document replaced while B is parked: B completes late and touches nothing of the new document',
      'a refused navigation holds the durable consumers (status unavailable) instead of claiming the rollback is verified',
    ],
  },
  {
    file: 'src/contexts/__tests__/AutoSaveContext.real-store-navigation.test.tsx',
    titles: [
      'the Undo is parked before its pixels are accepted: nothing about B is encoded or written, and the refusal leaves C',
      'the Undo is parked, then accepted: B is stored without another edit once the navigation has settled',
    ],
  },
  {
    file: 'src/contexts/__tests__/StoreContext.dispatch-safety.test.tsx',
    titles: [
      'appends the entry once and reports the failure instead of dispatching twice',
      'refuses a runtime presentation that moves logical state instead of applying it',
    ],
  },
];

const slashes = (path) => path.replaceAll('\\', '/');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The `-t` pattern for a selected group, or null for a group of whole files. */
export function testNamePattern(group) {
  const names = group.flatMap((entry) => [...(entry.titles ?? []), ...(entry.describe ? [entry.describe] : [])]);
  return names.length === 0 ? null : names.map(escapeRegExp).join('|');
}

/**
 * What a Vitest JSON report fails to prove about `group`; empty means it proves all of it. Tests `-t` filtered
 * out are reported as skipped and matter only when the manifest names them. On Windows the `posixOnly` files
 * may skip, but their listed titles must still be there.
 */
export function judgeSmoke(report, group, { platform = process.platform, root } = {}) {
  if (!Array.isArray(report?.testResults)) return ['the report has no test results'];
  const problems = [];
  const base = slashes(root).replace(/\/$/, '');
  for (const { file, titles = [], describe, posixOnly } of group) {
    const result = report.testResults.find((entry) => slashes(entry.name) === `${base}/${file}`);
    if (!result) {
      problems.push(`${file}: not in the report`);
      continue;
    }
    const tests = result.assertionResults;
    const skipsAllowed = posixOnly === true && platform === 'win32';
    const accepted = (test) => test.status === 'passed' || (skipsAllowed && test.status === 'skipped');
    const failed = tests.filter((test) => test.status === 'failed');
    for (const test of failed) problems.push(`${file}: failed: ${test.title}`);
    if (result.status === 'failed' && failed.length === 0) problems.push(`${file}: the file failed`);
    if (!skipsAllowed && !tests.some((test) => test.status === 'passed')) problems.push(`${file}: nothing passed`);
    // A whole-file entry proves every test: a stray `.only` or `.skip` must not pass on the others.
    if (titles.length === 0 && describe === undefined && !tests.every(accepted)) {
      problems.push(`${file}: every test must run and pass`);
    }
    for (const title of titles) {
      const found = tests.filter((test) => test.title === title);
      if (found.length !== 1 || !accepted(found[0])) {
        const statuses = found.map((test) => test.status).join(', ') || 'absent';
        problems.push(`${file}: "${title}" must pass exactly once (${statuses})`);
      }
    }
    if (describe !== undefined) {
      const selected = tests.filter((test) => test.ancestorTitles.includes(describe));
      if (selected.length === 0 || !selected.every(accepted)) {
        problems.push(`${file}: every test under "${describe}" must run and pass`);
      }
    }
  }
  return problems;
}

/** Runs one group in one Vitest process; returns the problems. */
function runGroup(group, { root, env, vitest, write }) {
  const missing = group.filter(({ file }) => !existsSync(join(root, file)));
  if (missing.length > 0) return missing.map(({ file }) => `${file}: the manifest names a missing file`);
  const scratch = mkdtempSync(join(tmpdir(), 'ph-gate-smoke-'));
  try {
    const reportFile = join(scratch, 'report.json');
    const pattern = testNamePattern(group);
    const args = [
      vitest,
      '--run',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${reportFile}`,
      ...(pattern === null ? [] : ['-t', pattern]),
      ...group.map(({ file }) => file),
    ];
    const { status, signal, error } = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
    if (status !== 0) return [`Vitest failed (${error?.message ?? signal ?? `exit ${status}`})`];
    let report;
    try {
      report = JSON.parse(readFileSync(reportFile, 'utf8'));
    } catch (cause) {
      return [`the Vitest report is unreadable: ${cause.message}`];
    }
    if (process.platform === 'win32' && group.some((entry) => entry.posixOnly)) {
      write('gate smoke: the publication tests are POSIX only and did not run on Windows.');
    }
    return judgeSmoke(report, group, { root });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function runSmoke({ root = dirname(import.meta.dirname), env = process.env } = {}) {
  const write = (line) => process.stderr.write(`${line}\n`);
  const require = createRequire(import.meta.url);
  const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  for (const group of [SMOKE_FILES, SMOKE_SELECTED]) {
    const problems = runGroup(group, { root, env, vitest, write });
    if (problems.length > 0) {
      for (const problem of problems) write(`gate smoke: ${problem}`);
      return 1;
    }
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = runSmoke();
