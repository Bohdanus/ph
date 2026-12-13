/**
 * The review controller's durable state: one append-only journal and one controller lock, in a private directory on
 * the controller host. It is the authority for Phase A (no schema). King messages are published receipts, never the
 * authority, and nothing here claims a cross-host lock: Dot names the one controller host.
 *
 * STATE MACHINE (per packet id = sha256 of the packet key)
 *   QUEUED -> INTENT(g) -> RUNNING(g) -> ACCEPTED(g) -> PUBLISHED(g)
 *   a failed attempt         -> QUEUED, or PARKED after `maxInfraFailures`
 *   a restart that finds INTENT/RUNNING with no verdict -> that generation is ABANDONED and the packet is QUEUED again
 *   a newer candidate for the same ticket and purpose    -> the old packet is SUPERSEDED and its verdict is void
 *
 * THE GENERATION FENCE. Every dispatch takes the next generation number, and only the current generation's result is
 * accepted. A result from an older generation (a worker that outlived a restart, a late completion) is journaled as
 * `stale-result` evidence and never changes the packet. The journal write comes BEFORE the launch (`intent`), so a
 * crash between the two leaves an `intent` with no `launched`: that is abandoned, not guessed at. A completion call
 * cannot be looked up by key afterwards, so "unknown launch" is always "abandoned"; a duplicate costs one free call and
 * the fence makes it harmless.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';

export const MAX_INFRA_FAILURES = 2;
export const MAX_RESTARTS = 3;
export const MAX_RATE_LIMIT_REQUEUES = 5;
const GUARD_STALE_MS = 60 * 1000;
export const DEFAULT_AGING_EVERY = 4;

export class ControllerLockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ControllerLockError';
  }
}

const ticketNumber = (code) => Number(String(code).replace(/^\D+/, '')) || 0;

/** The pure reducer: journal events in, packet table out. Exported so a test can replay any event list. */
export function reduceEvents(events) {
  const packets = new Map();
  const get = (id) => packets.get(id);
  for (const event of events) {
    const p = get(event.packetId);
    switch (event.event) {
      case 'packet': {
        if (!p) {
          packets.set(event.packetId, {
            id: event.packetId,
            key: event.key,
            code: event.code,
            purpose: event.purpose,
            candidate: event.candidate,
            attempt: event.attempt,
            digest: event.digest,
            priority: event.priority ?? 5,
            enqueuedAt: event.ts,
            status: 'QUEUED',
            gen: 0,
            infraFailures: 0,
            restarts: 0,
            rateLimitHits: 0,
            verdict: null,
            published: null,
            reason: null,
          });
        } else {
          Object.assign(p, {
            digest: event.digest,
            status: 'QUEUED',
            verdict: null,
            published: null,
            reason: null,
            infraFailures: 0,
            restarts: 0,
            rateLimitHits: 0,
          });
        }
        break;
      }
      case 'intent':
        if (p) Object.assign(p, { status: 'INTENT', gen: event.gen, route: event.route ?? null });
        break;
      case 'launched':
        if (p && p.gen === event.gen && p.status === 'INTENT') p.status = 'RUNNING';
        break;
      case 'verdict':
        if (p && p.gen === event.gen && (p.status === 'INTENT' || p.status === 'RUNNING')) {
          p.status = 'ACCEPTED';
          p.verdict = event.merged;
        }
        break;
      case 'failed':
        if (p && p.gen === event.gen && (p.status === 'INTENT' || p.status === 'RUNNING')) {
          // a rate limit is the provider's, not the packet's: it is requeued without counting toward parking
          if (event.rateLimited) p.rateLimitHits += 1;
          else p.infraFailures += 1;
          p.reason = event.reason;
          // a provider's 429 does not park a packet quickly, but text that matches it forever must not loop across runs
          p.status =
            p.infraFailures >= MAX_INFRA_FAILURES || p.rateLimitHits >= MAX_RATE_LIMIT_REQUEUES ? 'PARKED' : 'QUEUED';
        }
        break;
      case 'requeued':
        if (p && p.gen === event.gen && (p.status === 'INTENT' || p.status === 'RUNNING')) {
          p.status = 'QUEUED';
          p.reason = event.reason;
        }
        break;
      case 'abandoned':
        if (p && p.gen === event.gen && (p.status === 'INTENT' || p.status === 'RUNNING')) {
          p.restarts += 1;
          p.reason = 'abandoned-by-restart';
          p.status = p.restarts >= MAX_RESTARTS ? 'PARKED' : 'QUEUED';
        }
        break;
      case 'published':
        if (p && p.gen === event.gen && p.status === 'ACCEPTED') {
          p.status = 'PUBLISHED';
          p.published = event.pemsg;
        }
        break;
      case 'unparked':
        if (p && p.status === 'PARKED')
          Object.assign(p, { status: 'QUEUED', infraFailures: 0, restarts: 0, rateLimitHits: 0, reason: null });
        break;
      case 'parked':
        if (p) Object.assign(p, { status: 'PARKED', reason: event.reason });
        break;
      case 'superseded':
        if (p && p.status !== 'SUPERSEDED')
          Object.assign(p, { status: 'SUPERSEDED', verdict: null, reason: `superseded by ${event.by}` });
        break;
      default:
        break; // chunk, stale-result, lock-takeover, ... are evidence, not state
    }
  }
  return packets;
}

