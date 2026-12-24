/**
 * PEWORK-274: a pure memory ledger for a RAM-only workspace, so that opening a photo is admitted or
 * refused BEFORE its pixels are decoded, and never over a budget the caller supplied.
 *
 * WHAT IT IS. A counting model with no allocation in it: it never touches a canvas, a bitmap or a
 * worker. A caller (the future workspace opener) asks it for room, does its decode, and tells it what
 * happened. It answers "is there room" from four counters that always add up:
 *
 *   committed = live + unmaterialized + headroom      and      committed <= budget      always.
 *
 *   - `live`: bytes of allocations that exist, counted ONCE per identity however many layers,
 *     sessions or history entries share it (identity is the caller's: a string, a bitmap object).
 *   - `unmaterialized`: the final bytes promised to a decode that has not finished.
 *   - `headroom`: the extra a decode needs while it runs (an encoded copy beside the pixels, a
 *     second buffer) and gives back when it finishes. Reserved at the start, so the PEAK fits.
 *
 * THE LIFE OF ONE OPEN.
 *   reserve(final, peakExtra)  -> a `Reservation` (or a typed refusal that changed nothing)
 *   reservation.materialize(identity)   decode finished: `unmaterialized` becomes `live` under an
 *                                       identity; `headroom` is given back; an identity already live
 *                                       is SHARED and costs no additional bytes; one exact release capability is returned
 *   reservation.fail()                  decode failed: nothing was allocated, all bytes come back now
 *   reservation.cancel()                the user closed it: the bytes are KEPT, because a decode that
 *                                       is already running still holds the memory
 *   reservation.drain()                 the decode has actually stopped: now the bytes come back
 * A completion that arrives AFTER cancel is `materialize` on a cancelled reservation: refused with
 * `cancelled`, nothing changes, and the caller drops its result and drains.
 *
 * Metadata also has a finite logical ceiling, so zero-byte allocations, shared holders and pending reservations cannot
 * grow without bound. Each open reservation reserves three metadata units: itself and the worst-case allocation + holder
 * it may materialize.
 *
 * WHAT IT IS NOT. No device budget (the caller supplies one: a fixed number here would be a guess),
 * no disk swap, no eviction policy, no queue (a refusal is a refusal; whether to wait or to ask the
 * user to close something is the caller's), no integration with any existing module. It does not
 * measure real memory: a host's allocation, GPU copies and the browser's own overhead are separate
 * questions, and bytes here are the RGBA8 product the caller states.
 *
 * REUSE VERDICT (PEWORK-274 asked to inventory first). `src/engine/raster/content-store.ts` has a
 * budget, but over content-addressed immutable tiles with pins and eviction to a backing store: a
 * different thing. `src/engine/backends/webgpu/atlas-allocator.ts` and `composite-cache.ts` account
 * GPU atlas slots. Neither counts a decoded bitmap by identity or reserves peak headroom, and there
 * was no checked-arithmetic helper to reuse, so these are new.
 */

/** The largest byte count this model will represent: counters stay exact safe integers. */
export const MAX_LEDGER_BYTES = Number.MAX_SAFE_INTEGER;

/** Maximum logical metadata units: allocation identities + holder tokens + 3 units per open reservation. */
export const MAX_LEDGER_METADATA_UNITS = 16_384;

export type LedgerErrorCode =
  | 'invalid-size'
  | 'invalid-budget'
  | 'overflow'
  | 'over-budget'
  | 'cancelled'
  | 'settled'
  | 'not-cancelled'
  | 'size-mismatch'
  | 'unknown-identity'
  | 'ambiguous-release'
  | 'metadata-limit';

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;
  /** For `over-budget`: what was asked for and what was left. Otherwise absent. */
  readonly needed?: number;
  readonly available?: number;

  constructor(code: LedgerErrorCode, message: string, extra: { needed?: number; available?: number } = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    if (extra.needed !== undefined) this.needed = extra.needed;
    if (extra.available !== undefined) this.available = extra.available;
  }
}

const isByteCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * `String(value)` that cannot throw, for a refusal message about a value of unknown type: `String` throws on an
 * object with no prototype (`Object.create(null)`) or whose `toString` throws, and a refusal that throws is no refusal.
 */
export const describeValue = (value: unknown): string => {
  try {
    return String(value);
  } catch {
    return `[${typeof value} with no string form]`;
  }
};

/** A byte count: a non-negative safe integer, or `invalid-size`. */
export const checkedBytes = (value: unknown, label = 'bytes'): number => {
  if (!isByteCount(value)) {
    throw new LedgerError('invalid-size', `${label} must be a non-negative safe integer, got ${describeValue(value)}`);
  }
  return value;
};

/** `a + b`, exactly, or `overflow` when the sum is not a safe integer. */
export const checkedAdd = (a: number, b: number): number => {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new LedgerError('overflow', `${a} + ${b} is not a safe integer`);
  return sum;
};

/** `a * b`, exactly, or `overflow` when the product is not a safe integer. */
export const checkedMul = (a: number, b: number): number => {
  const product = a * b;
  if (!Number.isSafeInteger(product)) throw new LedgerError('overflow', `${a} * ${b} is not a safe integer`);
  return product;
};

/**
 * The RGBA8 size of a `width` x `height` raster: both positive safe integers, and the product
 * `width * height * 4` a safe integer. Every step is checked, because `width * height` can be safe
 * while the bytes are not (2^26 x 2^26 is 2^52 pixels and 2^54 bytes).
 */
export const rgba8Bytes = (width: number, height: number): number => {
  if (!Number.isSafeInteger(width) || width < 1) {
    throw new LedgerError('invalid-size', `width must be a positive safe integer, got ${describeValue(width)}`);
  }
  if (!Number.isSafeInteger(height) || height < 1) {
    throw new LedgerError('invalid-size', `height must be a positive safe integer, got ${describeValue(height)}`);
  }
  return checkedMul(checkedMul(width, height), 4);
};

/** An allocation's identity: any value two holders can agree is the same memory. */
export type AllocationIdentity = string | object;

const holderCapabilityBrand: unique symbol = Symbol('WorkspaceMemoryLedger.HolderCapability');

/** Opaque, per-acquisition authority to release exactly one holder reference. */
export type HolderCapability = Readonly<{
  readonly [holderCapabilityBrand]: true;
  release(): boolean;
}>;

export type LedgerSnapshot = Readonly<{
  budgetBytes: number;
  liveBytes: number;
  /** Final bytes of decodes not yet materialized, cancelled-but-undrained ones included. */
  unmaterializedBytes: number;
  /** Peak extra bytes of those same decodes. */
  headroomBytes: number;
  /** What `reserve` can still grant: budget - (live + unmaterialized + headroom). */
  availableBytes: number;
  /** The part of `unmaterialized + headroom` held by cancelled, undrained reservations. */
  cancelledBytes: number;
  liveAllocations: number;
  openReservations: number;
}>;

/** What `tryReserve` answers: a reservation, or the refusal with its numbers. Never throws for a bad request. */
export type TryReserveResult =
  | Readonly<{ ok: true; reservation: Reservation }>
  | Readonly<{ ok: false; code: LedgerErrorCode; message: string; needed?: number; available?: number }>;

/**
 * How a reservation settles with its ledger. The settlement used to be three public `@internal` methods on the ledger,
 * callable by anyone: `materializeReservation` after `cancel()` moved the charge to live while the cancelled counters
 * stayed, `markCancelled` twice counted the bytes twice, `releaseReservation` on a pending reservation ended it behind
 * its back. They are now private members of the ledger, reached only through this module-level object, which is filled
 * by the ledger class itself and is not exported. A `Reservation` calls it directly (no property of the ledger is
 * looked up, so patching the ledger or its prototype can neither intercept nor replay a settlement), and every
 * counter moves exactly once, through the reservation's own state machine.
 */
