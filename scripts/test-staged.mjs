#!/usr/bin/env node
/**
 * `npm run test:staged`: run the tests related to the staged files.
 *
 * The shell pipeline this replaces took its exit status from the last command, so a failed `git diff` looked like an empty
 * one, and it needed `xargs`, which native Windows does not have.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { isEntryPoint } from './lib/entrypoint.mjs';

export const VITEST_ENTRY = 'node_modules/vitest/vitest.mjs';
/** Windows caps a command line at 32767 characters; a selection near that size is most of the suite anyway. */
export const MAX_PATH_CHARS = 30_000;
const DIFF_ARGS = ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'];

/** The paths of `git diff --name-only -z` output. Every record ends in NUL, so anything else was cut short. */
export function parseInventory(output) {
  if (output === '') return [];
  if (!output.endsWith('\0')) throw new Error('the staged file list is truncated');
  const files = output.slice(0, -1).split('\0');
  if (files.includes('')) throw new Error('the staged file list is malformed');
  return files;
}

const failure = (result) =>
  result.error?.message ?? (result.signal ? `signal ${result.signal}` : `exit status ${result.status}`);

export function runStagedTests({ cwd = process.cwd(), spawn = spawnSync, log = console.error } = {}) {
  const diff = spawn('git', DIFF_ARGS, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (diff.error || diff.status !== 0) {
    log(`test:staged: cannot list the staged files (${failure(diff)}); no tests were run`);
    return 1;
  }

  let files;
  try {
    files = parseInventory(diff.stdout);
  } catch (error) {
    log(`test:staged: ${error.message}; no tests were run`);
    return 1;
  }
  if (files.length === 0) {
    log('test:staged: no staged files, nothing to run');
    return 0;
  }

  // A path starting with a dash would be read as an option.
  const paths = files.map((file) => (file.startsWith('-') ? `./${file}` : file));
  // Each argument costs a separator and, on Windows, possibly two quotes.
  const length = paths.reduce((total, file) => total + file.length + 3, 0);
  if (length > MAX_PATH_CHARS) {
    log(`test:staged: ${files.length} staged files do not fit one command line; run \`npm test\` instead`);
    return 1;
  }

  const run = spawn(process.execPath, [path.join(cwd, VITEST_ENTRY), 'related', '--run', ...paths], {
    cwd,
    stdio: 'inherit',
  });
  if (run.error || run.status !== 0) {
    log(`test:staged: Vitest failed (${failure(run)})`);
    return run.status || 1;
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) process.exitCode = runStagedTests();
