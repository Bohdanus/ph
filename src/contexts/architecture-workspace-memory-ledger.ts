/**
 * PEWORK-274 (ARCH-12-M02): a standalone, checked memory reservation ledger for a multi-photo workspace.
 *
 * PROTOTYPE. It is a pure candidate with an integration interface, not wired into any provider, store or
 * budget module. Its job is to make one rule checkable before the workspace opens a second photo:
 *
 *     live + pending + headroom  <=  the budget the caller supplied
 *
 * at every moment, including while a decode is in flight, after one is cancelled, and when a late
 * completion arrives for work nobody wants any more. There is no fixed device budget and no disk swap in
 * here: the caller supplies `budgetBytes`, and a request that does not fit is REFUSED with the numbers.
 *
 * What it counts, in bytes:
 *   - LIVE: allocations that exist, keyed by an identity (a string or object the caller owns). An
 *     allocation shared by several owners (two layers on one bitmap) is counted ONCE and freed when its last
 *     owner releases it.
 *   - PENDING: a reservation granted for an open or decode that has not produced its allocation yet.
 *   - HEADROOM: extra bytes a pending reservation needs only while it is in flight (the decode buffer next to
 *     the canvas). It is charged with the reservation and dropped when the work finishes.
 *
 * Life of a reservation: `reserve` -> `materialize` (becomes LIVE, headroom dropped) | `fail` (released at
 * once: nothing was built) | `cancel` -> `settle`. Materializing an identity that already exists with a
 * different size is refused (`size-mismatch`) and leaves the reservation pending. A cancelled reservation KEEPS its charge until `settle`,
 * because the worker may still be holding the memory; `materialize` on a cancelled reservation is refused
 * and changes nothing, so a late completion cannot add an allocation nobody asked for.
 *
 * Every size is a safe integer and every sum and product is checked, so a hostile 2^27 x 2^27 header cannot
 * wrap into a small number that fits. `checkInvariants` recomputes every counter from the underlying maps
 * and throws if one disagrees; the tests call it after every operation of seeded random interleavings.
 */

export type AllocationKey = string | object;

export type ReserveRequest = Readonly<{
  /** Who is asking, for diagnostics only. */
  owner: string;
  /** Bytes the allocation will occupy once it exists. At least 1. */
  bytes: number;
  /** Extra bytes held only while the reservation is in flight. Default 0. */
  headroomBytes?: number;
}>;

export type RefusalReason = 'over-budget' | 'invalid-request';

export type ReserveResult =
  | Readonly<{ ok: true; ticket: number; charged: number }>
  | Readonly<{ ok: false; reason: RefusalReason; requested: number; available: number }>;

export type MaterializeResult =
  | Readonly<{ ok: true; shared: boolean }>
  | Readonly<{ ok: false; reason: 'unknown-ticket' | 'cancelled' | 'not-pending' | 'size-mismatch' }>;

export type LedgerSnapshot = Readonly<{
  budgetBytes: number;
  liveBytes: number;
  pendingBytes: number;
  headroomBytes: number;
  chargedBytes: number;
  availableBytes: number;
  liveAllocations: number;
  pendingTickets: number;
  cancellingTickets: number;
}>;

/** What a workspace needs from a ledger; a real integration would depend on this, not on the class. */
export interface WorkspaceMemoryPort {
  reserve(request: ReserveRequest): ReserveResult;
  materialize(ticket: number, key: AllocationKey): MaterializeResult;
  fail(ticket: number): boolean;
  cancel(ticket: number): boolean;
  settle(ticket: number): boolean;
  retain(key: AllocationKey): boolean;
  release(key: AllocationKey): boolean;
  snapshot(): LedgerSnapshot;
}

const isSafeCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** `a + b`, or a RangeError when the sum is not a safe integer. */
export function addChecked(a: number, b: number): number {
  if (!isSafeCount(a) || !isSafeCount(b))
    throw new RangeError(`addChecked needs safe non-negative integers, got ${a} and ${b}`);
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new RangeError(`${a} + ${b} is not a safe integer`);
  return sum;
}

/** `a * b`, or a RangeError when the product is not a safe integer. */
export function multiplyChecked(a: number, b: number): number {
  if (!isSafeCount(a) || !isSafeCount(b))
    throw new RangeError(`multiplyChecked needs safe non-negative integers, got ${a} and ${b}`);
  const product = a * b;
  if (!Number.isSafeInteger(product)) throw new RangeError(`${a} * ${b} is not a safe integer`);
  return product;
}

/** Bytes of a width x height RGBA8 raster; both sides at least 1. */
export function rgba8Bytes(width: number, height: number): number {
  if (!isSafeCount(width) || !isSafeCount(height) || width < 1 || height < 1) {
    throw new RangeError(`raster sides must be integers >= 1, got ${width} x ${height}`);
  }
  return multiplyChecked(multiplyChecked(width, height), 4);
}

type Ticket = { state: 'pending' | 'cancelling' | 'done'; owner: string; bytes: number; headroomBytes: number };
type Live = { bytes: number; owners: number };

export class WorkspaceMemoryLedger implements WorkspaceMemoryPort {
  readonly #budget: number;
  readonly #tickets = new Map<number, Ticket>();
  readonly #live = new Map<AllocationKey, Live>();
  #nextTicket = 1;
  #liveBytes = 0;
  #pendingBytes = 0;
  #headroomBytes = 0;

  constructor(budgetBytes: number) {
    if (!isSafeCount(budgetBytes) || budgetBytes < 1) {
      throw new RangeError(`budgetBytes must be a safe integer >= 1, got ${budgetBytes}`);
    }
    this.#budget = budgetBytes;
  }

