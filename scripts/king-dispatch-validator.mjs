#!/usr/bin/env node
/**
 * PEWORK-273: read a King snapshot (JSON) and print the dispatch-eligibility report. Read-only: it opens no
 * database connection and writes nothing but its own stdout / the file you name. See scripts/lib/dispatch-validator.mjs.
 *
 *   node scripts/king-dispatch-validator.mjs SNAPSHOT.json            # JSON report on stdout
 *   node scripts/king-dispatch-validator.mjs SNAPSHOT.json --csv      # one CSV line per row
 *   node scripts/king-dispatch-validator.mjs SNAPSHOT.json --manifest # eligible codes, in dependency order
 *   node scripts/king-dispatch-validator.mjs SNAPSHOT.json --code PEWORK-n # yes/no for one card: exit 0 eligible, 1 not (reasons on stderr), 2 usage
 */
import { readFileSync } from 'node:fs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { checkCode, reportToCsv, validateDispatch } from './lib/dispatch-validator.mjs';

const USAGE = 'Usage: node scripts/king-dispatch-validator.mjs SNAPSHOT.json [--csv | --manifest | --code PEWORK-n]\n';

/** Returns { path, mode, code } or undefined for any usage error. Exactly one output mode; --code takes one value. */
function parseArgs(argv) {
  const [path, ...options] = argv;
  if (!path || path.startsWith('-')) return undefined;
  let mode;
  let code;
  for (let i = 0; i < options.length; i += 1) {
    const option = options[i];
    if (mode !== undefined) return undefined; // a second option or a stray argument after a complete mode
    if (option === '--csv' || option === '--manifest') mode = option;
    else if (option === '--code') {
      code = options[i + 1];
      if (typeof code !== 'string' || code === '' || code.startsWith('-')) return undefined;
      mode = option;
      i += 1;
    } else return undefined;
  }
  return { path, mode, code };
}

export function run(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr, readText: (path) => readFileSync(path, 'utf8') }
) {
  if (argv[0] === '--help' || argv[0] === '-h') {
    io.stderr.write(USAGE);
    return 0;
  }
  const args = parseArgs(argv);
  if (!args) {
    io.stderr.write(USAGE);
    return 2;
  }
  let snapshot;
  try {
    snapshot = JSON.parse(io.readText(args.path));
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
  if (args.mode === '--code') {
    const answer = checkCode(report, args.code);
    const noteLines = answer.notes.map((note) => `  note: ${note}\n`).join('');
    if (answer.eligible) {
      io.stdout.write(`${answer.code} eligible\n${noteLines}`);
      return 0;
    }
    io.stderr.write(
      `${answer.code} not eligible (${answer.lane})\n${answer.reasons.map((r) => `  - ${r}\n`).join('')}`
    );
    return 1;
  }
  if (args.mode === '--csv') io.stdout.write(reportToCsv(report));
  else if (args.mode === '--manifest')
    io.stdout.write(`${report.manifest.join('\n')}${report.manifest.length ? '\n' : ''}`);
  else io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = run();
