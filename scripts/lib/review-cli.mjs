/**
 * Commands of `scripts/review-queue.mjs` beyond the original read-only `plan`:
 *
 *   enqueue  --dir D --spec spec.json [--priority N]       add one packet (spec: code, attempt, candidate, material|materialFile, ...)
 *   status   --dir D                                       counters from the journal (read-only, takes no lock)
 *   run      --dir D --routes kilo:model,openrouter:model  --dry-run | --live  [--concurrency N] [--max-concurrency M] [--canary spec.json]
 *   publish  --dir D --agent UUID --to UUID                print the King look-up and post statements for accepted verdicts
 *   record-published --dir D --id PACKETID --gen N --pemsg PEMSG-n
 *   collect  --code PEWORK-n --out spec.json [--repo R] [--ref main] [--attempt N] [--acceptance-file F]   build a ticket spec from git (no --dir)
 *   enqueue-ticket --dir D --spec ticket.json              legacy optional ticket review: free slots F1-F4 and paid slot P1 from ONE shared packet material
 *   ticket-status --dir D [--expect PEWORK-n=sha,...]   legacy optional 4-free + 1-paid evaluator; not the current review or landing policy
 *   paid-brief --dir D --id P1PACKETID                     print the brief for the independent paid reviewer session
 *   adjudication-brief --dir D --id P1PACKETID             print the brief asking the paid session to rule on the free findings
 *   retry --dir D --id SLOTID                              void a BLOCKED/INCONCLUSIVE free slot so it runs again (a new generation)
 *   submit --dir D --kind paid-verdict|adjudication|import --file answer.json   drop a result in the inbox (the controller is the only journal writer)
 *   ingest --dir D                                         take the inbox into the journal now
 *
 * Exit codes: 0 done, 1 error, 2 usage, 3 the run aborted (a route that does not look free), 4 the run stopped with
 * packets still waiting behind open breakers. `--dry-run` never takes the lock and never calls a model.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { MAX_CONCURRENCY, loadPacket, runController, savePacket } from './review-controller.mjs';
import { ReviewJournal, parseJournal, reduceEvents } from './review-journal.mjs';
import { buildTicketSpec, gitRunner } from './review-builder.mjs';
import { INBOX_KINDS, ingestInbox, submit } from './review-inbox.mjs';
import { SLOTS, buildPacket, renderAdjudicationBrief, renderPaidBrief } from './review-packet.mjs';
import { createPoolReviewer } from './review-pool-adapter.mjs';
import { buildReceipt, metrics, renderKingSql } from './review-publisher.mjs';
import { evaluateAll, overlaps } from './review-ticket.mjs';

export const COMMANDS = [
  'collect',
  'enqueue',
  'enqueue-ticket',
  'status',
  'ticket-status',
  'run',
  'publish',
  'record-published',
  'unpark',
  'paid-brief',
  'adjudication-brief',
  'retry',
  'submit',
  'ingest',
];
const BOOLEAN_FLAGS = new Set(['--dry-run', '--live']);
const PROVIDERS = new Set(['kilo', 'openrouter', 'opencode', 'groq']);

export class UsageError extends Error {}

export function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith('--')) throw new UsageError(`unexpected argument ${flag}`);
    if (BOOLEAN_FLAGS.has(flag)) {
      flags[flag.slice(2)] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    flags[flag.slice(2)] = value;
    i += 1;
  }
  return flags;
}

/** `kilo:upstage/solar-mini-4-5-free` -> { name, provider, model }. */
export function parseRoutes(text) {
  const routes = String(text ?? '')
    .split(',')
    .filter(Boolean)
    .map((spec) => {
      const at = spec.indexOf(':');
      const provider = spec.slice(0, at);
      const model = spec.slice(at + 1);
      if (at < 1 || !PROVIDERS.has(provider) || !/^[A-Za-z0-9_./:-]+$/.test(model)) {
        throw new UsageError(
          `route ${spec} must look like provider:model with provider one of ${[...PROVIDERS].join(', ')}`
        );
      }
      return { name: `${provider}/${model}`, provider, model };
    });
  if (routes.length === 0) throw new UsageError('--routes needs at least one provider:model');
  if (new Set(routes.map((r) => r.name)).size !== routes.length) throw new UsageError('duplicate route');
  return routes;
}

