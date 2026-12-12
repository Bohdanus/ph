#!/usr/bin/env node
/**
 * PEWORK-273: read a King snapshot (JSON) and print the dispatch-eligibility report. Read-only: it opens no
 * database connection and writes nothing but its own stdout / the file you name. See scripts/lib/dispatch-validator.mjs.
 *
 *   node scripts/king-dispatch-validator.mjs SNAPSHOT.json            # JSON report on stdout
 *   node scripts/king-dispatch-validator.mjs SNAPSHOT.json --csv      # one CSV line per row
 *   node scripts/king-dispatch-validator.mjs SNAPSHOT.json --manifest # eligible codes, in dependency order
 */
import { readFileSync } from 'node:fs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { reportToCsv, validateDispatch } from './lib/dispatch-validator.mjs';

export function run(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr, readText: (path) => readFileSync(path, 'utf8') }
) {
  const [path, flag, ...rest] = argv;
  if (
    !path ||
    path === '--help' ||
    path === '-h' ||
    rest.length > 0 ||
    (flag && !['--csv', '--manifest'].includes(flag))
  ) {
    io.stderr.write('Usage: node scripts/king-dispatch-validator.mjs SNAPSHOT.json [--csv|--manifest]\n');
    return path === '--help' || path === '-h' ? 0 : 2;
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
    report = validateDispatch(snapshot);
  } catch (error) {
    io.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (flag === '--csv') io.stdout.write(reportToCsv(report));
  else if (flag === '--manifest') io.stdout.write(`${report.manifest.join('\n')}${report.manifest.length ? '\n' : ''}`);
  else io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = run();
