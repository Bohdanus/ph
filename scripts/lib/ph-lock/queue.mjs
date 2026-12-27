import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { processStartToken } from '../process-identity.mjs';

/**
 * FIFO ticket queue in front of a lock class (PEWORK-949).
 *
 * The kernel flock the keeper waits on is not a FIFO: when the holder releases, the kernel may wake any waiter. Each acquirer therefore
 * first takes a ticket, a numbered file in `<root>/tickets/<class>/`, and only the LOWEST LIVE ticket may start its keeper and queue
 * on the slot. The next waiter starts its keeper as soon as the head's ticket is removed (the head removes it when it holds the
 * slot), so the slot is handed over from a keeper that is already queued on the flock: no gap at release.
 *
 * Ticket file: `<12-digit sequence>.ticket`, JSON `{ seq, id, pid, startToken, cmd, createdAt }`. It is written to a private temp
 * name and hard-linked to its final name, so a reader never sees a half-written ticket and two creators can never share a number
 * (link fails with EEXIST; the loser retries with a fresh scan). Numbers increase while any ticket is live; they restart from 1 only
 * when the queue is empty, which is harmless because order only matters among live tickets.
 *
 * Liveness is the process identity the holder records already use: the owner pid must exist and, when both tokens are readable, its
 * process start token must equal the one recorded in the ticket (a reused pid is a dead owner). A dead owner's ticket is skipped and
 * removed (compare-and-delete: the file is re-read and its id checked first, so a ticket re-created under the same number by a live
 * owner is never removed). A ticket is NEVER skipped for the age of its creation, so a long-queued waiter keeps its place.
 *
 * Second, weaker rule: heartbeat. A live but STOPPED owner (SIGSTOP, Ctrl-Z, a frozen VM) would otherwise hold the head forever
 * while the slot is free. Every waiter refreshes the mtime of its own ticket on a timer (the mtime is only the carrier). Observers
 * never compare that mtime with the wall clock: they remember, per ticket id, the mtime they last saw and the MONOTONIC time they
 * first saw it, and judge a ticket stale only when the same mtime has been seen unchanged for `PH_LOCK_TICKET_STALE_MS` (default
 * 60 s) of monotonic time. A wall-clock step, or a laptop sleep (the monotonic clock does not run while asleep), therefore cannot
 * make every ticket look stale at once. A stale ticket is skipped for turn-taking by the others, not deleted (its owner is alive);
 * when its owner resumes and beats again, the next observation sees a new mtime and it is eligible again, keeping its number if the
 * file is still there. Safety never depends on this: if two keepers end up queued on the slot, the kernel flock still lets exactly
 * one hold it.
 *
 * Malformed records are ignored because creation is atomic. Filesystem read failures can hide live tickets,
 * so waiters retry them a bounded number of times before logging a fallback to kernel ordering. A failure to
 * create a ticket also falls back to the kernel lock with a diagnostic.
 *
 * Actors running older code take no ticket and meet the new waiters on the kernel lock; the queue orders only ticket takers.
 */

const TICKET_NAME = /^(\d{12})\.ticket$/;
const MAX_CREATE_ATTEMPTS = 500;
export const MAX_RECREATIONS = 10;
const MAX_QUEUE_READ_FAILURES = 3;

export function ticketDirectory(root, className) {
  return path.join(root, 'tickets', className);
}

function ticketName(seq) {
  return `${String(seq).padStart(12, '0')}.ticket`;
}

function scanSequences(directory) {
  const names = readdirSync(directory);
  return names.flatMap((name) => {
    const match = TICKET_NAME.exec(name);
    return match ? [Number(match[1])] : [];
  });
}

