#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { COMMANDS, UsageError, runCli } from './lib/review-cli.mjs';
import { MAX_REVIEWERS, planReviewRound } from './lib/review-queue.mjs';

/**
 * `node scripts/review-queue.mjs plan --input rows.json --reviewers a,b,c [--per-reviewer 2] [--exclusive-lanes x,y]`
 * (read-only, unchanged). The controller commands (enqueue, status, run, publish, record-published) live in
 * lib/review-cli.mjs; see docs/REVIEW-CONTROLLER.md.
 *
 * Prints which tickets each reviewer would take this round. `rows.json` is the Review column exported from King as
 * `[{ code, state, owner, lane, reviewEnteredAt, reviewer, reviewUntil, attempts }]`. It is read-only: running the
 * workers needs the claim_review / submit_review SQL functions from docs/REVIEW-QUEUE-PROPOSAL.md, which are not applied yet.
 */
export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, input: null, reviewers: [], perReviewer: 1, exclusiveLanes: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === '--input') options.input = value;
    else if (flag === '--reviewers') options.reviewers = value.split(',').filter(Boolean);
    else if (flag === '--per-reviewer') options.perReviewer = Number(value);
    else if (flag === '--exclusive-lanes') options.exclusiveLanes = value.split(',').filter(Boolean);
    else throw new Error(`unknown option ${flag}`);
  }
  return options;
}

export function main(argv, { read = readFileSync, out = (text) => process.stdout.write(text) } = {}) {
  const options = parseArgs(argv);
  if (options.command !== 'plan') {
    throw new Error(`usage: review-queue.mjs plan --input rows.json --reviewers a,b (1 to ${MAX_REVIEWERS} agents)`);
  }
  if (!options.input) throw new Error('plan needs --input rows.json');
  const rows = JSON.parse(read(options.input, 'utf8'));
  if (!Array.isArray(rows)) throw new Error('--input must hold a JSON array of Review rows');
  const plan = planReviewRound(rows, options.reviewers, {
    perReviewer: options.perReviewer,
    exclusiveLanes: options.exclusiveLanes,
  });
  out(`${JSON.stringify(plan, null, 2)}\n`);
  return plan;
}

if (isEntryPoint(import.meta.url)) {
  const argv = process.argv.slice(2);
  try {
    if (COMMANDS.includes(argv[0])) process.exitCode = await runCli(argv);
    else main(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
