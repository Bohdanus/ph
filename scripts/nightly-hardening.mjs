#!/usr/bin/env node
/**
 * PEWORK-288 (VERIFY-NH1): bounded nightly hardening runner, MANUAL entry point.
 *
 *   node scripts/nightly-hardening.mjs plan   [--sha <40hex>] [--findings file.json] [--budget 60]
 *   node scripts/nightly-hardening.mjs run    --manual [same options] [--timeout-min 30]   (1 to 240 minutes)
 *   node scripts/nightly-hardening.mjs status
 *
 * `plan` is the default and changes nothing. `run` executes the plan's read-only test commands through
 * `scripts/ph-heavy.mjs` (the one exclusive heavy slot per machine) and writes a receipt under
 * `.kilo/nightly/<sha>/`. It never pushes, never edits source, never repairs a finding, never touches the
 * production database and launches nothing paid. It refuses to run unless the checkout is exactly the pinned SHA
 * with a clean tree. Scheduling is a separate step (docs/NIGHTLY-HARDENING.md): this file has no timer.
 */
import { execFileSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { DEFAULT_BUDGET_MINUTES, openFindingsAfter, planNight } from './lib/nightly-hardening/plan.mjs';
import {
  QUARANTINE_FILE,
  executePlan,
  parseTimeoutMinutes,
  readReceipts,
  runThroughHeavySlot,
} from './lib/nightly-hardening/run.mjs';

export function parseArgs(argv) {
  const out = { command: 'plan', manual: false, budget: DEFAULT_BUDGET_MINUTES, timeoutMin: 30 };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('-')) out.command = rest.shift();
  while (rest.length) {
    const arg = rest.shift();
    const value = () => {
      const v = rest.shift();
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--manual') out.manual = true;
    else if (arg === '--sha') out.sha = value();
    else if (arg === '--findings') out.findings = value();
    else if (arg === '--budget') out.budget = Number(value());
    else if (arg === '--timeout-min') out.timeoutMin = parseTimeoutMinutes(value());
    else if (arg === '--receipts') out.receipts = value();
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!['plan', 'run', 'status'].includes(out.command)) throw new Error(`unknown command: ${out.command}`);
  return out;
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** The checkout must be exactly the pinned SHA and clean: a nightly result for any other tree is not evidence. */
export function checkPinned(cwd, sha) {
  const head = git(cwd, 'rev-parse', 'HEAD');
  if (head !== sha) return { ok: false, reason: `checkout is ${head}, not the pinned ${sha}` };
  if (git(cwd, 'status', '--porcelain') !== '') return { ok: false, reason: 'the working tree is not clean' };
  return { ok: true };
}

export async function main(argv, io = { log: console.log, error: console.error }, env = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.error(String(error.message));
    return 2;
  }
  const cwd = env.cwd ?? process.cwd();
  const receiptRoot = path.resolve(cwd, args.receipts ?? '.kilo/nightly');
  const sha = args.sha ?? git(cwd, 'rev-parse', 'HEAD');
  let findings = [];
  if (args.findings) {
    // A findings file that is missing, is not JSON, or is not a list is a bad argument (exit 2), not a failed night.
    try {
      findings = JSON.parse(await readFile(path.resolve(cwd, args.findings), 'utf8'));
    } catch (error) {
      io.error(`cannot read --findings ${args.findings}: ${String(error.message)}`);
      return 2;
    }
    if (!Array.isArray(findings)) {
      io.error(`--findings ${args.findings} must be a JSON array of findings`);
      return 2;
    }
  }
  const history = await collect(receiptRoot);

  if (args.command === 'status') {
    io.log(
      JSON.stringify(
        {
          sha,
          receipts: history.length,
          openFindings: openFindingsAfter(findings, history).map((f) => f.id),
          quarantined: await access(path.join(receiptRoot, QUARANTINE_FILE)).then(
            () => true,
            () => false
          ),
        },
        null,
        2
      )
    );
    return 0;
  }
  let plan;
  try {
    plan = planNight({ sha, now: new Date(), receipts: history, findings, budgetMinutes: args.budget });
  } catch (error) {
    io.error(String(error.message));
    return 2;
  }
  if (args.command === 'plan' || !args.manual) {
    io.log(JSON.stringify(plan, null, 2));
    if (args.command === 'run') io.error('run needs --manual; nothing was executed');
    return args.command === 'run' ? 2 : 0;
  }
  const pinned = (env.checkPinned ?? checkPinned)(cwd, sha);
  if (!pinned.ok) {
    io.error(`refusing to run: ${pinned.reason}`);
    return 3;
  }
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const receipt = await executePlan(plan, {
      runCommand: env.runCommand ?? runThroughHeavySlot,
      receiptRoot,
      cwd,
      signal: controller.signal,
      perItemTimeoutMs: args.timeoutMin * 60 * 1000,
      host: os.hostname().split('.')[0],
    });
    io.log(JSON.stringify(receipt, null, 2));
    return receipt.outcome === 'complete' && !receipt.failed ? 0 : receipt.outcome === 'duplicate' ? 0 : 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function collect(root) {
  const { readdir } = await import('node:fs/promises');
  let shas = [];
  try {
    shas = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const all = [];
  for (const entry of shas) if (entry.isDirectory()) all.push(...(await readReceipts(path.join(root, entry.name))));
  return all;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
