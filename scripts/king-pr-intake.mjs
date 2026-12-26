#!/usr/bin/env node
import { closeSync, openSync, readSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { MAX_CARD_REPORT_INPUT_BYTES } from './lib/king-card-size.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { classifyOpenPullRequests } from './lib/king-pr-intake.mjs';

export const USAGE = `Usage: node scripts/king-pr-intake.mjs SNAPSHOT.json|-
Read-only PR recovery report; does not contact GitHub, King, or Git.
Input: authorized bohdanus/ph snapshot, optional immutable repositoryId,
prInventoryComplete, kingInventoryComplete, mappingInventoryComplete,
originTip and mirrorTip (separately pinned exact main SHAs), prs, cards,
mappings, evidence. See lib/king-pr-intake.mjs for normalized fields.
For each exact candidate SHA use the existing reconcile-report classifyCandidate
against each pinned tip separately, with shallow/missing access handled as
inconclusive. For on-branch-only include checkedTip; never infer absence
from missing objects. Evidence must record observedHeadSha and exact receipt
pins, scope/ownership/CI receipts; title or branch text is not proof.
No automatic ticket creation. Existing child mappings suppress new leads;
an actionable-unowned-lead recommends a deduped ticket to the authorized owner,
not permission to implement or merge. An actionable-draft-review-lead is review\nand qualification only (reviewLead, not lead); draft readiness is not granted.\nRefresh head and custody before acting.
Exit 0 report produced with complete inventory and paired refs; 2 invalid or
oversized input; 3 incomplete access or unpaired/missing refs (report printed).
A needs-evidence disposition is not proof of no work. All inputs are caller
assertions, not authenticated by this tool. Live acquisition is PEWORK-1534.
`;

function readInput(path) {
  const fd = path === '-' ? 0 : openSync(path, 'r');
  const buffer = Buffer.alloc(MAX_CARD_REPORT_INPUT_BYTES + 1);
  let length = 0;
  try {
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
  } finally {
    if (fd !== 0) closeSync(fd);
  }
  if (length > MAX_CARD_REPORT_INPUT_BYTES) throw new RangeError('Input exceeds the report limit.');
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
}

export function run(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr, readInput }) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    io.stdout.write(USAGE);
    return 0;
  }
  if (argv.length !== 1 || !argv[0] || (argv[0].startsWith('-') && argv[0] !== '-')) {
    io.stderr.write(USAGE);
    return 2;
  }
  try {
    const report = classifyOpenPullRequests(JSON.parse(io.readInput(argv[0])));
    io.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return report.inventoryComplete && report.refsPaired ? 0 : 3;
  } catch {
    io.stderr.write('Invalid or oversized PR inventory snapshot.\n');
    return 2;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = run();
