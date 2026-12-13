#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSourceFile, isTestFile, unfollowedImports, unreachableModules } from './lib/module-reachability.mjs';

/**
 * Prints the production modules under `src` that no import path from the entry reaches (PEWORK-270).
 *
 *   node scripts/report-unreachable-modules.mjs [--entry src/main.tsx] [--json] [--fail-on-unexplained]
 *
 * A report, not a gate: it exits 0 unless `--fail-on-unexplained` is given and a module is neither
 * reachable nor listed in `scripts/unreachable-modules-parked.json` (path -> the ticket that parked
 * it). It reads `git ls-files` and the files themselves and writes nothing. Reachable means
 * imported at runtime from the entry, not that the feature works in the UI.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Expected a value after ${name}.`);
  return value;
};

const entry = option('--entry', 'src/main.tsx');
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const tracked = execFileSync('git', ['ls-files', '-z', '--', 'src'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
})
  .split('\0')
  .filter((file) => file && isSourceFile(file) && !isTestFile(file));
const files = new Map(tracked.map((file) => [file, readFileSync(path.join(root, file), 'utf8')]));

let parked = {};
try {
  parked = JSON.parse(readFileSync(path.join(here, 'unreachable-modules-parked.json'), 'utf8'));
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}

const all = unreachableModules(files, entry).map((row) => ({ ...row, parked: parked[row.file] ?? null }));
const typeOnly = all.filter((row) => row.kind === 'typeOnly');
const rows = all.filter((row) => row.kind !== 'typeOnly');
const warnings = [...files].flatMap(([file, source]) => unfollowedImports(source).map((what) => ({ file, what })));
const unexplained = rows.filter((row) => !row.parked);

if (flag('--json')) {
  console.log(
    JSON.stringify(
      { entry, scanned: files.size, unreachable: rows, typeOnly: typeOnly.map((row) => row.file), warnings },
      null,
      2
    )
  );
} else {
  console.log(
    `${files.size} production modules under src, entry ${entry}: ${rows.length} unreachable, ${unexplained.length} unexplained; ${typeOnly.length} more supply only types.`
  );
  for (const row of rows) {
    const why = row.kind === 'orphan' ? 'no importer' : `only imported by unreachable ${row.importers.join(', ')}`;
    console.log(
      `${row.parked ? 'parked    ' : 'UNEXPLAINED'}  ${row.file}  [${row.kind}] ${why}${row.parked ? `  (${row.parked})` : ''}`
    );
  }
}
if (!flag('--json')) {
  for (const { file, what } of warnings)
    console.warn(`warning: ${file} uses ${what}; its edges are not followed, so what it loads may be listed above.`);
}
if (flag('--fail-on-unexplained') && unexplained.length > 0) process.exit(1);