const intFlag = (flags, name, fallback, min, max) => {
  if (flags[name] === undefined) return fallback;
  const value = Number(flags[name]);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new UsageError(`--${name} must be an integer from ${min} to ${max}`);
  return value;
};

export function packetFromSpec(spec, base) {
  const material =
    spec.material ?? (spec.materialFile ? readFileSync(join(base, spec.materialFile), 'utf8') : undefined);
  return buildPacket(
    {
      code: spec.code,
      attempt: spec.attempt,
      candidate: spec.candidate,
      title: spec.title,
      authors: spec.authors ?? [],
      purpose: spec.purpose,
      material,
      acceptance: spec.acceptance ?? '',
      slot: spec.slot ?? null,
      contributors: spec.contributors ?? [],
      bounded: spec.bounded === true,
    },
    { maxChunkBytes: spec.maxChunkBytes, maxChunks: spec.maxChunks }
  );
}

/** Read-only view of the journal for status and dry runs: no lock, no abandon, no write. */
export function readJournalState(dir) {
  const file = join(dir, 'journal.ndjson');
  const events = existsSync(file) ? parseJournal(readFileSync(file, 'utf8')) : [];
  return { events, packets: reduceEvents(events) };
}

export function planDryRun(packets, routes, concurrency) {
  const queued = [...packets.values()]
    .filter((p) => p.status === 'QUEUED' && (p.lane ?? 'free') === 'free') // the paid slot is never run by the free controller
    .sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
  return queued.map((p, i) => ({
    id: p.id,
    code: p.code,
    priority: p.priority,
    wave: Math.floor(i / concurrency) + 1,
    route: routes[i % routes.length].name,
  }));
}

/** A canary spec is a packet spec plus `token`: the word a real finding about the planted defect must contain. */
export function canaryFromSpec(file) {
  const spec = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof spec.token !== 'string' || spec.token.trim() === '') throw new UsageError('a canary spec needs a "token"');
  return { packet: packetFromSpec(spec, join(file, '..')), token: spec.token };
}

