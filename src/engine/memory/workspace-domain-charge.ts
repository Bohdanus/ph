/**
 * PEWORK-314: a PURE multi-domain charge calculation over the PEWORK-274 accounting model: what would a request add to
 * the CPU domain, the GPU domain and the two combined, given what is already charged, and does it fit the limits the
 * CALLER supplies. It owns no state, reserves nothing, keeps no counter and creates no second ledger.
 *
 * A PASSING PLAN IS NOT A GRANT. The numbers are a snapshot. Two jobs planned from the same snapshot can each fit alone and
 * not together. Only the one authority that owns the live counters (the 274 ledger) may admit, and it must re-check and
 * reserve in one synchronous step. `planStillCurrent` is the cheap staleness test for that authority: a plan is only
 * usable while the existing charge it was computed from is still exactly the charge the authority holds.
 *
 * IDENTITY RULES (the caller supplies stable identities, as in 274).
 *   - One identity is one allocation with ONE domain and ONE size. The same id twice with the same domain and size is the
 *     same backing store: counted once. The same id with a different domain or size is a conflict, never "a second copy".
 *   - A CPU copy and a GPU copy of the same pixels are two allocations and need two ids. They are charged separately.
 *   - A request whose id is already live in the supplied inventory costs nothing more (it is shared), provided domain and
 *     size agree.
 *
 * EXISTING CHARGE. Either an immutable inventory (id, domain, bytes), which lets requests be deduplicated against live
 * allocations, or only a numeric vector. A vector alone CANNOT deduplicate against live identities: every request is then
 * charged in full and the plan says `liveDedupe: 'not-checked'`, an upper bound that may refuse something that would fit.
 * If both are supplied, the vector must equal the inventory's totals or the call is refused.
 *
 * NEVER GUESSED: an unknown domain, an unknown or non-integer size, a missing limit set and an arithmetic overflow are all
 * explicit refusals. Unknown is never zero. No cap is invented here: limits are supplied, and each may be left out.
 * Arithmetic is the 274 checked arithmetic. Nothing is mutated; results are frozen.
 */
import { LedgerError, checkedAdd } from './architecture-workspace-memory-ledger.ts';

export type ChargeDomain = 'cpu' | 'gpu';
export type ChargeEntry = Readonly<{ id: string; domain: ChargeDomain; bytes: number }>;
export type ChargeVector = Readonly<{ cpu: number; gpu: number }>;
export type ChargeLimits = Readonly<{ cpu?: number; gpu?: number; combined?: number }>;

export type ExistingCharge =
  | Readonly<{ kind: 'inventory'; entries: readonly ChargeEntry[]; vector?: ChargeVector }>
  | Readonly<{ kind: 'vector'; vector: ChargeVector }>;

export type DomainChargeInput = Readonly<{
  existing: ExistingCharge;
  /** Allocations the caller wants to add. `bytes: null` means "not measured" and is refused, never read as 0. */
  requests: readonly Readonly<{ id: string; domain: ChargeDomain; bytes: number | null }>[];
  limits: ChargeLimits;
}>;

export type Totals = Readonly<{ cpu: number; gpu: number; combined: number }>;

export type InvalidCode =
  | 'not-an-object'
  | 'invalid-existing'
  | 'invalid-request'
  | 'invalid-limits'
  | 'conflicting-identity'
  | 'vector-mismatch'
  | 'unknown-domain'
  | 'unknown-cost'
  | 'invalid-size'
  | 'overflow'
  | 'unreadable-input';

export type Exceeded = Readonly<{
  domain: 'cpu' | 'gpu' | 'combined';
  limit: number;
  existing: number;
  delta: number;
  after: number;
  shortBytes: number;
}>;