/** Creates the next ticket atomically. Returns `{ seq, id, path }`, or null when no ticket could be created (fail open). */
export function createTicket(root, className, { cmd = '', pid = process.pid, startToken = null } = {}) {
  const directory = ticketDirectory(root, className);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const id = `${pid}-${randomUUID()}`;
  const temp = path.join(directory, `.tmp-${id}`);
  try {
    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
      const sequences = scanSequences(directory);
      const seq = (sequences.length ? Math.max(...sequences) : 0) + 1;
      const record = { seq, id, pid, startToken, cmd, createdAt: new Date().toISOString() };
      const fd = openSync(temp, 'w', 0o600);
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
      } finally {
        closeSync(fd);
      }
      const finalPath = path.join(directory, ticketName(seq));
      try {
        linkSync(temp, finalPath);
        return { seq, id, path: finalPath };
      } catch (error) {
        if (error?.code !== 'EEXIST') return null;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // The temp name is private to this call.
    }
  }
}

const DEFAULT_STALE_MS = 60_000;
const MIN_STALE_MS = 5_000;
const MAX_STALE_MS = 6 * 3_600_000;

/** `PH_LOCK_TICKET_STALE_MS`, clamped to a sane range; the default when unset or not a number. */
export function parseTicketStaleMs(env = process.env) {
  const raw = env.PH_LOCK_TICKET_STALE_MS;
  if (raw === undefined || raw === '' || !Number.isFinite(Number(raw))) return DEFAULT_STALE_MS;
  return Math.min(MAX_STALE_MS, Math.max(MIN_STALE_MS, Math.round(Number(raw))));
}

/** 'gone' (no file, or another ticket's file), 'present', or 'unreadable' (the file exists but cannot be read or parsed). */
function readTicket(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT'
      ? { state: 'gone', record: null }
      : { state: 'io-error', record: null, code: error?.code };
  }
  try {
    return { state: 'present', record: JSON.parse(text) };
  } catch {
    return { state: 'unreadable', record: null };
  }
}

function removeTicketOnce(ticket, allowUnreadable, beforeUnlink) {
  const current = readTicket(ticket.path);
  if (current.state === 'gone') return { state: 'gone' };
  if (current.state === 'present' && current.record?.id !== ticket.id) return { state: 'replaced' };
  if (current.state === 'io-error' && (!allowUnreadable || !['EACCES', 'EPERM'].includes(current.code))) {
    return { state: 'unresolved', code: current.code };
  }
  if (current.state === 'unreadable' && !allowUnreadable) return { state: 'unresolved' };
  beforeUnlink?.(ticket);
  try {
    unlinkSync(ticket.path);
    return { state: 'removed' };
  } catch (error) {
    return error?.code === 'ENOENT' ? { state: 'gone' } : { state: 'unresolved', code: error?.code };
  }
}

/**
 * Verify the ticket's ID before removal, except for the existing owner-only unreadable-file policy.
 * On descriptor pressure, an owner retries once and requires readable identity before unlinking again.
 * `beforeUnlink` is a test seam between the identity check and the unlink.
 */
export function removeTicket(ticket, { owner = false, beforeUnlink = null } = {}) {
  if (!ticket) return { state: 'gone' };
  const first = removeTicketOnce(ticket, owner, beforeUnlink);
  if (!owner || first.state !== 'unresolved' || !['EMFILE', 'ENFILE'].includes(first.code)) return first;
  return removeTicketOnce(ticket, false, beforeUnlink);
}

/**
 * Heartbeat: refreshes the mtime of the caller's own ticket, only while the file still holds that ticket's id (a ticket another owner
 * re-created under the same number is never touched). Never creates a file.
 */
export function touchTicket(ticket, now = Date.now) {
  if (!ticket) return false;
  const current = readTicket(ticket.path);
  if (current.state !== 'present' || current.record?.id !== ticket.id) return false;
  try {
    const when = new Date(now());
    utimesSync(ticket.path, when, when);
    return true;
  } catch {
    return false;
  }
}

/** True/false when the owner's liveness is proven, null when the record cannot be judged. */
export function ticketOwnerLive(record, { tokenOf = processStartToken, cache = null } = {}) {
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0) return null;
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    // A readable start token can still disprove identity after a denied signal.
    // Unknown signal errors never establish death on their own.
  }
  if (!record.startToken) return true;
  const key = `${record.id}:${record.pid}`;
  if (cache?.has(key)) return cache.get(key);
  const current = tokenOf(record.pid);
  const live = !(current && current !== record.startToken);
  if (live) cache?.set(key, true);
  return live;
}

