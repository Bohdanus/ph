#!/usr/bin/env node
/**
 * Review dossier S0, command line (PEWORK-230). Read-only Git facts about one pair of commits; see
 * `scripts/lib/review-dossier.mjs` for what is and is not claimed.
 *
 *   node scripts/review-dossier.mjs --repo <path> --base <full-id> --candidate <full-id> --out <new-dir>
 *        [--scope <scope.json>] [--timeout-ms <n>] [--max-output-bytes <n>]
 *
 * Writes `manifest.json` (everything, exact) and `summary.json` (at most 8 KiB) into `--out`, which
 * must not exist or must be empty, and prints the summary. Exit status: 0 complete, 3 hold (read the
 * summary), 2 a mistake in the call.
 */

import { readFileSync } from 'node:fs';
import { DossierInputError, writeDossierRun } from './lib/review-dossier.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';

const VALUE_OPTIONS = new Set([
  '--repo',
  '--base',
  '--candidate',
  '--out',
  '--scope',
  '--timeout-ms',
  '--max-output-bytes',
]);

/** @param {string[]} argv */
export function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    if (!VALUE_OPTIONS.has(name)) throw new DossierInputError(`unknown option ${JSON.stringify(name)}`);
    const value = argv[index + 1];
    if (value === undefined) throw new DossierInputError(`${name} needs a value`);
    if (values.has(name)) throw new DossierInputError(`${name} was given twice`);
    values.set(name, value);
  }
  for (const required of ['--repo', '--base', '--candidate', '--out']) {
    if (!values.has(required)) throw new DossierInputError(`${required} is required`);
  }
  const number = (name) => {
    if (!values.has(name)) return undefined;
    const parsed = Number(values.get(name));
    if (!Number.isInteger(parsed) || parsed <= 0) throw new DossierInputError(`${name} must be a positive integer`);
    return parsed;
  };
  let scope = null;
  if (values.has('--scope')) {
    try {
      scope = JSON.parse(readFileSync(values.get('--scope'), 'utf8'));
    } catch (error) {
      throw new DossierInputError(`--scope must name a readable JSON file: ${error.message}`);
    }
  }
  return {
    repo: values.get('--repo'),
    base: values.get('--base'),
    candidate: values.get('--candidate'),
    out: values.get('--out'),
    scope,
    timeoutMs: number('--timeout-ms'),
    maxOutputBytes: number('--max-output-bytes'),
  };
}

/** @param {string[]} argv */
export function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const options = parseArgs(argv);
    const { summary } = writeDossierRun(options.out, options);
    io.stdout.write(`${JSON.stringify(summary)}\n`);
    return summary.status === 'complete' ? 0 : 3;
  } catch (error) {
    if (!(error instanceof DossierInputError)) throw error;
    io.stderr.write(`review-dossier: ${error.message}\n`);
    return 2;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = main(process.argv.slice(2));
