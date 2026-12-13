/**
 * Commands of `scripts/review-queue.mjs` beyond the original read-only `plan`:
 *
 *   enqueue  --dir D --spec spec.json [--priority N]       add one packet (spec: code, attempt, candidate, material|materialFile, ...)
 *   status   --dir D                                       counters from the journal (read-only, takes no lock)
 *   run      --dir D --routes kilo:model,openrouter:model  --dry-run | --live  [--concurrency N] [--max-concurrency M] [--canary spec.json]
 *   publish  --dir D --agent UUID --to UUID                print the King look-up and post statements for accepted verdicts
 *   record-published --dir D --id PACKETID --gen N --pemsg PEMSG-n
 *
 * Exit codes: 0 done, 1 error, 2 usage, 3 the run aborted (a route that does not look free), 4 the run stopped with
 * packets still waiting behind open breakers. `--dry-run` never takes the lock and never calls a model.
 */

import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { MAX_CONCURRENCY, runController, savePacket } from './review-controller.mjs';
import { ReviewJournal, parseJournal, reduceEvents } from './review-journal.mjs';
import { buildPacket } from './review-packet.mjs';
import { createPoolReviewer } from './review-pool-adapter.mjs';
import { buildReceipt, metrics, renderKingSql } from './review-publisher.mjs';

export const COMMANDS = ['enqueue', 'status', 'run', 'publish', 'record-published', 'unpark'];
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

/** `kilo:nvidia/nemotron-3-ultra-550b-a55b:free` -> { name, provider, model }. */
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
    .filter((p) => p.status === 'QUEUED')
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
  if (!flags.dir) throw new UsageError(`${command} needs --dir`);
  const print = (value) => out(`${JSON.stringify(value, null, 2)}\n`);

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