  #charged(): number {
    return addChecked(addChecked(this.#liveBytes, this.#pendingBytes), this.#headroomBytes);
  }

  reserve(request: ReserveRequest): ReserveResult {
    const headroom = request.headroomBytes ?? 0;
    if (!isSafeCount(request.bytes) || request.bytes < 1 || !isSafeCount(headroom)) {
      return { ok: false, reason: 'invalid-request', requested: 0, available: this.#budget - this.#charged() };
    }
    const available = this.#budget - this.#charged();
    let requested: number;
    try {
      requested = addChecked(request.bytes, headroom);
    } catch {
      return { ok: false, reason: 'invalid-request', requested: 0, available };
    }
    if (requested > available) return { ok: false, reason: 'over-budget', requested, available };
    const ticket = this.#nextTicket++;
    this.#tickets.set(ticket, {
      state: 'pending',
      owner: request.owner,
      bytes: request.bytes,
      headroomBytes: headroom,
    });
    this.#pendingBytes += request.bytes;
    this.#headroomBytes += headroom;
    return { ok: true, ticket, charged: requested };
  }

  materialize(ticket: number, key: AllocationKey): MaterializeResult {
    const t = this.#tickets.get(ticket);
    if (!t) return { ok: false, reason: 'unknown-ticket' };
    if (t.state === 'cancelling') return { ok: false, reason: 'cancelled' };
    if (t.state !== 'pending') return { ok: false, reason: 'not-pending' };
    const existing = this.#live.get(key);
    // One identity is one allocation with one size. A different size means the caller is confusing two
    // allocations (or lying about one): refuse and leave the reservation pending for `fail` or `cancel`.
    if (existing && existing.bytes !== t.bytes) return { ok: false, reason: 'size-mismatch' };
    this.#dropCharge(t);
    t.state = 'done';
    if (existing) {
      // The allocation already exists: this owner shares it, and its reserved bytes are released.
      existing.owners += 1;
      return { ok: true, shared: true };
    }
    this.#live.set(key, { bytes: t.bytes, owners: 1 });
    this.#liveBytes += t.bytes;
    return { ok: true, shared: false };
  }

  /** The work produced nothing (a failed decode): its whole charge is released at once. */
  fail(ticket: number): boolean {
    const t = this.#tickets.get(ticket);
    if (!t || t.state !== 'pending') return false;
    this.#dropCharge(t);
    t.state = 'done';
    return true;
  }

  /** Stop wanting the result. The charge stays until `settle`: the worker may still hold the memory. */
  cancel(ticket: number): boolean {
    const t = this.#tickets.get(ticket);
    if (!t || t.state !== 'pending') return false;
    t.state = 'cancelling';
    return true;
  }

  /** The worker of a cancelled reservation has finished or acknowledged the stop: release its charge. */
  settle(ticket: number): boolean {
    const t = this.#tickets.get(ticket);
    if (!t || t.state !== 'cancelling') return false;
    this.#dropCharge(t);
    t.state = 'done';
    return true;
  }

  /** Another owner takes a share of an existing allocation. False for an unknown key. */
  retain(key: AllocationKey): boolean {
    const live = this.#live.get(key);
    if (!live) return false;
    live.owners += 1;
    return true;
  }

  /** One owner lets go; the bytes are freed with the last owner. False for an unknown key. */
  release(key: AllocationKey): boolean {
    const live = this.#live.get(key);
    if (!live) return false;
    live.owners -= 1;
    if (live.owners === 0) {
      this.#live.delete(key);
      this.#liveBytes -= live.bytes;
    }
    return true;
  }

  #dropCharge(t: Ticket): void {
    this.#pendingBytes -= t.bytes;
    this.#headroomBytes -= t.headroomBytes;
  }

  snapshot(): LedgerSnapshot {
    const charged = this.#charged();
    let pendingTickets = 0;
    let cancellingTickets = 0;
    for (const t of this.#tickets.values()) {
      if (t.state === 'pending') pendingTickets += 1;
      else if (t.state === 'cancelling') cancellingTickets += 1;
    }
    return {
      budgetBytes: this.#budget,
      liveBytes: this.#liveBytes,
      pendingBytes: this.#pendingBytes,
      headroomBytes: this.#headroomBytes,
      chargedBytes: charged,
      availableBytes: this.#budget - charged,
      liveAllocations: this.#live.size,
      pendingTickets,
      cancellingTickets,
    };
  }

  /** Recompute every counter from the maps and throw when one disagrees or the budget is exceeded. */
  checkInvariants(): void {
    let live = 0;
    for (const entry of this.#live.values()) {
      if (entry.owners < 1 || !isSafeCount(entry.bytes)) throw new Error('ledger: bad live entry');
      live += entry.bytes;
    }
    let pending = 0;
    let headroom = 0;
    for (const t of this.#tickets.values()) {
      if (t.state === 'done') continue;
      pending += t.bytes;
      headroom += t.headroomBytes;
    }
    if (live !== this.#liveBytes) throw new Error(`ledger: live ${this.#liveBytes} != recomputed ${live}`);
    if (pending !== this.#pendingBytes)
      throw new Error(`ledger: pending ${this.#pendingBytes} != recomputed ${pending}`);
    if (headroom !== this.#headroomBytes)
      throw new Error(`ledger: headroom ${this.#headroomBytes} != recomputed ${headroom}`);
    if (this.#liveBytes < 0 || this.#pendingBytes < 0 || this.#headroomBytes < 0)
      throw new Error('ledger: negative counter');
    if (live + pending + headroom > this.#budget) throw new Error('ledger: charged bytes exceed the budget');
  }
}
