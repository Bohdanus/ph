#!/usr/bin/env node
/**
 * PEWORK-293: read a King snapshot (JSON rows with code, state and evidence text or evidenceWords) and report, per
 * row, whether the commit-like words in its evidence are in this repository's history. Read-only: git is limited to
 * rev-parse, cat-file, merge-base and log; no fetch, no card or ref change. See scripts/lib/reconcile-report.mjs.
 *
 *   node scripts/king-reconcile-report.mjs SNAPSHOT.json          # JSON report
 *   node scripts/king-reconcile-report.mjs SNAPSHOT.json --csv    # one line per row
 *
 * Exit status: 0 the report is complete; 2 usage or an unreadable snapshot (nothing printed); 3 the report was printed
 * but is incomplete (a shallow clone, or at least one row `inconclusive`), so do not read missing evidence as absent.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { ALLOWED_GIT_COMMANDS, reconcileRows, reconcileToCsv } from './lib/reconcile-report.mjs';

export const INCOMPLETE_EXIT_CODE = 3;
const USAGE = 'Usage: node scripts/king-reconcile-report.mjs SNAPSHOT.json [--csv]\n';

/** The real git runner: read-only commands only, in the current repository. */
export function realGit(args) {
  if (!ALLOWED_GIT_COMMANDS.has(args[0])) throw new Error(`git command not allowed: ${args[0]}`);
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return { status: result.status ?? 128, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function run(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr, readText: (p) => readFileSync(p, 'utf8'), git: realGit }
) {
  if (argv[0] === '--help' || argv[0] === '-h') {
    io.stderr.write(USAGE);
    return 0;
  }
  const [path, flag, ...rest] = argv;
  if (!path || path.startsWith('-') || rest.length > 0 || (flag !== undefined && flag !== '--csv')) {
    io.stderr.write(USAGE);
    return 2;
  }
  let snapshot;
  try {
    snapshot = JSON.parse(io.readText(path));
  } catch (error) {
    io.stderr.write(`cannot read snapshot: ${error.message}\n`);
    return 2;
  }
  let report;
  try {
    report = reconcileRows(snapshot, io.git);
  } catch (error) {
    io.stderr.write(`${error.message}\n`);
    return 2;
  }
  io.stdout.write(flag === '--csv' ? reconcileToCsv(report) : `${JSON.stringify(report, null, 2)}\n`);
  return report.shallow || report.counts.inconclusive > 0 ? INCOMPLETE_EXIT_CODE : 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = run();