type Basis = Readonly<{
  existing: Totals;
  delta: Totals;
  after: Totals;
  /** Request ids that were already live (shared, cost nothing more). Empty when `liveDedupe` is `not-checked`. */
  shared: readonly string[];
  /** Request ids repeated inside the request list with the same domain and size (counted once). */
  merged: readonly string[];
  liveDedupe: 'checked' | 'not-checked';
  /**
   * Domains whose EXISTING charge is already above the supplied limit. A request that does not grow such a domain is not
   * blamed for it, so `fits` does not mean "within limits": read this too.
   */
  alreadyOver: readonly ('cpu' | 'gpu' | 'combined')[];
  /** Canonical key of the live identity set the plan was deduplicated against; null for a vector-only plan. */
  inventoryKey: string | null;
  /** Always false: a plan is a calculation, not an admission. */
  grant: false;
}>;

export type DomainChargePlan =
  | (Basis & Readonly<{ kind: 'fits' }>)
  | (Basis & Readonly<{ kind: 'exceeds'; exceeded: readonly Exceeded[] }>)
  | Readonly<{ kind: 'invalid'; code: InvalidCode; message: string; ids?: readonly string[] }>;

const invalid = (code: InvalidCode, message: string, ids?: readonly string[]): DomainChargePlan =>
  Object.freeze({ kind: 'invalid' as const, code, message, ...(ids ? { ids: Object.freeze([...ids]) } : {}) });

/** An OWN property only: a value inherited from a prototype is not input. */
const own = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const isDomain = (value: unknown): value is ChargeDomain => value === 'cpu' || value === 'gpu';
const isByteCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

class Refusal extends Error {
  readonly code: InvalidCode;
  readonly ids?: readonly string[];
  constructor(code: InvalidCode, message: string, ids?: readonly string[]) {
    super(message);
    this.code = code;
    if (ids) this.ids = ids;
  }
}

const totals = (cpu: number, gpu: number): Totals => Object.freeze({ cpu, gpu, combined: checkedAdd(cpu, gpu) });

function readVector(value: unknown, what: string): { cpu: number; gpu: number } {
  if (typeof value !== 'object' || value === null) throw new Refusal('invalid-existing', `${what} must be an object`);
  const cpu = own(value, 'cpu');
  const gpu = own(value, 'gpu');
  if (!isByteCount(cpu) || !isByteCount(gpu)) {
    throw new Refusal('invalid-existing', `${what} cpu and gpu must be non-negative safe integers`);
  }
  return { cpu, gpu };
}

function readEntry(value: unknown, code: 'invalid-existing' | 'invalid-request', index: number) {
  if (typeof value !== 'object' || value === null) throw new Refusal(code, `entry ${index} must be an object`);
  const id = own(value, 'id');
  const domain = own(value, 'domain');
  const bytes = own(value, 'bytes');
  if (typeof id !== 'string' || id.length === 0) throw new Refusal(code, `entry ${index} needs a non-empty string id`);
  if (!isDomain(domain)) {
    throw new Refusal(
      'unknown-domain',
      `entry "${id}" has a domain that is not cpu or gpu (${typeof domain}); only those are accounted`,
      [id]
    );
  }
  if (bytes === null || bytes === undefined)
    throw new Refusal('unknown-cost', `entry "${id}" has no measured size`, [id]);
  if (!isByteCount(bytes))
    throw new Refusal('invalid-size', `entry "${id}" size must be a non-negative safe integer`, [id]);
  return { id, domain, bytes };
}

/** Group by id; the same id with another domain or size is a conflict. Returns the unique entries and the repeated ids. */
function unique(entries: readonly { id: string; domain: ChargeDomain; bytes: number }[], what: string) {
  const byId = new Map<string, { id: string; domain: ChargeDomain; bytes: number }>();
  const repeated = new Set<string>();
  for (const entry of entries) {
    const seen = byId.get(entry.id);
    if (!seen) {
      byId.set(entry.id, entry);
    } else if (seen.domain !== entry.domain || seen.bytes !== entry.bytes) {
      throw new Refusal(
        'conflicting-identity',
        `${what} id "${entry.id}" is ${seen.domain}/${seen.bytes} and ${entry.domain}/${entry.bytes}`,
        [entry.id]
      );
    } else {
      repeated.add(entry.id);
    }
  }
  return { unique: [...byId.values()], repeated: [...repeated] };
}