export class ReviewJournal {
  #fd = null;
  #lockPath;
  #file;
  #seq = 0;
  #events = [];
  #epoch = 1;
  #claims = 0;
  #held = false;
  #token = randomBytes(12).toString('hex');

  constructor({
    dir,
    agent = 'unknown',
    host = hostname(),
    clock = Date.now,
    pid = process.pid,
    pidAlive = defaultPidAlive,
    agingEvery = DEFAULT_AGING_EVERY,
  }) {
    if (typeof dir !== 'string' || dir === '') throw new TypeError('ReviewJournal needs a directory');
    this.dir = dir;
    this.agent = agent;
    this.host = host;
    this.clock = clock;
    this.pid = pid;
    this.pidAlive = pidAlive;
    this.agingEvery = agingEvery;
    this.#lockPath = join(dir, 'controller.lock');
    this.#file = join(dir, 'journal.ndjson');
  }

  /** Take the controller lock (O_EXCL) and replay the journal; abandon whatever a previous controller left in flight. */
  open() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.#acquire();
    try {
      this.#load();
    } catch (error) {
      this.close(); // never leave the lock behind when the journal cannot be read
      throw error;
    }
    return this;
  }

  #load() {
    const text = existsSync(this.#file) ? readFileSync(this.#file, 'utf8') : '';
    this.#events = parseJournal(text);
    // A crash can leave an unterminated last line. Make the file end on a newline BEFORE appending, or the next event
    // would be glued to the fragment and the journal would be unreadable at the next start.
    let tornBytes = 0;
    if (text !== '' && !text.endsWith('\n')) {
      const cut = text.lastIndexOf('\n') + 1;
      const fragment = text.slice(cut);
      let complete = true;
      try {
        JSON.parse(fragment);
      } catch {
        complete = false;
      }
      if (complete) appendFileSync(this.#file, '\n');
      else {
        truncateSync(this.#file, Buffer.byteLength(text.slice(0, cut)));
        tornBytes = Buffer.byteLength(fragment);
      }
    }
    this.#seq = this.#events.reduce((max, e) => Math.max(max, e.seq ?? 0), 0);
    const lastEpoch = this.#events.reduce((max, e) => Math.max(max, e.epoch ?? 0), 0);
    if (this.#epoch <= lastEpoch) this.#epoch = lastEpoch + 1; // an epoch is never reused across controller lifetimes
    this.#fd = openSync(this.#file, 'a', 0o600);
    for (const packet of this.packets().values()) {
      if (packet.status === 'INTENT' || packet.status === 'RUNNING') {
        this.#append({ event: 'abandoned', packetId: packet.id, gen: packet.gen });
      }
    }
    if (tornBytes > 0) this.#append({ event: 'torn-tail-dropped', bytes: tornBytes });
  }

  #acquire() {
    const record = JSON.stringify({
      pid: this.pid,
      host: this.host,
      agent: this.agent,
      epoch: this.#epoch,
      token: this.#token,
      startedAt: this.clock(),
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const fd = openSync(this.#lockPath, 'wx', 0o600);
        writeSync(fd, record);
        fsyncSync(fd);
        closeSync(fd);
        this.#held = true;
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let holder;
        let raw;
        try {
          raw = readFileSync(this.#lockPath, 'utf8');
          holder = JSON.parse(raw);
        } catch (readError) {
          if (readError.code === 'ENOENT') continue; // released between our attempts: try to take it
          throw new ControllerLockError(`controller lock at ${this.#lockPath} is unreadable; refusing to guess`);
        }
        const sameHost = holder.host === this.host;
        if (!sameHost || this.pidAlive(holder.pid)) {
          throw new ControllerLockError(
            `another review controller holds the lock (${holder.agent ?? '?'} pid ${holder.pid} on ${holder.host})`
          );
        }
        this.#epoch = (Number(holder.epoch) || 0) + 1;
        // The holder is dead on this host: take over. Only the holder of a short-lived guard file may remove a lock, and it
        // removes it only after re-reading the very record it judged dead, so nobody can delete a lock a faster starter
        // has just created. A starter that cannot get the guard refuses; the operator (or cron) simply tries again.
        this.#takeOver(raw);
      }
    }
    throw new ControllerLockError('could not take the controller lock');
  }

  #takeOver(deadRecord) {
    const guardPath = `${this.#lockPath}.takeover`;
    let guard;
    try {
      guard = openSync(guardPath, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let ageMs = 0;
      try {
        ageMs = Date.now() - statSync(guardPath).mtimeMs;
      } catch {
        // the guard vanished: the other starter finished
      }
      if (ageMs > GUARD_STALE_MS) unlinkSync(guardPath); // a starter died inside the takeover
      throw new ControllerLockError('another starter is taking over the controller lock; try again');
    }
    try {
      let current;
      try {
        current = readFileSync(this.#lockPath, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return; // already released: the caller's next attempt creates it
        throw error;
      }
      if (current !== deadRecord) {
        throw new ControllerLockError('lost a race for the controller lock; another controller is starting');
      }
      unlinkSync(this.#lockPath);
    } finally {
      closeSync(guard);
      unlinkSync(guardPath);
    }
  }

  #append(fields) {
    this.#seq += 1;
    const event = { seq: this.#seq, ts: this.clock(), epoch: this.#epoch, ...fields };
    writeSync(this.#fd, `${JSON.stringify(event)}\n`);
    fsyncSync(this.#fd);
    this.#events.push(event);
    return event;
  }

  close() {
    if (this.#fd !== null) closeSync(this.#fd);
    this.#fd = null;
    if (this.#held) {
      try {
        const holder = JSON.parse(readFileSync(this.#lockPath, 'utf8'));
        // only remove a lock that is still ours: after a takeover the path belongs to someone else
        if (holder.token === this.#token) unlinkSync(this.#lockPath);
      } catch {
        // already gone or unreadable: nothing of ours to remove
      }
      this.#held = false;
    }
  }

  get epoch() {
    return this.#epoch;
  }

  events() {
    return [...this.#events];
  }

  packets() {
    return reduceEvents(this.#events);
  }

  packet(id) {
    return this.packets().get(id) ?? null;
  }

  /**
   * Add a packet. Idempotent per key: the same key with the same digest is a no-op; the same key with a different digest
   * (the material changed under a pinned candidate) voids any earlier verdict and requeues. An older packet of the same
   * ticket and purpose with a different key is superseded: a new candidate invalidates the old PASS.
   */
  enqueue(packet, { priority = 5 } = {}) {
    const existing = this.packet(packet.id);
    if (existing && existing.digest === packet.digest && existing.status !== 'SUPERSEDED')
      return { status: 'duplicate', gen: existing.gen };
    this.#append({
      event: 'packet',
      packetId: packet.id,
      key: packet.key,
      code: packet.code,
      purpose: packet.purpose,
      candidate: packet.candidate,
      attempt: packet.attempt,
      digest: packet.digest,
      priority,
    });
    let superseded = false;
    for (const other of this.packets().values()) {
      if (
        other.id !== packet.id &&
        other.code === packet.code &&
        other.purpose === packet.purpose &&
        other.status !== 'SUPERSEDED'
      ) {
        // a later attempt is never voided by an older one arriving late: the older packet is the one that is superseded
        if (other.attempt > packet.attempt) {
          if (!superseded) this.#append({ event: 'superseded', packetId: packet.id, by: other.id });
          superseded = true;
        } else this.#append({ event: 'superseded', packetId: other.id, by: packet.id });
      }
    }
    if (superseded) return { status: 'superseded-on-arrival', gen: existing?.gen ?? 0 };
    return { status: existing ? 'digest-changed' : 'queued', gen: existing?.gen ?? 0 };
  }

  /** The next packet to review: best priority first, but every `agingEvery`th claim takes the oldest regardless. */
  claimNext({ route = null, exclude = null } = {}) {
    const queued = [...this.packets().values()].filter((p) => p.status === 'QUEUED' && !exclude?.has(p.id));
    if (queued.length === 0) return null;
    const byAge = (a, b) => a.enqueuedAt - b.enqueuedAt || ticketNumber(a.code) - ticketNumber(b.code);
    const byPriority = (a, b) => a.priority - b.priority || byAge(a, b);
    this.#claims += 1;
    const aged = this.agingEvery > 0 && this.#claims % this.agingEvery === 0;
    const [picked] = queued.sort(aged ? byAge : byPriority);
    const gen = picked.gen + 1;
    this.#append({ event: 'intent', packetId: picked.id, gen, route });
    return { id: picked.id, key: picked.key, code: picked.code, gen };
  }

  launched(id, gen, info = {}) {
    this.#append({ event: 'launched', packetId: id, gen, ...info });
  }

  /** Evidence about one chunk's call (output hash, outcome); never changes state. */
  chunk(id, gen, info) {
    this.#append({ event: 'chunk', packetId: id, gen, ...info });
  }

  /** Record the merged verdict, but only for the live generation; anything else is kept as stale evidence. */
  recordVerdict(id, gen, merged) {
    const p = this.packet(id);
    if (!p || p.gen !== gen || (p.status !== 'INTENT' && p.status !== 'RUNNING')) {
      this.#append({ event: 'stale-result', packetId: id, gen, merged });
      return { accepted: false, reason: p ? 'stale-generation' : 'unknown-packet' };
    }
    this.#append({ event: 'verdict', packetId: id, gen, merged });
    return { accepted: true };
  }

  recordFailure(id, gen, reason, { rateLimited = false } = {}) {
    const p = this.packet(id);
    if (!p || p.gen !== gen || (p.status !== 'INTENT' && p.status !== 'RUNNING')) {
      this.#append({ event: 'stale-result', packetId: id, gen, failure: reason });
      return { accepted: false, reason: 'stale-generation' };
    }
    this.#append({ event: 'failed', packetId: id, gen, reason, rateLimited });
    return { accepted: true, parked: this.packet(id).status === 'PARKED' };
  }

  /** Give a claimed packet back without counting a failure (for example every route is behind an open breaker). */
  requeue(id, gen, reason) {
    const p = this.packet(id);
    if (!p || p.gen !== gen || (p.status !== 'INTENT' && p.status !== 'RUNNING'))
      return { accepted: false, reason: 'stale-generation' };
    this.#append({ event: 'requeued', packetId: id, gen, reason });
    return { accepted: true };
  }

  park(id, reason) {
    this.#append({ event: 'parked', packetId: id, reason });
  }

  /** The owner's explicit decision to retry a parked packet: counters reset, back in the queue. */
  unpark(id) {
    const p = this.packet(id);
    if (!p || p.status !== 'PARKED') return { accepted: false, reason: 'not-parked' };
    this.#append({ event: 'unparked', packetId: id });
    return { accepted: true };
  }

  /** Record the King receipt for the current generation of an accepted packet; idempotent. */
  recordPublished(id, gen, pemsg) {
    const p = this.packet(id);
    if (p && p.status === 'PUBLISHED' && p.published === pemsg) return { accepted: true, replay: true };
    if (!p || p.gen !== gen || p.status !== 'ACCEPTED') return { accepted: false, reason: 'not-accepted' };
    this.#append({ event: 'published', packetId: id, gen, pemsg });
    return { accepted: true, replay: false };
  }
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Parse NDJSON, tolerating exactly one torn (unterminated, unparsable) final line from a crash mid-write. */
export function parseJournal(text) {
  const lines = text.split('\n');
  const events = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === '') continue;
    try {
      events.push(JSON.parse(lines[i]));
    } catch (error) {
      const isLast = lines.slice(i + 1).every((line) => line === '');
      if (isLast && !text.endsWith('\n')) break;
      throw new Error(`review journal is corrupt at line ${i + 1}: ${error.message}`);
    }
  }
  return events;
}
