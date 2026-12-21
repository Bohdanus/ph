/**
 * The review controller: turns queued packets into accepted, attributable verdicts using N concurrent free reviewer
 * slots, and never lets a failure look like a success.
 *
 * It is ONE process on ONE named host (see review-journal.mjs). Workers are slots inside it, not separate processes that
 * claim work: without a shared store with an atomic claim, pull-based workers would need exactly the cross-host lock that
 * Phase A does not have. The reviewer itself is injected (`reviewChunk`), so tests need no process and no network, and the
 * production reviewer is review-pool-adapter.mjs over the existing free-model pool.
 *
 * WHAT IT GUARANTEES
 *  - no packet runs twice at once (the journal hands each QUEUED packet to exactly one claim and fences by generation);
 *  - a verdict is accepted only if every chunk's answer passed the mechanical rules in review-packet.mjs;
 *  - a malformed, rate-limited, timed-out or cost-violating answer is a FAILURE (requeue, then PARK with the reason), never
 *    a PASS and never silently dropped;
 *  - each provider has a circuit breaker, so 16 slots do not keep hammering a provider that already said 429;
 *  - a route that would not be free, or that shares a model family with the author, is never used;
 *  - concurrency adapts: +1 after `growAfter` clean completions, halved on a rate limit, bounded by `maxConcurrency`.
 */

import { runCiEvidenceBatch } from './ci-evidence/admission.mjs';
import {
  authorConflict,
  chunkTag,
  digestOf,
  mergeChunkVerdicts,
  parseVerdict,
  renderPrompt,
  sha256,
} from './review-packet.mjs';
import { ingestInbox } from './review-inbox.mjs';
import { MAX_AUTO_VOIDS } from './review-journal.mjs';
import { loadPacket, savePacket } from './review-store.mjs';

export { loadPacket, savePacket };

export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 16;
export const DEFAULT_GROW_AFTER = 10;
export const DEFAULT_BREAKER_MS = 60 * 60 * 1000;
// Longer than the pool's own hard kill (JOB_HARD_TIMEOUT_MS = 35 min), so the deadline never abandons a child that is still running.
export const DEFAULT_CALL_TIMEOUT_MS = 36 * 60 * 1000;
export const RATE_LIMIT_PATTERN =
  /\b(?:429|402)\b|rate.?limit|quota|too many requests|insufficient (?:credit|balance)/i;
/** A resolved route must at least look free; the pool's own zero-cost guard is the authority and this is a second lock. */
export const DEFAULT_ROUTE_PATTERN = /(?::free\b|-free\b)/i;

export class Breaker {
  #openUntil = new Map();
  constructor({ now = Date.now, ms = DEFAULT_BREAKER_MS } = {}) {
    this.now = now;
    this.ms = ms;
  }
  trip(name, reason, ms = this.ms) {
    this.#openUntil.set(name, { until: ms === Infinity ? Infinity : this.now() + ms, reason });
  }
  /** An Infinity trip (not free, canary missed): nothing from this route is trusted for the rest of the run. */
  isPermanent(name) {
    return this.#openUntil.get(name)?.until === Infinity;
  }
  isOpen(name) {
    const entry = this.#openUntil.get(name);
    return Boolean(entry) && entry.until > this.now();
  }
  state() {
    return Object.fromEntries(
      [...this.#openUntil].filter(([name]) => this.isOpen(name)).map(([name, e]) => [name, e.reason])
    );
  }
}

/**
 * Run until the queue is empty, every remaining packet is parked, or every route's breaker is open.
 * `reviewChunk({ packet, gen, chunkIndex, prompt, route })` -> `{ ok, text, route, reason, detail }`.
 */
export async function runController({
  journal,
  dir,
  routes,
  reviewChunk,
  concurrency = 4,
  maxConcurrency = MAX_CONCURRENCY,
  growAfter = DEFAULT_GROW_AFTER,
  breaker = new Breaker(),
  now = Date.now,
  allowRoute = (resolved) => DEFAULT_ROUTE_PATTERN.test(String(resolved ?? '')),
  canary = null,
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ciEvidence = null,
}) {
  if (!Array.isArray(routes) || routes.length === 0) throw new RangeError('runController needs at least one route');
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < MIN_CONCURRENCY || maxConcurrency > MAX_CONCURRENCY) {
    throw new RangeError(`maxConcurrency must be an integer from ${MIN_CONCURRENCY} to ${MAX_CONCURRENCY}`);
  }
  if (!Number.isInteger(concurrency) || concurrency < MIN_CONCURRENCY || concurrency > maxConcurrency) {
    throw new RangeError(`concurrency must be an integer from ${MIN_CONCURRENCY} to ${maxConcurrency}`);
  }
  const run = { limit: concurrency, active: 0, peak: 0, clean: 0, cursor: 0, aborted: null };
  const intervals = [];
  const summary = { canary: null, intervals, accepted: 0, failed: 0, discarded: 0, voided: 0, routeUse: {}, inbox: [] };
  // The controller is the journal's only writer: paid verdicts, adjudications and imported reviews reach it as inbox files.
  const drainInbox = () => {
    try {
      summary.inbox.push(...ingestInbox(journal, dir));
    } catch (error) {
      // an unreadable inbox must not stop free reviews: report it and carry on
      summary.inboxErrors = [...(summary.inboxErrors ?? []), String(error?.message ?? error)];
    }
  };