function sum(entries: readonly { domain: ChargeDomain; bytes: number }[]): { cpu: number; gpu: number } {
  let cpu = 0;
  let gpu = 0;
  for (const entry of entries) {
    if (entry.domain === 'cpu') cpu = checkedAdd(cpu, entry.bytes);
    else gpu = checkedAdd(gpu, entry.bytes);
  }
  return { cpu, gpu };
}

function readLimits(value: unknown): { cpu?: number; gpu?: number; combined?: number } {
  if (typeof value !== 'object' || value === null) throw new Refusal('invalid-limits', 'limits must be an object');
  const out: { cpu?: number; gpu?: number; combined?: number } = {};
  for (const key of ['cpu', 'gpu', 'combined'] as const) {
    const limit = own(value, key);
    if (limit === undefined) continue;
    if (!isByteCount(limit)) throw new Refusal('invalid-limits', `limit ${key} must be a non-negative safe integer`);
    out[key] = limit;
  }
  if (out.cpu === undefined && out.gpu === undefined && out.combined === undefined) {
    throw new Refusal('invalid-limits', 'at least one limit is required: a plan against no limit says nothing');
  }
  return out;
}

function safeMessage(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : 'input could not be read';
  } catch {
    return 'input could not be read';
  }
}

/** Plan one request. Pure and total: every bad input is an `invalid` result, never an exception. */
export function planDomainCharge(input: DomainChargeInput): DomainChargePlan {
  try {
    return compute(input);
  } catch (error) {
    if (error instanceof Refusal) return invalid(error.code, error.message, error.ids);
    if (error instanceof LedgerError)
      return invalid(error.code === 'overflow' ? 'overflow' : 'invalid-size', error.message);
    return invalid('unreadable-input', safeMessage(error));
  }
}

type LiveMap = ReadonlyMap<string, { domain: ChargeDomain; bytes: number }>;

/** The existing charge: its totals, the live identities (inventory only) and a canonical key of that identity set. */
function readExisting(existingInput: unknown): { totals: Totals; live: LiveMap | null; key: string | null } {
  const kind = own(existingInput, 'kind');
  if (kind === 'inventory') {
    const entries = own(existingInput, 'entries');
    const vector = own(existingInput, 'vector');
    if (!Array.isArray(entries)) throw new Refusal('invalid-existing', 'inventory entries must be an array');
    const inventory = unique(
      Array.from(entries as unknown[], (entry, index) => readEntry(entry, 'invalid-existing', index)),
      'inventory'
    );
    const sums = sum(inventory.unique);
    if (vector !== undefined) {
      const given = readVector(vector, 'inventory vector');
      if (given.cpu !== sums.cpu || given.gpu !== sums.gpu) {
        throw new Refusal(
          'vector-mismatch',
          `supplied vector cpu ${given.cpu} / gpu ${given.gpu} does not match the inventory (cpu ${sums.cpu} / gpu ${sums.gpu})`
        );
      }
    }
    const key = JSON.stringify(
      inventory.unique
        .map((entry) => [entry.id, entry.domain, entry.bytes])
        .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
    );
    return {
      totals: totals(sums.cpu, sums.gpu),
      live: new Map(inventory.unique.map((entry) => [entry.id, entry])),
      key,
    };
  }
  if (kind === 'vector') {
    const vector = readVector(own(existingInput, 'vector'), 'vector');
    return { totals: totals(vector.cpu, vector.gpu), live: null, key: null };
  }
  throw new Refusal('invalid-existing', 'existing.kind must be "inventory" or "vector"');
}

