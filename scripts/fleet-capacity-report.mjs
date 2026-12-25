#!/usr/bin/env node
/**
 * Read-only worktree fleet capacity report (PEWORK-1442).
 *
 * Prints the volume's free bytes and inodes, every registered worktree
 * classified `disposable` or `preserve` with its reasons, and the scratch
 * directories that take the most space. It removes nothing and writes nothing.
 * Disposal stays with `npm run dispose`, which archives before it removes.
 *
 * @example node scripts/fleet-capacity-report.mjs
 * @example node scripts/fleet-capacity-report.mjs --json --budget-ms 60000
 * @example node scripts/fleet-capacity-report.mjs --limit 40 --concurrency 2
 */

import { buildFleetReport } from './lib/fleet-capacity.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';

const GIB = 1024 ** 3;

export function parseArgs(argv) {
  const options = { json: false, budgetMs: 180_000, concurrency: 4, limit: null, roots: [], top: 15 };
  const number = (name, value, min) => {
    const n = Number(value);
    if (!/^\d+$/.test(String(value ?? '')) || !Number.isSafeInteger(n) || n < min) {
      throw new Error(`${name} needs an integer of at least ${min}`);
    }
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.includes('=')
      ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
      : [arg, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === '--json') options.json = true;
    else if (flag === '--budget-ms') options.budgetMs = number(flag, value(), 1);
    else if (flag === '--concurrency') options.concurrency = number(flag, value(), 1);
    else if (flag === '--limit') options.limit = number(flag, value(), 1);
    else if (flag === '--top') options.top = number(flag, value(), 0);
    else if (flag === '--root') {
      const root = value();
      if (typeof root !== 'string' || root === '') throw new Error('--root needs a directory');
      options.roots.push(root);
    } else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

function gib(bytes) {
  return `${(bytes / GIB).toFixed(2)} GiB`;
}

export function formatReport({ summary, records }, top = 15) {
  const lines = [];
  const v = summary.volume;
  lines.push(
    v?.error
      ? `volume: unreadable (${v.error})`
      : `volume ${v.path}: ${gib(v.freeBytes)} free of ${gib(v.totalBytes)}, ` +
          (v.filesFree === null ? 'inode counts unavailable' : `${v.filesFree} inodes free`)
  );
  lines.push(
    `registered ${summary.registered}, inspected ${summary.inspected}, unmeasured ${summary.unmeasured}` +
      `${summary.budget?.exhausted ? ' (byte budget exhausted)' : ''}`
  );
  for (const key of ['disposable', 'preserve']) {
    const c = summary.byClass[key];
    lines.push(`${key}: ${c.count} worktrees, ${gib(c.bytes)} of known scratch`);
  }
  lines.push('preserved because:');
  for (const [reason, count] of Object.entries(summary.reasonCounts).sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${String(count).padStart(5)}  ${reason}`);
  }
  if (summary.otherRoots?.length) {
    lines.push('worktrees outside the fleet root (preserved):');
    for (const o of summary.otherRoots) lines.push(`  ${String(o.count).padStart(5)}  ${o.dir}`);
  }
  lines.push('top scratch producers:');
  for (const p of summary.topProducers.slice(0, 8))
    lines.push(`  ${gib(p.bytes).padStart(11)}  ${p.name} (${p.worktrees} worktrees)`);
  const biggest = [...records].sort((a, b) => (b.scratch?.bytes ?? 0) - (a.scratch?.bytes ?? 0)).slice(0, top);
  lines.push(`largest ${biggest.length} worktrees:`);
  for (const r of biggest) {
    lines.push(
      `  ${gib(r.scratch?.bytes ?? 0).padStart(11)}  ${r.class.padEnd(10)} ${r.name}${r.reasons.length ? '  [' + r.reasons.join(', ') + ']' : ''}`
    );
  }
  lines.push('uncertainty:');
  for (const u of summary.uncertainty) lines.push(`  - ${u}`);
  return lines.join('\n') + '\n';
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`fleet-capacity-report: ${error.message}\n`);
    process.exit(2);
  }
  const report = await buildFleetReport({
    cwd: process.cwd(),
    budgetMs: options.budgetMs,
    concurrency: options.concurrency,
    limit: options.limit,
    roots: options.roots.length > 0 ? options.roots : null,
  });
  process.stdout.write(options.json ? JSON.stringify(report, null, 2) + '\n' : formatReport(report, options.top));
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`fleet-capacity-report: ${error?.message ?? error}\n`);
    process.exit(1);
  });
}