type Settler = {
  materialize(ledger: WorkspaceMemoryLedger, reservation: Reservation, identity: AllocationIdentity): HolderCapability;
  release(ledger: WorkspaceMemoryLedger, reservation: Reservation): void;
  cancel(ledger: WorkspaceMemoryLedger, reservation: Reservation): void;
};
let settle: Settler;

type ReservationState = 'pending' | 'materialized' | 'failed' | 'cancelled' | 'drained';

export class Reservation {
  readonly #finalBytes: number;
  readonly #peakExtraBytes: number;
  #state: ReservationState = 'pending';
  readonly #ledger: WorkspaceMemoryLedger;

  /** @internal use `WorkspaceMemoryLedger.reserve`. */
  constructor(ledger: WorkspaceMemoryLedger, finalBytes: number, peakExtraBytes: number) {
    this.#ledger = ledger;
    this.#finalBytes = finalBytes;
    this.#peakExtraBytes = peakExtraBytes;
  }

  /** Fixed at grant time and refused a runtime write. Informational: the ledger settles from its own record, not from this. */
  get finalBytes(): number {
    return this.#finalBytes;
  }

  get peakExtraBytes(): number {
    return this.#peakExtraBytes;
  }

  get state(): ReservationState {
    return this.#state;
  }

  /**
   * The decode finished. Refused with `cancelled` after `cancel` (nothing changes: the caller drops
   * its result and drains) and with `settled` once the reservation has ended another way.
   */
  materialize(identity: AllocationIdentity): HolderCapability {
    if (this.#state === 'cancelled') {
      throw new LedgerError('cancelled', 'the reservation was cancelled; discard the result and drain it');
    }
    if (this.#state !== 'pending') throw new LedgerError('settled', `the reservation is already ${this.#state}`);
    const capability = settle.materialize(this.#ledger, this, identity);
    this.#state = 'materialized';
    return capability;
  }

  /** The decode failed: nothing exists, so everything is given back at once. Also ends a cancelled one. */
  fail(): void {
    if (this.#state !== 'pending' && this.#state !== 'cancelled') {
      throw new LedgerError('settled', `the reservation is already ${this.#state}`);
    }
    settle.release(this.#ledger, this);
    this.#state = 'failed';
  }

  /** Stop wanting the result. The bytes stay reserved until {@link drain}. Idempotent. */
  cancel(): void {
    if (this.#state === 'cancelled') return;
    if (this.#state !== 'pending') throw new LedgerError('settled', `the reservation is already ${this.#state}`);
    settle.cancel(this.#ledger, this);
    this.#state = 'cancelled';
  }

  /** The cancelled decode has stopped and holds nothing: give the bytes back. Idempotent once drained. */
  drain(): void {
    if (this.#state === 'drained') return;
    if (this.#state !== 'cancelled')
      throw new LedgerError('not-cancelled', 'only a cancelled reservation can be drained');
    settle.release(this.#ledger, this);
    this.#state = 'drained';
  }
}

type LiveEntry = { bytes: number; holders: Set<HolderCapability> };

export class WorkspaceMemoryLedger {
  readonly #budgetBytes: number;
  #live = 0;
  #unmaterialized = 0;
  #headroom = 0;
  #cancelled = 0;
  readonly #allocations = new Map<AllocationIdentity, LiveEntry>();
  /** Holder tokens are indexed by their allocation; weak values are deleted when a token is released. */
  readonly #holderIdentities = new WeakMap<HolderCapability, AllocationIdentity>();
  #holderCount = 0;
  /**
   * Each open reservation with the sizes the LEDGER recorded when it granted it. Every settlement reads these, never
   * the reservation's public getters: those sit on a prototype and can be shadowed on an instance or patched, and a
   * counter moved by a shadowed value (400 reserved, 1 subtracted) leaks the difference for good.
   */
  readonly #open = new Map<Reservation, { readonly finalBytes: number; readonly peakExtraBytes: number }>();
  readonly #cancelledReservations = new Set<Reservation>();

  /** `budgetBytes`: a safe integer the caller chose; this model has no opinion about the device. */
  constructor(budgetBytes: number) {
    if (!isByteCount(budgetBytes)) {
      throw new LedgerError(
        'invalid-budget',
        `the budget must be a non-negative safe integer, got ${describeValue(budgetBytes)}`
      );
    }
    this.#budgetBytes = budgetBytes;
    // Keep the readable public value non-shadowable; accounting uses the private slot regardless.
    Object.defineProperty(this, 'budgetBytes', {
      enumerable: true,
      configurable: false,
      get: () => this.#budgetBytes,
    });
  }

  get budgetBytes(): number {
    return this.#budgetBytes;
  }

  snapshot(): LedgerSnapshot {
    const committed = this.#live + this.#unmaterialized + this.#headroom;
    return Object.freeze({
      budgetBytes: this.#budgetBytes,
      liveBytes: this.#live,
      unmaterializedBytes: this.#unmaterialized,
      headroomBytes: this.#headroom,
      availableBytes: this.#budgetBytes - committed,
      cancelledBytes: this.#cancelled,
      liveAllocations: this.#allocations.size,
      openReservations: this.#open.size,
    });
  }

  /** Room for `finalBytes` that stays and `peakExtraBytes` that is needed only while decoding. */
  reserve(finalBytes: number, peakExtraBytes = 0): Reservation {
    checkedBytes(finalBytes, 'finalBytes');
    checkedBytes(peakExtraBytes, 'peakExtraBytes');
    this.#requireMetadataCapacity(3, 'a reservation and its worst-case materialized holder');
    const available = this.#budgetBytes - (this.#live + this.#unmaterialized + this.#headroom);
    // Both operands are safe integers, so their sum is exact below 2^53 and, above it, rounds to a
    // value no smaller than 2^53 - which is larger than any budget (itself a safe integer). The one
    // comparison is therefore correct for every input and no separate overflow check is needed.
    const needed = finalBytes + peakExtraBytes;
    if (needed > available) {
      throw new LedgerError('over-budget', `needs ${needed} bytes, ${available} available`, {
        needed,
        available,
      });
    }
    const reservation = new Reservation(this, finalBytes, peakExtraBytes);
    this.#unmaterialized += finalBytes;
    this.#headroom += peakExtraBytes;
    this.#open.set(reservation, { finalBytes, peakExtraBytes });
    return reservation;
  }

  /**
   * `reserve` for a caller that asks "may I open this?" and wants an answer, not an exception: the same
   * grant, or `{ ok: false, code, message }` for a refusal. Codes include `invalid-size`, `over-budget`, and
   * `metadata-limit`; only `over-budget` also carries byte-valued `needed` and `available`. An over-large sum
   * is reported by `reserve` as `over-budget` (never `overflow`), so `overflow` is not an answer here.
   * Nothing else is swallowed: a defect in the ledger itself still throws.
   */
  tryReserve(finalBytes: number, peakExtraBytes = 0): TryReserveResult {
    try {
      return { ok: true, reservation: this.reserve(finalBytes, peakExtraBytes) };
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      return {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.needed !== undefined ? { needed: error.needed } : {}),
        ...(error.available !== undefined ? { available: error.available } : {}),
      };
    }
  }

  /**
   * Recompute every counter from the structures that own the facts (the allocation map, the open and
   * cancelled reservation sets) and throw if one disagrees or the budget is exceeded. For tests and for
   * a host that wants a cheap tripwire; `snapshot()` stays a plain read of the counters.
   */
  assertConsistent(): void {
    let live = 0;
    let holderCount = 0;
    for (const [identity, entry] of this.#allocations) {
      if (entry.holders.size < 1) throw new Error('ledger: a live allocation has no holder');
      for (const holder of entry.holders) {
        if (this.#holderIdentities.get(holder) !== identity)
          throw new Error('ledger: a holder capability does not point back to its allocation');
      }
      holderCount += entry.holders.size;
      live += entry.bytes;
    }
    let unmaterialized = 0;
    let headroom = 0;
    for (const record of this.#open.values()) {
      unmaterialized += record.finalBytes;
      headroom += record.peakExtraBytes;
    }
    let cancelled = 0;
    for (const r of this.#cancelledReservations) {
      const record = this.#open.get(r);
      if (!record) throw new Error('ledger: a cancelled reservation is not open');
      cancelled += record.finalBytes + record.peakExtraBytes;
    }
    const mismatch = (name: string, counter: number, actual: number) => {
      if (counter !== actual) throw new Error(`ledger: ${name} counter ${counter} != recomputed ${actual}`);
    };
    mismatch('live', this.#live, live);
    mismatch('unmaterialized', this.#unmaterialized, unmaterialized);
    mismatch('headroom', this.#headroom, headroom);
    mismatch('cancelled', this.#cancelled, cancelled);
    mismatch('holders', this.#holderCount, holderCount);
    if (live + unmaterialized + headroom > this.#budgetBytes)
      throw new Error('ledger: committed bytes exceed the budget');
    if (this.#metadataUnits() > MAX_LEDGER_METADATA_UNITS)
      throw new Error('ledger: metadata entries exceed the configured ceiling');
  }

  /**
   * Allocations that already exist (an open session being brought under the ledger). Subject to the
   * byte and metadata budgets: a refusal changes nothing. A known identity is shared and costs one holder token.
   */
  adopt(identity: AllocationIdentity, bytes: number): HolderCapability {
    checkedBytes(bytes, 'bytes');
    const known = this.#allocations.get(identity);
    if (known) {
      if (known.bytes !== bytes) {
        throw new LedgerError('size-mismatch', `the allocation is ${known.bytes} bytes, not ${bytes}`);
      }
      this.#requireMetadataCapacity(1, 'a shared holder');
      const capability = this.#newHolderCapability(identity);
      known.holders.add(capability);
      this.#holderCount += 1;
      return capability;
    }
    this.#requireMetadataCapacity(2, 'an allocation and its holder');
    const available = this.#budgetBytes - (this.#live + this.#unmaterialized + this.#headroom);
    if (bytes > available) {
      throw new LedgerError('over-budget', `needs ${bytes} bytes, ${available} available`, {
        needed: bytes,
        available,
      });
    }
    const capability = this.#newHolderCapability(identity);
    this.#allocations.set(identity, { bytes, holders: new Set([capability]) });
    this.#holderCount += 1;
    this.#live += bytes;
    return capability;
  }

  /**
   * Release by identity, for a direct caller that is the identity's ONLY holder. It retires that holder's capability.
   * An identity does not say which holder is letting go, so with two or more it is refused with `ambiguous-release` and
   * nothing changes: each holder must release the capability `adopt` or `Reservation.materialize` gave it.
   *
   * UNSUPPORTED: a second raw release by a holder that already let go, after someone else acquired the same identity.
   * The new holder is then the only one, so the call cannot be told from its own and ends it. Only the capability can
   * tell them apart; use it wherever an identity can be acquired again.
   */
  release(identity: AllocationIdentity): void {
    const entry = this.#allocations.get(identity);
    if (!entry) throw new LedgerError('unknown-identity', 'no live allocation has that identity');
    if (entry.holders.size > 1) {
      throw new LedgerError(
        'ambiguous-release',
        `the identity has ${entry.holders.size} holders; release the capability each acquisition returned`
      );
    }
    const capability = entry.holders.values().next().value as HolderCapability | undefined;
    if (!capability) throw new Error('ledger: live allocation is missing its holder capability');
    capability.release();
  }

  /** Release exactly the reference named by a capability; stale and foreign capabilities are harmless no-ops. */
  #releaseHolderCapability(capability: HolderCapability): boolean {
    // `has`, not the value: `undefined` passed as an identity would otherwise stay charged forever.
    if (!this.#holderIdentities.has(capability)) return false;
    const identity = this.#holderIdentities.get(capability) as AllocationIdentity;
    const entry = this.#allocations.get(identity);
    if (!entry || !entry.holders.delete(capability)) {
      this.#holderIdentities.delete(capability);
      return false;
    }
    this.#holderIdentities.delete(capability);
    this.#holderCount -= 1;
    if (entry.holders.size === 0) {
      this.#allocations.delete(identity);
      this.#live -= entry.bytes;
    }
    return true;
  }

  static {
    const own = (ledger: WorkspaceMemoryLedger): WorkspaceMemoryLedger => {
      // A reservation built over something that is not a ledger has nothing to settle with. `#open in x` throws a
      // TypeError for a primitive, so refuse those first and let every caller see a LedgerError.
      const isObject = (typeof ledger === 'object' && ledger !== null) || typeof ledger === 'function';
      if (!isObject || !(#open in ledger))
        throw new LedgerError('settled', 'this reservation was not granted by a ledger');
      return ledger;
    };
    settle = {
      materialize: (ledger, reservation, identity) => own(ledger).#materializeReservation(reservation, identity),
      release: (ledger, reservation) => own(ledger).#releaseReservation(reservation),
      cancel: (ledger, reservation) => own(ledger).#markCancelled(reservation),
    };
  }

  /** A reservation this ledger granted and has not yet ended; anything else would corrupt the counters. */
  #requireOpen(reservation: Reservation): { readonly finalBytes: number; readonly peakExtraBytes: number } {
    const record = this.#open.get(reservation);
    if (!record) {
      throw new LedgerError('settled', 'this reservation was not granted by this ledger, or has already ended');
    }
    return record;
  }

  #materializeReservation(reservation: Reservation, identity: AllocationIdentity): HolderCapability {
    const { finalBytes, peakExtraBytes } = this.#requireOpen(reservation);
    const known = this.#allocations.get(identity);
    if (known && known.bytes !== finalBytes) {
      // Checked before anything moves, so the reservation stays pending and can still be failed.
      throw new LedgerError(
        'size-mismatch',
        `the identity is ${known.bytes} bytes live, the reservation was for ${finalBytes}`
      );
    }
    const capability = this.#newHolderCapability(identity);
    this.#open.delete(reservation);
    this.#unmaterialized -= finalBytes;
    this.#headroom -= peakExtraBytes;
    if (known) {
      known.holders.add(capability); // shared: the memory already exists and is already counted
      this.#holderCount += 1;
      return capability;
    }
    this.#allocations.set(identity, { bytes: finalBytes, holders: new Set([capability]) });
    this.#holderCount += 1;
    this.#live += finalBytes;
    return capability;
  }

  #releaseReservation(reservation: Reservation): void {
    const { finalBytes, peakExtraBytes } = this.#requireOpen(reservation);
    this.#open.delete(reservation);
    this.#unmaterialized -= finalBytes;
    this.#headroom -= peakExtraBytes;
    if (this.#cancelledReservations.delete(reservation)) {
      this.#cancelled -= finalBytes + peakExtraBytes;
    }
  }

  #markCancelled(reservation: Reservation): void {
    const { finalBytes, peakExtraBytes } = this.#requireOpen(reservation);
    this.#cancelledReservations.add(reservation);
    this.#cancelled += finalBytes + peakExtraBytes;
  }

  #newHolderCapability(identity: AllocationIdentity): HolderCapability {
    let spent = false;
    const capability: HolderCapability = Object.freeze({
      [holderCapabilityBrand]: true as const,
      release: () => {
        if (spent) return false;
        spent = true;
        return this.#releaseHolderCapability(capability);
      },
    });
    this.#holderIdentities.set(capability, identity);
    return capability;
  }

  #metadataUnits(): number {
    // Each pending reservation reserves room for its record and the worst-case new allocation + holder.
    return this.#allocations.size + this.#holderCount + this.#open.size * 3;
  }

  #requireMetadataCapacity(units: number, description: string): void {
    const used = this.#metadataUnits();
    if (units > MAX_LEDGER_METADATA_UNITS - used) {
      throw new LedgerError(
        'metadata-limit',
        `cannot add ${description}: ledger metadata limit ${MAX_LEDGER_METADATA_UNITS} would be exceeded`
      );
    }
  }
}
