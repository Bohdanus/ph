import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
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
 * removed. A ticket is NEVER skipped for its age, so a long-queued waiter keeps its place.
 *
 * Unprovable tickets (the file cannot be read or parsed, or carries no usable pid) cannot be written by this code (creation is atomic),
 * so they mean damage or tampering. They are IGNORED, not waited for: the queue fails open to the old kernel behaviour for that one
 * entry instead of deadlocking every later waiter. A failure to create a ticket at all (read-only directory) is the same: the
 * acquirer proceeds without a ticket.
 *
 * Actors running older code take no ticket and meet the new waiters on the kernel lock; the queue orders only ticket takers.
 */

const TICKET_NAME = /^(\d{12})\.ticket$/;
const MAX_CREATE_ATTEMPTS = 500;

export function ticketDirectory(root, className) {
  return path.join(root, 'tickets', className);
}

function ticketName(seq) {
  return `${String(seq).padStart(12, '0')}.ticket`;
}

function scanSequences(directory) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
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

export function removeTicket(ticket) {
  if (!ticket) return;
  try {
    unlinkSync(ticket.path);
  } catch {
    // Already removed, or never created.
  }
}

/** True/false when the owner's liveness is proven, null when the record cannot be judged. */
export function ticketOwnerLive(record, { tokenOf = processStartToken, cache = null } = {}) {
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0) return null;
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    return true; // EPERM: it exists, we are just not allowed to signal it.
  }
  if (!record.startToken) return true;
  const key = `${record.id}:${record.pid}`;
  if (cache?.has(key)) return cache.get(key);
  const current = tokenOf(record.pid);
  const live = !(current && current !== record.startToken);
  if (live) cache?.set(key, true);
  return live;
}

/**
 * The live tickets of one class in order, after removing the dead ones. `ignored` counts unprovable entries (see the header).
 * Each entry is `{ seq, path, record }`.
 */
export function liveTickets(root, className, options = {}) {
  const directory = ticketDirectory(root, className);
  const entries = scanSequences(directory)
    .sort((a, b) => a - b)
    .map((seq) => ({ seq, path: path.join(directory, ticketName(seq)) }));
  const live = [];
  let ignored = 0;
  for (const entry of entries) {
    let record = null;
    try {
      record = JSON.parse(readFileSync(entry.path, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') continue; // removed between the scan and the read
    }
    const verdict = ticketOwnerLive(record, options);
    if (verdict === false) {
      removeTicket(entry);
      continue;
    }
    if (verdict === null) {
      ignored += 1;
      continue;
    }
    live.push({ ...entry, record });
  }
  return { live, ignored };
}

/** 1-based position of a ticket among the live ones and the number of live tickets, or null when it is not queued. */
export function queuePosition(root, className, ticket, options = {}) {
  if (!ticket) return null;
  const { live } = liveTickets(root, className, options);
  const index = live.findIndex((entry) => entry.seq === ticket.seq && entry.record.id === ticket.id);
  return index < 0 ? null : { position: index + 1, queueLength: live.length };
}

/**
 * Waits until no live ticket is ahead of `ticket`. Resolves 'head', or 'max-wait' when `deadline` (epoch ms) passes first.
 * `onTick({ position, queueLength })` runs at most every `tickMs` while waiting. A ticket that disappeared (it is ours alone to
 * remove) is re-created at the back of the queue instead of letting the waiter starve.
 */
export async function waitForTurn(
  root,
  className,
  ticketRef,
  { deadline = null, pollMs = 250, tickMs = 30_000, onTick = () => {}, cmd = '' } = {}
) {
  const cache = new Map();
  let lastTick = Date.now();
  while (true) {
    const { live } = liveTickets(root, className, { cache });
    let index = live.findIndex(
      (entry) => entry.seq === ticketRef.ticket.seq && entry.record.id === ticketRef.ticket.id
    );
    if (index < 0) {
      const replacement = createTicket(root, className, { cmd });
      if (!replacement) return 'head'; // cannot queue any more: fail open
      ticketRef.ticket = replacement;
      continue;
    }
    if (index === 0) return 'head';
    if (deadline !== null && Date.now() >= deadline) return 'max-wait';
    if (Date.now() - lastTick >= tickMs) {
      lastTick = Date.now();
      onTick({ position: index + 1, queueLength: live.length });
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
