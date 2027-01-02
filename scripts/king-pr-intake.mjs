#!/usr/bin/env node
import { closeSync, openSync, readSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { MAX_CARD_REPORT_INPUT_BYTES } from './lib/king-card-size.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { classifyOpenPullRequests } from './lib/king-pr-intake.mjs';
import { handoffCardsSql, handoffSql, planPullRequestHandoff, PULL_REQUEST_FIELDS } from './lib/king-pr-handoff.mjs';
import {
  chooseNextWork,
  formatReviewQueue,
  projectReviewQueue,
  QUEUE_PULL_REQUEST_FIELDS,
} from './lib/king-pr-queue.mjs';

export const USAGE = `Usage: node scripts/king-pr-intake.mjs SNAPSHOT.json|-
       node scripts/king-pr-intake.mjs --cards-sql [PEWORK-123,...]
       node scripts/king-pr-intake.mjs --handoff AGENT_UUID INPUT.json|-
       node scripts/king-pr-intake.mjs --queue INPUT.json|- [--json|--full]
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
assertions, not authenticated by this tool.
Handoff (PEWORK-1534) plans tickets from the same report and prints the SQL;
it runs nothing. --cards-sql prints the read-only card query, adding the parent
codes your leads name. INPUT is {acquiredAt, originTip, mirrorTip,
pullRequests, pullRequestLimit, cards, cardTotal, evidence}: pullRequests from
gh pr list -R Bohdanus/ph --state open --limit N --json
${PULL_REQUEST_FIELDS}
cards and cardTotal from the query; see lib/king-pr-handoff.mjs. A truncated,
incomplete or older than 30 minutes input plans nothing and exits 3.
Queue (PEWORK-2250) puts each open PR in one lane: needs-repair, needs-review,
ready-handoff, publish-ready, ci-waiting, unknown, blocked-draft or
superseded-delivered. The two handoff lanes grant no permission.
The text is a bounded summary; --full ends it with every row, --json has one row per PR.
It lists pull requests only, not small changes published locally without one.
Read-only. INPUT is the --handoff input with pullRequests fields
${QUEUE_PULL_REQUEST_FIELDS}
and per-PR handoff, review, finding, ci, blocked and priority facts in
evidence; see lib/king-pr-queue.mjs. It also needs evidenceInventoryComplete:
true and one evidence row per open PR with a coverage record of the exact read,
'no-handoff' included; a PR without one is unknown, not waiting for nothing.
Optional demand: {implementations, freeAgents, lastLane, consecutive,
rootUnstaffed} adds the next-work advice.
A PR without a handoff fact is never actionable. Incomplete input exits 3.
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
  if (argv[0] === '--cards-sql' && argv.length <= 2) {
    try {
      io.stdout.write(handoffCardsSql(argv[1] ? argv[1].split(',') : []) + '\n');
      return 0;
    } catch {
      io.stderr.write(USAGE);
      return 2;
    }
  }
  if (argv[0] === '--handoff' && argv.length === 3) {
    try {
      const plan = planPullRequestHandoff(JSON.parse(io.readInput(argv[2])), { now: io.now?.() });
      const actions = plan.actions.map((action) => ({ ...action, sql: handoffSql(action, argv[1]) }));
      io.stdout.write(JSON.stringify({ ...plan, actions }, null, 2) + '\n');
      return plan.status === 'planned' ? 0 : 3;
    } catch {
      io.stderr.write('Invalid or oversized PR handoff input, or invalid agent id.\n');
      return 2;
    }
  }
  if (
    argv[0] === '--queue' &&
    argv[1] &&
    (argv.length === 2 || (argv.length === 3 && /^--(json|full)$/.test(argv[2])))
  ) {
    try {
      const input = JSON.parse(io.readInput(argv[1]));
      const report = projectReviewQueue(input, { now: io.now?.() });
      if (input.demand) {
        report.next = chooseNextWork({
          ...input.demand,
          reviews: report.rows,
          inventoryComplete: report.inventoryComplete,
          unlistedPossible: report.unlistedPullRequestsPossible,
        });
      }
      const text =
        argv[2] === '--json'
          ? JSON.stringify(report, null, 2)
          : formatReviewQueue(report, { full: argv[2] === '--full' });
      io.stdout.write(text + '\n');
      return report.inventoryComplete ? 0 : 3;
    } catch {
      io.stderr.write('Invalid or oversized PR queue input.\n');
      return 2;
    }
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
