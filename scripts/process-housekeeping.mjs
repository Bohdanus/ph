#!/usr/bin/env node
/**
 * Read-only check for runaway Node processes that might belong to an abandoned
 * test run (PEWORK-1438). It never sends a signal.
 *
 * Run it at a task boundary, after a timeout, or about hourly in a long session. It
 * samples the process table a few times, lists Node processes that stayed busy, and
 * for each one says whether the evidence proves an abandoned PH test process or only
 * justifies a report. See docs/MACHINERY-RISKS.md for the runbook, including the one
 * manual step a person may take on a single proven pid.
 *
 * @example node scripts/process-housekeeping.mjs
 * @example node scripts/process-housekeeping.mjs --json > candidates.json
 * @example node scripts/process-housekeeping.mjs --receipt receipts.json
 * @example node scripts/process-housekeeping.mjs --revalidate candidates.json --pid 4242
 */

import { readFileSync } from 'node:fs';

import { DEFAULTS, inspectProcesses, readReceipts, revalidateCandidate } from './lib/process-candidates.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';

export function parseArgs(argv) {
  const options = {
    json: false,
    receipt: null,
    revalidate: null,
    pid: null,
    samples: DEFAULTS.samples,
    intervalMs: DEFAULTS.intervalMs,
  };
  const integer = (name, value, min) => {
    if (!/^\d+$/.test(String(value ?? '')) || Number(value) < min)
      throw new Error(`${name} needs an integer of at least ${min}`);
    return Number(value);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const value = () => (eq === -1 ? argv[++i] : arg.slice(eq + 1));
    if (flag === '--json') options.json = true;
    else if (flag === '--receipt') options.receipt = value();
    else if (flag === '--revalidate') options.revalidate = value();
    else if (flag === '--pid') options.pid = integer(flag, value(), 2);
    else if (flag === '--samples') options.samples = integer(flag, value(), 2);
    else if (flag === '--interval-ms') options.intervalMs = integer(flag, value(), 1);
    else throw new Error(`unknown argument ${arg}`);
  }
  if (options.revalidate !== null && (typeof options.revalidate !== 'string' || options.revalidate === '')) {
    throw new Error('--revalidate needs the file written by an earlier --json run');
  }
  if (options.revalidate !== null && options.pid === null) throw new Error('--revalidate needs --pid');
  if (options.receipt !== null && (typeof options.receipt !== 'string' || options.receipt === '')) {
    throw new Error('--receipt needs a file');
  }
  return options;
}

export function formatInspection(result) {
  if (!result.supported) return `unsupported on this platform: ${result.reason}\n`;
  if (result.error) return `inspection failed: ${result.error}\n`;
  const lines = [
    `sampled ${result.samples} times, ${result.intervalMs} ms apart; ${result.candidates.length} busy Node process(es)` +
      `${result.truncated ? ' (list truncated)' : ''}${result.malformedRows ? `, ${result.malformedRows} unreadable ps rows` : ''}`,
  ];
  const quiet = result.candidates.filter((c) => c.verdict === 'ignore');
  const shown = result.candidates.filter((c) => c.verdict !== 'ignore');
  if (quiet.length > 0) {
    lines.push(`${quiet.length} busy but not sustained or too young to matter: ${quiet.map((c) => c.pid).join(', ')}`);
  }
  for (const c of shown) {
    lines.push(
      `- pid ${c.pid} ${c.verdict}${c.reasons.length ? ` [${c.reasons.join(', ')}]` : ''}`,
      `    cpu ${(c.cpu.avg * 100).toFixed(0)}% (lowest interval ${(c.cpu.min * 100).toFixed(0)}%), age ${Math.round(c.elapsedSec / 60)} min, parent ${c.ppid} (${c.parent}), group ${c.pgid}, ${c.liveDescendants} live descendant(s)`,
      `    start ${c.startToken ?? 'unavailable'}; cwd ${c.cwd ?? 'unknown'}`,
      `    command ${c.command}${c.launcher.length ? `  (looks like: ${c.launcher.join(', ')})` : ''}`
    );
    if (c.receipt)
      lines.push(
        `    receipt ticket ${c.receipt.ticket ?? '?'} attempt ${c.receipt.attempt ?? '?'} launcher ${c.receipt.launcher ?? '?'}`
      );
  }
  if (result.candidates.some((c) => c.verdict === 'abandoned-owned')) {
    lines.push(
      'A pid marked abandoned-owned still needs --revalidate immediately before any manual signal. Nothing was signalled.'
    );
  } else if (result.candidates.length > 0) {
    lines.push('Report the preserved ones to their owner or an operator; nothing was signalled.');
  }
  return lines.join('\n') + '\n';
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`process-housekeeping: ${error.message}\n`);
    process.exit(2);
  }
  const receipts = options.receipt ? readReceipts(options.receipt) : [];
  const settings = { samples: options.samples, intervalMs: options.intervalMs };

  if (options.revalidate !== null) {
    const saved = JSON.parse(readFileSync(options.revalidate, 'utf8'));
    const recorded =
      (Array.isArray(saved?.candidates) ? saved.candidates : [saved]).find((c) => c?.pid === options.pid) ?? null;
    const fresh = (await inspectProcesses({ options: settings, receipts, onlyPid: options.pid })).candidates[0] ?? null;
    const verdict = revalidateCandidate(recorded, fresh);
    process.stdout.write(
      verdict.ok
        ? `pid ${options.pid}: identity unchanged and still abandoned-owned. A person may now run exactly: kill -TERM ${options.pid}\nNothing was signalled by this command.\n`
        : `pid ${options.pid}: refuse (${verdict.reason}). Do not signal it.\n`
    );
    process.exit(verdict.ok ? 0 : 3);
  }

  const result = await inspectProcesses({ options: settings, receipts });
  process.stdout.write(options.json ? JSON.stringify(result, null, 2) + '\n' : formatInspection(result));
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`process-housekeeping: ${error?.message ?? error}\n`);
    process.exit(1);
  });
}