/** Removes temp files (`.tmp-<pid>-...`) left by a creator that died between writing and linking. */
function sweepTemps(directory) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^\.tmp-(\d+)-/.exec(name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if (error?.code !== 'ESRCH') continue;
      try {
        unlinkSync(path.join(directory, name));
      } catch {
        // Another scanner removed it.
      }
    }
  }
}

/**
 * The live tickets of one class in order, after removing the dead ones. `ignored` counts unprovable entries (see the header).
 * Each entry is `{ seq, path, record, stale }`; `stale` is true when the owner's heartbeat is older than `staleMs` (such an entry is
 * kept but does not hold anyone back). `observed` (a Map kept by the caller across scans) is what makes staleness
 * possible at all: without it nothing is ever stale. `monotonic` and `beforeReap` are test seams.
 */
export function liveTickets(root, className, options = {}) {
  const {
    monotonic = () => performance.now(),
    staleMs = DEFAULT_STALE_MS,
    beforeReap = null,
    observed = null,
  } = options;
  const directory = ticketDirectory(root, className);
  sweepTemps(directory);
  let sequences;
  try {
    sequences = scanSequences(directory);
  } catch (error) {
    return { live: [], ignored: 0, uncertain: [], scanError: error?.code ?? 'UNKNOWN' };
  }
  const entries = sequences.sort((a, b) => a - b).map((seq) => ({ seq, path: path.join(directory, ticketName(seq)) }));
  const live = [];
  let ignored = 0;
  const uncertain = [];
  for (const entry of entries) {
    const { state, record } = readTicket(entry.path);
    if (state === 'gone') continue; // removed between the scan and the read
    if (state === 'io-error') {
      uncertain.push(entry.seq);
      ignored += 1;
      continue;
    }
    const verdict = ticketOwnerLive(record, options);
    if (verdict === false) {
      beforeReap?.(entry);
      removeTicket({ ...entry, id: record.id });
      continue;
    }
    if (verdict === null) {
      ignored += 1;
      continue;
    }
    let stale = false;
    try {
      const mtimeMs = statSync(entry.path).mtimeMs;
      const at = monotonic();
      const seen = observed?.get(record.id);
      if (observed && (!seen || seen.mtimeMs !== mtimeMs)) observed.set(record.id, { mtimeMs, since: at });
      else if (seen) stale = staleMs > 0 && at - seen.since >= staleMs;
    } catch {
      // Removed meanwhile: treat as fresh, the next scan drops it.
    }
    live.push({ ...entry, record, stale });
  }
  if (observed) {
    const present = new Set(live.map((entry) => entry.record.id));
    for (const id of observed.keys()) if (!present.has(id)) observed.delete(id);
  }
  return { live, ignored, uncertain, scanError: null };
}

/** The place of `ticket` among live tickets: only fresh tickets with a lower number are ahead of it. */
function placeIn(live, ticket) {
  const own = live.some((entry) => entry.seq === ticket.seq && entry.record.id === ticket.id);
  const ahead = live.filter((entry) => entry.seq < ticket.seq && !entry.stale).length;
  const queueLength = live.filter((entry) => !entry.stale || entry.record.id === ticket.id).length;
  return { own, ahead, position: ahead + 1, queueLength: Math.max(queueLength, ahead + 1) };
}

/** 1-based position of a ticket among the live ones and the number of live tickets, or null when it is not queued. */
export function queuePosition(root, className, ticket, options = {}) {
  if (!ticket) return null;
  const place = placeIn(liveTickets(root, className, options).live, ticket);
  return place.own ? { position: place.position, queueLength: place.queueLength } : null;
}