  const pickRoute = (packet) => {
    // Slots of one ticket should not share a model when another is available ("prefer diversity"); the same model is
    // used only when nothing else is usable, and each slot is still its own call with its own provenance.
    const siblings = packet?.ticketKey
      ? [...journal.packets().values()].filter((p) => p.ticketKey === packet.ticketKey && p.id !== packet.id && p.route)
      : [];
    const taken = new Set(siblings.map((p) => p.route));
    let fallback = null;
    for (let i = 0; i < routes.length; i += 1) {
      const route = routes[(run.cursor + i) % routes.length];
      if (breaker.isOpen(route.name) || authorConflict(packet ?? { authors: [] }, route.model ?? route.name)) continue;
      if (taken.has(route.name)) {
        fallback ??= { route, index: i };
        continue;
      }
      run.cursor = (run.cursor + i + 1) % routes.length;
      return route;
    }
    if (fallback) {
      run.cursor = (run.cursor + fallback.index + 1) % routes.length;
      return fallback.route;
    }
    return null;
  };

  const callChunk = async (packet, gen, chunkIndex, route) => {
    const prompt = renderPrompt(packet, chunkIndex);
    let answer;
    let timer;
    try {
      // A hung reviewer must not hold a slot forever: the call is abandoned (its late result is ignored) and counted as a timeout.
      const deadline = new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, reason: 'timeout', detail: `no answer within ${callTimeoutMs} ms` }),
          callTimeoutMs
        );
      });
      answer = await Promise.race([reviewChunk({ packet, gen, chunkIndex, prompt, route }), deadline]);
    } catch (error) {
      answer = { ok: false, reason: 'error', detail: String(error?.message ?? error) };
    } finally {
      clearTimeout(timer);
    }
    return { prompt, answer };
  };

  // A route that cannot find a planted defect has not read the packet: none of its verdicts is trusted this run.
  if (canary) {
    if (typeof canary.token !== 'string' || canary.token.trim() === '') {
      throw new RangeError('a canary needs the token that a real finding about the planted defect must mention');
    }
    const token = canary.token.toLowerCase();
    for (const route of routes) {
      const { answer } = await callChunk(canary.packet, 0, 0, route);
      const verdict =
        answer.ok && allowRoute(answer.route)
          ? parseVerdict(answer.text, canary.packet.chunks[0], chunkTag(canary.packet, 0))
          : { accepted: false };
      // Any CHANGES is not enough: a route that always objects would pass. The finding must name the planted defect.
      const caught =
        verdict.accepted &&
        verdict.verdict === 'CHANGES' &&
        verdict.findings.some((f) => `${f.location} ${f.failure}`.toLowerCase().includes(token));
      summary.canary = { ...(summary.canary ?? {}), [route.name]: caught ? 'caught' : 'missed' };
      if (!caught) breaker.trip(route.name, 'canary-missed', Infinity);
    }
  }

  const processClaim = async (claim, route) => {
    const packet = loadPacket(dir, claim.id, journal.packet(claim.id)?.digest);
    const start = now();
    const interval = { id: claim.id, code: claim.code, gen: claim.gen, route: route.name, start, end: null };
    intervals.push(interval);
    summary.routeUse[route.name] = (summary.routeUse[route.name] ?? 0) + 1;
    journal.launched(claim.id, claim.gen, {
      route: route.name,
      model: route.model ?? route.name,
      costClass: 'free',
      session: `${journal.agent}/e${journal.epoch}/${claim.id.slice(0, 12)}/g${claim.gen}`,
    });
    const results = [];
    const resolved = new Set();
    let failure = null;
    try {
      for (let i = 0; i < packet.chunks.length && !failure; i += 1) {
        // Another slot may have tripped this route while an earlier chunk was in flight: stop calling it.
        if (breaker.isOpen(route.name)) {
          failure = { reason: 'route-withdrawn', rateLimited: false, requeue: true };
          break;
        }
        const { answer } = await callChunk(packet, claim.gen, i, route);
        journal.chunk(claim.id, claim.gen, {
          chunk: i,
          route: answer.route ?? route.name,
          ok: Boolean(answer.ok),
          reason: answer.reason ?? null,
          outSha256: answer.text === undefined ? null : sha256(answer.text),
        });
        if (!answer.ok) {
          const rateLimited = RATE_LIMIT_PATTERN.test(`${answer.reason ?? ''} ${answer.detail ?? ''}`);
          if (rateLimited) breaker.trip(route.name, `rate-limited: ${answer.detail ?? answer.reason}`);
          failure = {
            reason: rateLimited ? `rate-limited: ${answer.reason}` : (answer.reason ?? 'error'),
            rateLimited,
          };
        } else if (!allowRoute(answer.route)) {
          // The pool refuses anything not exactly zero-cost; an answer that does not look free anyway stops the whole route.
          breaker.trip(route.name, 'route-not-free', Infinity);
          run.aborted = `route ${route.name} resolved to ${String(answer.route)}, which is not an allowed free route`;
          failure = { reason: 'route-not-free', rateLimited: false };
        } else {
          resolved.add(answer.route);
          const parsed = parseVerdict(answer.text, packet.chunks[i], chunkTag(packet, i));
          if (!parsed.accepted) failure = { reason: `malformed: ${parsed.reason}`, rateLimited: false };
          else results.push(parsed);
        }
      }
    } finally {
      interval.end = now();
    }
    // A verdict from a route that was condemned (not free, canary missed) while this packet ran is not trusted.
    if (!failure && breaker.isPermanent(route.name))
      failure = { reason: 'route-withdrawn', rateLimited: false, requeue: true };
    if (failure?.requeue) {
      journal.requeue(claim.id, claim.gen, failure.reason);
      summary.discarded += 1;
      return { claim, failure, parked: false };
    }
    if (failure) {
      const recorded = journal.recordFailure(claim.id, claim.gen, failure.reason, { rateLimited: failure.rateLimited });
      summary.failed += 1;
      if (failure.rateLimited) run.limit = Math.max(MIN_CONCURRENCY, Math.floor(run.limit / 2));
      run.clean = 0;
      return { claim, failure, parked: recorded.parked === true };
    }
    const merged = {
      ...mergeChunkVerdicts(packet, results),
      route: route.name,
      resolvedRoutes: [...resolved],
      digest: packet.digest,
    };
    const recorded = journal.recordVerdict(claim.id, claim.gen, merged);
    if (recorded.accepted) summary.accepted += 1;
    // A free slot's BLOCKED or INCONCLUSIVE answer is not an acceptance and would leave the ticket stuck: run it again, a
    // bounded number of times, under a new generation. PASS and CHANGES are never voided.
    const live = recorded.accepted ? journal.packet(claim.id) : null;
    if (
      live?.slot &&
      live.lane === 'free' &&
      ['BLOCKED', 'INCONCLUSIVE'].includes(merged.verdict) &&
      (live.voids ?? 0) < MAX_AUTO_VOIDS
    ) {
      if (journal.voidVerdict(claim.id, `auto-retry after ${merged.verdict}`).accepted) summary.voided += 1;
    }
    run.clean += 1;
    if (run.clean >= growAfter && run.limit < maxConcurrency) {
      run.limit += 1;
      run.clean = 0;
    }
    return { claim, merged, accepted: recorded.accepted };
  };

  const tasks = new Set();
  let blockedByBreakers = false;
  const skipped = new Set(); // packets only a currently-withdrawn route could review: left for a later run, not retried in a loop
  drainInbox();
  for (;;) {
    while (run.active < run.limit && !run.aborted) {
      const claim = journal.claimNext({ exclude: skipped });
      if (!claim) break;
      let packet;
      try {
        packet = loadPacket(dir, claim.id, journal.packet(claim.id)?.digest);
      } catch (error) {
        journal.park(claim.id, `packet-corrupt: ${String(error?.message ?? error).slice(0, 120)}`);
        summary.failed += 1;
        continue; // a packet that cannot be trusted is never reviewed; the next one is still served
      }
      const route = pickRoute(packet);
      if (!route) {
        const conflict = routes.every((r) => !breaker.isOpen(r.name));
        const reason = conflict ? 'author-conflict' : 'all-routes-unavailable';
        // Give the intent back: a packet nobody may review is parked with the reason, one that merely waits for a breaker is requeued.
        if (conflict) {
          journal.park(claim.id, reason);
          continue; // this packet cannot be reviewed by any route we have; the next one still can
        }
        journal.requeue(claim.id, claim.gen, 'no-route-available');
        blockedByBreakers = true;
        skipped.add(claim.id);
        if (routes.every((r) => breaker.isOpen(r.name))) break; // nothing can run at all
        continue; // a different packet may suit a route that is still open
      }
      run.active += 1;
      run.peak = Math.max(run.peak, run.active);
      const task = processClaim(claim, route)
        .catch((error) => {
          summary.failed += 1;
          try {
            journal.recordFailure(claim.id, claim.gen, `controller-error: ${String(error?.message ?? error)}`);
          } catch {
            // the journal itself is failing (disk full?): the intent stays journaled and a restart will abandon it
            run.aborted = `journal write failed: ${String(error?.message ?? error)}`;
          }
        })
        .finally(() => {
          run.active -= 1;
          tasks.delete(task);
        });
      tasks.add(task);
    }
    if (tasks.size === 0) break;
    await Promise.race(tasks);
    drainInbox();
  }

  // Existing critical review work drains before optional evidence inference starts.
  if (ciEvidence !== null) {
    try {
      if (!ciEvidence.admission?.owns(journal)) throw new Error('evidence-controller-journal-mismatch');
      const results = await runCiEvidenceBatch(ciEvidence);
      summary.ciEvidence = results.map(({ status, requestId, key, reason }) => ({ status, requestId, key, reason }));
    } catch {
      // Optional evidence failures must not suppress the existing review/CI controller.
      summary.ciEvidence = [{ status: 'unavailable' }];
    }
  }
  const packets = [...journal.packets().values()];
  const count = (status) => packets.filter((p) => p.status === status).length;
  const parked = {};
  for (const p of packets.filter((x) => x.status === 'PARKED')) parked[p.reason] = (parked[p.reason] ?? 0) + 1;
  return {
    ...summary,
    peakConcurrency: run.peak,
    finalLimit: run.limit,
    aborted: run.aborted,
    blockedByBreakers,
    breakers: breaker.state(),
    queued: count('QUEUED'),
    accepted_waiting: count('ACCEPTED'),
    published: count('PUBLISHED'),
    parked,
    verdicts: Object.fromEntries(
      ['PASS', 'CHANGES', 'BLOCKED', 'INCONCLUSIVE'].map((v) => [
        v,
        packets.filter((p) => p.status === 'ACCEPTED' && p.verdict?.verdict === v).length,
      ])
    ),
  };
}