export async function runCli(argv, io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(text));
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) throw new UsageError(`usage: review-queue.mjs plan | ${COMMANDS.join(' | ')}`);
  const flags = parseFlags(rest);
  const print = (value) => out(`${JSON.stringify(value, null, 2)}\n`);

  if (command === 'collect') {
    if (!flags.code || !flags.out) throw new UsageError('collect needs --code and --out');
    const acceptance = flags['acceptance-file'] ? readFileSync(flags['acceptance-file'], 'utf8').slice(0, 4000) : '';
    const spec = buildTicketSpec(gitRunner(flags.repo ?? process.cwd()), flags.code, {
      ref: flags.ref ?? 'main',
      attempt: intFlag(flags, 'attempt', 1, 1, 1000),
      acceptance,
    });
    writeFileSync(flags.out, JSON.stringify(spec), { mode: 0o600 });
    print({
      out: flags.out,
      code: spec.code,
      candidate: spec.candidate,
      authors: spec.authors,
      contributors: spec.contributors,
      commits: spec.commits.length,
      bytes: spec.material.length,
      bounded: spec.bounded,
    });
    return 0;
  }
  if (!flags.dir) throw new UsageError(`${command} needs --dir`);

  if (command === 'status') {
    const { events, packets } = readJournalState(flags.dir);
    const view = { packets: packets.size, events: events.length };
    const journalLike = { packets: () => packets };
    print({ ...view, ...metrics(journalLike) });
    return 0;
  }

  if (command === 'enqueue') {
    if (!flags.spec) throw new UsageError('enqueue needs --spec');
    const spec = JSON.parse(readFileSync(flags.spec, 'utf8'));
    const packet = packetFromSpec(spec, join(flags.spec, '..'));
    const journal = new ReviewJournal({ dir: flags.dir, agent: flags.agent ?? 'cli' }).open();
    try {
      // an identical packet already queued or reviewed must not have its file rewritten under it
      const known = journal.packet(packet.id);
      if (!(known && known.digest === packet.digest && known.status !== 'SUPERSEDED')) savePacket(flags.dir, packet);
      print({
        id: packet.id,
        key: packet.key,
        chunks: packet.chunks.length,
        truncated: packet.truncated,
        ...journal.enqueue(packet, { priority: intFlag(flags, 'priority', 5, 0, 9) }),
      });
    } finally {
      journal.close();
    }
    return 0;
  }

  if (command === 'ticket-status') {
    const { packets } = readJournalState(flags.dir);
    const expectations = new Map();
    // --expect PEWORK-n=candidate[@attempt],...: what the board says is current. A ticket without one is never eligible.
    for (const entry of String(flags.expect ?? '')
      .split(',')
      .filter(Boolean)) {
      const [code, rest = ''] = entry.split('=');
      const [candidate, attempt] = rest.split('@');
      expectations.set(code, { candidate, attempt: attempt === undefined ? undefined : Number(attempt) });
    }
    const purpose = flags.purpose === 'all' ? null : (flags.purpose ?? 'code-review');
    const tickets = evaluateAll(packets, expectations, { purpose });
    print({ purpose: purpose ?? 'all', tickets, overlaps: overlaps(tickets) });
    return 0;
  }

  if (command === 'enqueue-ticket') {
    if (!flags.spec) throw new UsageError('enqueue-ticket needs --spec');
    const spec = JSON.parse(readFileSync(flags.spec, 'utf8'));
    const base = join(flags.spec, '..');
    const slots = SLOTS.map((slot) => packetFromSpec({ ...spec, slot }, base));
    const journal = new ReviewJournal({ dir: flags.dir, agent: flags.agent ?? 'cli' }).open();
    try {
      const results = slots.map((packet) => {
        const known = journal.packet(packet.id);
        if (!(known && known.digest === packet.digest && known.status !== 'SUPERSEDED')) savePacket(flags.dir, packet);
        return {
          slot: packet.slot,
          id: packet.id,
          chunks: packet.chunks.length,
          truncated: packet.truncated,
          ...journal.enqueue(packet, { priority: intFlag(flags, 'priority', 5, 0, 9) }),
        };
      });
      print({
        ticketId: slots[0].ticketId,
        ticketKey: slots[0].ticketKey,
        slots: results,
        note: results.some((r) => r.status === 'digest-changed')
          ? 'changed material, authors or contributors: the earlier verdicts, rulings and provenance of those slots are void'
          : undefined,
      });
    } finally {
      journal.close();
    }
    return 0;
  }

  if (command === 'paid-brief') {
    if (!flags.id) throw new UsageError('paid-brief needs --id (the P1 packet id)');
    const { packets } = readJournalState(flags.dir);
    const slot = packets.get(flags.id);
    if (!slot || slot.slot !== 'P1') throw new UsageError('--id must be the id of a P1 slot packet');
    out(`${renderPaidBrief(loadPacket(flags.dir, slot.id, slot.digest))}\n`);
    return 0;
  }

  if (command === 'adjudication-brief') {
    if (!flags.id) throw new UsageError('adjudication-brief needs --id (the P1 packet id)');
    const { packets } = readJournalState(flags.dir);
    const slot = packets.get(flags.id);
    if (!slot || slot.slot !== 'P1') throw new UsageError('--id must be the id of a P1 slot packet');
    const findings = [...packets.values()]
      .filter((p) => p.ticketKey === slot.ticketKey && p.lane === 'free' && p.verdict)
      .flatMap((p) =>
        (Array.isArray(p.verdict.findings) ? p.verdict.findings : []).map((f, index) => ({
          ...f,
          slot: p.slot,
          finding: index,
        }))
      );
    out(`${renderAdjudicationBrief(loadPacket(flags.dir, slot.id, slot.digest), findings)}\n`);
    return 0;
  }

  if (command === 'retry') {
    if (!flags.id) throw new UsageError('retry needs --id');
    const journal = new ReviewJournal({ dir: flags.dir, agent: flags.agent ?? 'cli' }).open();
    try {
      const result = journal.voidVerdict(flags.id, 'operator retry');
      print(result);
      return result.accepted ? 0 : 1;
    } finally {
      journal.close();
    }
  }

  if (command === 'submit') {
    if (!INBOX_KINDS.includes(flags.kind)) throw new UsageError(`submit needs --kind ${INBOX_KINDS.join('|')}`);
    if (!flags.file) throw new UsageError('submit needs --file');
    const submission = { ...JSON.parse(readFileSync(flags.file, 'utf8')), kind: flags.kind };
    print({ inbox: submit(flags.dir, submission) });
    return 0;
  }

  if (command === 'ingest') {
    const journal = new ReviewJournal({ dir: flags.dir, agent: flags.agent ?? 'cli' }).open();
    try {
      const outcomes = ingestInbox(journal, flags.dir);
      print({ outcomes });
      return outcomes.some((o) => !o.accepted) ? 1 : 0;
    } finally {
      journal.close();
    }
  }

  if (command === 'run') {
    const routes = parseRoutes(flags.routes);
    if (Boolean(flags['dry-run']) === Boolean(flags.live))
      throw new UsageError('run needs exactly one of --dry-run or --live');
    const maxConcurrency = intFlag(flags, 'max-concurrency', MAX_CONCURRENCY, 1, MAX_CONCURRENCY);
    const concurrency = intFlag(flags, 'concurrency', Math.min(4, maxConcurrency), 1, maxConcurrency);
    if (flags['dry-run']) {
      const { packets } = readJournalState(flags.dir);
      const plan = planDryRun(packets, routes, concurrency);
      print({
        mode: 'dry-run',
        note: 'order and waves only: author conflicts and breakers are decided when a packet is claimed',
        concurrency,
        routes: routes.map((r) => r.name),
        assignments: plan,
      });
      return 0;
    }
    const journal = new ReviewJournal({ dir: flags.dir, agent: flags.agent ?? 'controller', host: hostname() }).open();
    try {
      const canary = flags.canary ? canaryFromSpec(flags.canary) : null;
      const reviewers = new Map(
        routes.map((r) => [r.name, createPoolReviewer({ dir: flags.dir, provider: r.provider, model: r.model })])
      );
      const summary = await runController({
        journal,
        dir: flags.dir,
        routes,
        concurrency,
        maxConcurrency,
        canary,
        reviewChunk: (call) => reviewers.get(call.route.name)(call),
      });
      print(summary);
      return summary.aborted ? 3 : summary.blockedByBreakers && summary.queued > 0 ? 4 : 0;
    } finally {
      journal.close();
    }
  }

  if (command === 'publish') {
    if (!flags.agent || !flags.to) throw new UsageError('publish needs --agent and --to (UUIDs)');
    const { packets } = readJournalState(flags.dir);
    const statements = [...packets.values()]
      .filter((p) => p.status === 'ACCEPTED')
      .map((p) => ({
        id: p.id,
        gen: p.gen,
        code: p.code,
        ...renderKingSql(buildReceipt(p), { agent: flags.agent, to: flags.to }),
      }));
    print({ mode: 'print-only', statements });
    return 0;
  }

  if (command === 'unpark') {
    if (!flags.id) throw new UsageError('unpark needs --id');
    const journal = new ReviewJournal({ dir: flags.dir, agent: flags.agent ?? 'cli' }).open();
    try {
      const result = journal.unpark(flags.id);
      print(result);
      return result.accepted ? 0 : 1;
    } finally {
      journal.close();
    }
  }

  // record-published
  for (const name of ['id', 'gen', 'pemsg']) if (!flags[name]) throw new UsageError(`record-published needs --${name}`);
  if (!/^PEMSG-[1-9][0-9]*$/.test(flags.pemsg)) throw new UsageError('--pemsg must look like PEMSG-n');
  const journal = new ReviewJournal({ dir: flags.dir, agent: flags.agent ?? 'cli' }).open();
  try {
    const result = journal.recordPublished(flags.id, intFlag(flags, 'gen', 1, 1, 1_000_000), flags.pemsg);
    print(result);
    return result.accepted ? 0 : 1;
  } finally {
    journal.close();
  }
}