/**
 * Waits until no fresh live ticket is ahead of `ticket`. Resolves 'head', or 'max-wait' when `deadline` (epoch ms) passes first.
 * `onTick({ position, queueLength })` runs at most every `tickMs` while waiting. The ticket is re-created at the back of the queue
 * ONLY when its file is gone (or now holds another ticket); a file that exists but cannot be read keeps its place, because a
 * replacement would leave the unreadable original ahead of it and wedge the line.
 */
export async function waitForTurn(
  root,
  className,
  ticketRef,
  {
    deadline = null,
    pollMs = 250,
    tickMs = 30_000,
    onTick = () => {},
    cmd = '',
    startToken = null,
    log = null,
    onRecreate = null,
    observed = new Map(),
    ...liveOptions
  } = {}
) {
  const cache = new Map();
  let lastTick = Date.now();
  let recreated = 0;
  let failedScans = 0;
  while (true) {
    const ticket = ticketRef.ticket;
    const { live, uncertain, scanError } = liveTickets(root, className, { cache, observed, ...liveOptions });
    const place = placeIn(live, ticket);
    // A failed listing or a lower unreadable file can hide an earlier waiter.
    // Retry briefly, then explicitly fall back to the kernel lock alone.
    if (scanError || uncertain.some((seq) => seq < ticket.seq)) {
      failedScans += 1;
      if (deadline !== null && Date.now() >= deadline) return 'max-wait';
      if (failedScans >= MAX_QUEUE_READ_FAILURES) {
        log?.('ticket queue: cannot read queue reliably; continuing without queue ordering');
        return 'unordered';
      }
      const delay = deadline === null ? pollMs : Math.max(1, Math.min(pollMs, deadline - Date.now()));
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (place.own) {
      failedScans = 0;
      recreated = 0;
    }
    if (!place.own) {
      const current = readTicket(ticket.path);
      const gone = current.state === 'gone' || (current.state === 'present' && current.record?.id !== ticket.id);
      if (current.state === 'io-error' && place.ahead === 0) {
        // The own ticket may still exist. Retry without recreating it.
        failedScans += 1;
        if (deadline !== null && Date.now() >= deadline) return 'max-wait';
        if (failedScans >= MAX_QUEUE_READ_FAILURES) {
          log?.('ticket queue: cannot read own ticket reliably; continuing without queue ordering');
          return 'unordered';
        }
        const delay = deadline === null ? pollMs : Math.max(1, Math.min(pollMs, deadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      if (gone) {
        removeTicket(ticket, { owner: true });
        // Bounded: a replacement that is itself never seen (a hostile or broken directory) must not spin forever.
        recreated += 1;
        const replacement = recreated > MAX_RECREATIONS ? null : createTicket(root, className, { cmd, startToken });
        if (!replacement) {
          // Fail open: the kernel lock alone decides from here. Said once, because the ordering guarantee is gone for this waiter.
          log?.(
            recreated > MAX_RECREATIONS
              ? `ticket queue: ${MAX_RECREATIONS} replacement tickets were never seen; continuing without queue ordering`
              : 'ticket queue: cannot create a ticket; continuing without queue ordering'
          );
          return 'unordered';
        }
        onRecreate?.(replacement);
        ticketRef.ticket = replacement;
        continue;
      }
    }
    if (place.ahead === 0) return 'head';
    if (deadline !== null && Date.now() >= deadline) return 'max-wait';
    if (Date.now() - lastTick >= tickMs) {
      lastTick = Date.now();
      onTick({ position: place.position, queueLength: place.queueLength });
    }
    const remaining = deadline === null ? pollMs : Math.max(1, Math.min(pollMs, deadline - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, remaining + Math.floor(Math.random() * 25)));
  }
}

/** The queue part of the periodic wait line: `, queue position 2 of 4`, or an empty string when the waiter holds no ticket. */
export function formatQueuePlace({ position, queueLength } = {}) {
  return Number.isInteger(position) && Number.isInteger(queueLength)
    ? `, queue position ${position} of ${queueLength}`
    : '';
}