function compute(input: DomainChargeInput): DomainChargePlan {
  if (typeof input !== 'object' || input === null) throw new Refusal('not-an-object', 'input must be an object');
  const limits = readLimits(own(input, 'limits'));
  const existingInput = own(input, 'existing');
  if (typeof existingInput !== 'object' || existingInput === null) {
    throw new Refusal('invalid-existing', 'existing must be an inventory or a vector');
  }
  const requestsInput = own(input, 'requests');
  if (!Array.isArray(requestsInput)) throw new Refusal('invalid-request', 'requests must be an array');
  const requests = unique(
    Array.from(requestsInput as unknown[], (entry, index) => readEntry(entry, 'invalid-request', index)),
    'request'
  );

  const { totals: existingTotals, live, key: inventoryKey } = readExisting(existingInput);

  // Requests against live identities: shared when domain and size agree, a conflict when they do not.
  const shared: string[] = [];
  const charged: { domain: ChargeDomain; bytes: number }[] = [];
  for (const request of requests.unique) {
    const already = live?.get(request.id);
    if (!already) {
      charged.push(request);
    } else if (already.domain !== request.domain || already.bytes !== request.bytes) {
      throw new Refusal(
        'conflicting-identity',
        `"${request.id}" is live as ${already.domain}/${already.bytes} but requested as ${request.domain}/${request.bytes}`,
        [request.id]
      );
    } else {
      shared.push(request.id);
    }
  }
  const added = sum(charged);
  const delta = totals(added.cpu, added.gpu);
  const after = totals(checkedAdd(existingTotals.cpu, delta.cpu), checkedAdd(existingTotals.gpu, delta.gpu));

  // A domain the request does not grow is never reported as exceeded by it.
  const exceeded: Exceeded[] = [];
  for (const domain of ['cpu', 'gpu', 'combined'] as const) {
    const limit = limits[domain];
    if (limit === undefined || delta[domain] === 0 || after[domain] <= limit) continue;
    exceeded.push(
      Object.freeze({
        domain,
        limit,
        existing: existingTotals[domain],
        delta: delta[domain],
        after: after[domain],
        shortBytes: after[domain] - limit,
      })
    );
  }

  const basis = {
    existing: existingTotals,
    delta,
    after,
    shared: Object.freeze(shared),
    merged: Object.freeze(requests.repeated),
    liveDedupe: live ? ('checked' as const) : ('not-checked' as const),
    alreadyOver: Object.freeze(
      (['cpu', 'gpu', 'combined'] as const).filter(
        (domain) => limits[domain] !== undefined && existingTotals[domain] > limits[domain]
      )
    ),
    inventoryKey,
    grant: false as const,
  };
  return exceeded.length === 0
    ? Object.freeze({ kind: 'fits' as const, ...basis })
    : Object.freeze({ kind: 'exceeds' as const, ...basis, exceeded: Object.freeze(exceeded) });
}

/**
 * Whether a plan was computed from the state the authority holds RIGHT NOW. False means the snapshot is stale and the plan
 * must be recomputed; true is still not a grant (it only says the numbers describe the current state).
 *
 * A plan deduplicated against live identities (`liveDedupe: 'checked'`) depends on WHICH ids are live, not just how many
 * bytes: freeing `a` and allocating `z` of the same size leaves the vector unchanged and makes "a is shared" false. So it
 * is only current against an inventory with exactly the same identity set; a bare vector never confirms it. A vector-only
 * plan compares the vector. Total: anything unreadable is "not current".
 */
export function planStillCurrent(planned: DomainChargePlan, current: ExistingCharge): boolean {
  try {
    if (planned.kind === 'invalid') return false;
    const now = readExisting(current);
    if (planned.inventoryKey !== null) return now.key === planned.inventoryKey;
    return planned.existing.cpu === now.totals.cpu && planned.existing.gpu === now.totals.gpu;
  } catch {
    return false;
  }
}
