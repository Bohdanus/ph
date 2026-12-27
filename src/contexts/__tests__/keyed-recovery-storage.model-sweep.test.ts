/**
 * A seeded, model-based sweep of the keyed recovery storage over a hand-written IndexedDB double with a fault plan at
 * every request and transaction event.
 *
 * The model is a plain restatement of the contract in this file's own words: one row per photo, a creation that is a
 * one-shot capability, a write that compares the generation and the lifecycle in the same transaction as the put, a
 * discard that needs the generation and that reads the envelope only, a read that names the generation of a row whose
 * payload no longer reads. After every step the rows in the store must equal the model's, the legacy sentinel row must
 * be unchanged, and every call must have settled (a call left pending once no event is left is a hang), with no
 * rejection. Faults: a throwing transaction or store, a sync throw at one request, one request failing, a request
 * success followed by an explicit abort, a commit that fails, a connection force-closed so that only an error event
 * arrives, and extra terminal events after the call settled (which must change nothing).
 *
 * `KEYED_RECOVERY_SWEEP_SEEDS=2000` (and `KEYED_RECOVERY_SWEEP_STEPS`) widen the sweep; the default is small and cheap.
 */
import { describe, expect, it } from 'vitest';

import type { AutosaveRecord } from '../autosave-storage.ts';
import { createKeyedRecoveryStorage, type RecoveryResult } from '../keyed-recovery-storage.ts';
import {
  cloneRow,
  createFakeIdb,
  type FakeOp,
  type FakePlan,
  type LateEvent,
} from './keyed-recovery-fake-idb.harness.ts';

const SEEDS = Number(process.env.KEYED_RECOVERY_SWEEP_SEEDS ?? 400);
const STEPS = Number(process.env.KEYED_RECOVERY_SWEEP_STEPS ?? 40);

// ---------- seeded generator
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const record = (tag: number): AutosaveRecord => ({
  metadata: {
    fileName: 'f' + tag,
    documentId: 'd' + tag,
    documentRevision: tag,
    branchRevision: 0,
    historyIndex: 0,
    toolName: 'reposition',
    color: '#000000',
    backgroundColor: '#ffffff',
    totalSize: { width: 1, height: 1 },
    documentFrame: { x: 0, y: 0, width: 1, height: 1 },
    savedAt: tag,
  },
  buffer: Uint8Array.of(tag & 255, 17, 211, 255).buffer,
});
const recordKey = (tag: number) => describeRecord(record(tag));
function describeRecord(value: unknown): string {
  const candidate = value as Partial<AutosaveRecord> | null;
  if (!candidate || !(candidate.buffer instanceof ArrayBuffer) || !candidate.metadata) return 'bad';
  return `${candidate.metadata.fileName}|${candidate.metadata.documentRevision}|${[...new Uint8Array(candidate.buffer)].join(',')}`;
}

type Photo = 'A' | 'B' | 'C' | 'D';
type Variant = 'normal' | 'forged' | 'invalid' | 'wrong-lifecycle' | 'unknown-key';
type Bad = 'current' | 'prefix' | 'suffix' | 'lc' | 'lcsuffix' | 'null' | 'nonstring';
type RecKind =
  | 'ok'
  | 'mutate-after'
  | 'detach-after'
  | 'clone-throws'
  | 'empty'
  | 'badmeta'
  | 'view'
  | 'nullrec'
  | 'bad-file'
  | 'bad-doc'
  | 'bad-branch'
  | 'bad-rev-float'
  | 'nullmeta'
  | 'nobuffer';
type PlanSpec =
  | { kind: 'txThrows' | 'storeThrows'; err: string }
  | { kind: 'throwAt' | 'failAt'; op: FakeOp; err: string; mode?: 'abort' | 'prevented' }
  | { kind: 'abortAfter'; op: FakeOp }
  | { kind: 'commitError'; err: string }
  | { kind: 'forceClose'; op: FakeOp; err: string; txErr: string | null; late?: LateEvent }
  | { kind: 'dup'; dup: LateEvent };
type Op =
  | { t: 'issue'; p: Photo }
  | { t: 'close' }
  | { t: 'begin'; p: Photo; variant: Variant; bad: Bad; plan: PlanSpec | null }
  | { t: 'read'; p: Photo; variant: Variant; bad: Bad; plan: PlanSpec | null }
  | { t: 'discard'; p: Photo; expected: unknown; variant: Variant; bad: Bad; plan: PlanSpec | null }
  | {
      t: 'write';
      p: Photo;
      expected: unknown;
      next: unknown;
      rec: { kind: RecKind; tag: number };
      variant: Variant;
      bad: Bad;
      plan: PlanSpec | null;
    };
type IoOp = Exclude<Op, { t: 'issue' } | { t: 'close' }>;
type Damage =
  | 'payload'
  | 'kind'
  | 'format2ok'
  | 'format2none'
  | 'genNeg'
  | 'genStr'
  | 'genFloat'
  | 'reservedGen'
  | 'committedGen0'
  | 'foreignLc'
  | 'vanish';
type Step = { batch: Op[] } | { raw: { p: Photo; damage?: Damage; collide?: boolean } };

// ---------- the model
type Row = { format: unknown; kind: unknown; generation: unknown; lc: string; rec: string | null };
type Expect =
  | { s: 'ok'; v?: unknown }
  | { s: 'refused'; reason: string; gen?: number }
  | { s: 'storage-error'; ref: string; quota: boolean }
  | { s: 'none' };
type Outcome = {
  res: Expect;
  io: boolean;
  reqs?: FakeOp[];
  effect?: { set?: Row; del?: boolean } | null;
  consumes?: boolean;
  natural?: boolean;
};
type Model = { rows: Map<Photo, Row>; issued: Set<Photo>; consumed: Set<Photo>; closed: boolean };

const lcOf = (photo: string) => 'L:' + photo;
const validGen = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const newModel = (): Model => ({ rows: new Map(), issued: new Set(), consumed: new Set(), closed: false });

function decodeFor(op: IoOp, row: Row | undefined, photo: Photo): { refuse: string } | { ok: Row } {
  if (op.variant === 'unknown-key') return { refuse: 'missing' };
  const label = op.variant === 'wrong-lifecycle' ? 'L:other' : lcOf(photo);
  if (row === undefined) return { refuse: 'missing' };
  if (row.lc !== label) return { refuse: 'foreign' };
  if (row.format !== 1 || !validGen(row.generation)) return { refuse: 'invalid-record' };
  return { ok: row };
}
function payloadOk(row: Row): boolean {
  if (row.kind === 'reserved' && row.generation === 0) return true;
  return (
    row.kind === 'committed' &&
    (row.generation as number) > 0 &&
    typeof row.rec === 'string' &&
    row.rec.startsWith('ok:')
  );
}
const refused = (reason: string, gen?: number): Expect => ({ s: 'refused', reason, gen });

function normalOutcome(model: Model, op: IoOp): Outcome {
  const photo = op.p;
  const row = model.rows.get(photo);
  if (op.t === 'begin') {
    if (op.variant !== 'normal' || !model.issued.has(photo) || model.consumed.has(photo)) {
      return { res: refused('unknown-creation'), io: false };
    }
    if (row !== undefined) {
      return {
        res: { s: 'storage-error', ref: 'constraint', quota: false },
        reqs: ['add'],
        io: true,
        consumes: true,
        natural: true,
      };
    }
    return {
      res: { s: 'ok', v: { kind: 'reserved', generation: 0 } },
      effect: { set: { format: 1, kind: 'reserved', generation: 0, lc: lcOf(photo), rec: null } },
      reqs: ['add'],
      io: true,
      consumes: true,
    };
  }
  if (op.t === 'read') {
    if (op.variant === 'invalid') return { res: refused('invalid-input'), io: false };
    const dec = decodeFor(op, row, photo);
    if ('refuse' in dec) return { res: refused(dec.refuse), reqs: ['get'], io: true };
    if (!payloadOk(dec.ok))
      return { res: refused('invalid-record', dec.ok.generation as number), reqs: ['get'], io: true };
    if (dec.ok.kind === 'reserved')
      return { res: { s: 'ok', v: { kind: 'reserved', generation: 0 } }, reqs: ['get'], io: true };
    return {
      res: { s: 'ok', v: { kind: 'committed', generation: dec.ok.generation, rec: (dec.ok.rec as string).slice(3) } },
      reqs: ['get'],
      io: true,
    };
  }
  if (op.t === 'write') {
    if (op.variant === 'invalid') return { res: refused('invalid-input'), io: false };
    const recordFine = ['ok', 'mutate-after', 'detach-after', 'clone-throws'].includes(op.rec.kind);
    if (!validGen(op.expected) || !validGen(op.next) || op.next <= op.expected || !recordFine) {
      return { res: refused('invalid-input'), io: false };
    }
    if (op.rec.kind === 'clone-throws')
      return { res: { s: 'storage-error', ref: 'dataClone', quota: false }, io: false };
    const dec = decodeFor(op, row, photo);
    if ('refuse' in dec) return { res: refused(dec.refuse), reqs: ['get'], io: true };
    if (!payloadOk(dec.ok))
      return { res: refused('invalid-record', dec.ok.generation as number), reqs: ['get'], io: true };
    if (dec.ok.generation !== op.expected) return { res: refused('stale-generation'), reqs: ['get'], io: true };
    if (op.rec.kind === 'detach-after') return { res: refused('invalid-record'), reqs: ['get'], io: true };
    return {
      res: { s: 'ok', v: op.next },
      effect: { set: { format: 1, kind: 'committed', generation: op.next, lc: dec.ok.lc, rec: 'ok:' + op.rec.tag } },
      reqs: ['get', 'put'],
      io: true,
    };
  }
  if (op.variant === 'invalid' || !validGen(op.expected)) return { res: refused('invalid-input'), io: false };
  const dec = decodeFor(op, row, photo);
  if ('refuse' in dec) return { res: refused(dec.refuse), reqs: ['get'], io: true };
  if (dec.ok.generation !== op.expected) return { res: refused('stale-generation'), reqs: ['get'], io: true };
  return { res: { s: 'ok', v: dec.ok.generation }, effect: { del: true }, reqs: ['get', 'delete'], io: true };
}

type Final = { res: Expect; effect?: { set?: Row; del?: boolean } | null; forceClosed?: boolean };
function withPlan(model: Model, op: IoOp, out: Outcome, queuedBehindForce: boolean): Final {
  if (!out.io) return { res: out.res };
  const failure = (ref: string, name: string | null): Expect => ({
    s: 'storage-error',
    ref,
    quota: name === 'QuotaExceededError',
  });
  if (model.closed) return { res: failure('closedTx', null), effect: null };
  const plan = op.plan;
  const reqs = out.reqs as FakeOp[];
  if (queuedBehindForce) {
    if (plan && plan.kind === 'txThrows') return { res: failure('plan.err', plan.err), effect: null };
    if (plan && (plan.kind === 'storeThrows' || (plan.kind === 'throwAt' && plan.op === reqs[0]))) {
      return { res: failure('plan.err', plan.err), effect: null };
    }
    return { res: failure('queued', null), effect: null };
  }
  if (out.natural) {
    if (plan && (plan.kind === 'txThrows' || plan.kind === 'storeThrows'))
      return { res: failure('plan.err', plan.err), effect: null };
    if (plan && (plan.kind === 'throwAt' || plan.kind === 'failAt') && plan.op === 'add')
      return { res: failure('plan.err', plan.err), effect: null };
    if (plan && plan.kind === 'forceClose' && plan.op === 'add') {
      return {
        res: failure(plan.txErr ? 'plan.txErr' : 'plan.reqErr', plan.txErr ?? plan.err),
        effect: null,
        forceClosed: true,
      };
    }
    return { res: { s: 'storage-error', ref: 'constraint', quota: false }, effect: null };
  }
  if (!plan) return { res: out.res, effect: out.effect };
  switch (plan.kind) {
    case 'txThrows':
    case 'storeThrows':
    case 'commitError':
      return { res: failure('plan.err', plan.err), effect: null };
    case 'throwAt':
    case 'failAt':
      return reqs.includes(plan.op)
        ? { res: failure('plan.err', plan.err), effect: null }
        : { res: out.res, effect: out.effect };
    case 'abortAfter': {
      if (!reqs.includes(plan.op)) return { res: out.res, effect: out.effect };
      const last = reqs[reqs.length - 1] === plan.op;
      return { res: failure(last ? 'generic' : 'abortError', null), effect: null };
    }
    case 'forceClose':
      if (!reqs.includes(plan.op)) return { res: out.res, effect: out.effect };
      return {
        res: failure(plan.txErr ? 'plan.txErr' : 'plan.reqErr', plan.txErr ?? plan.err),
        effect: null,
        forceClosed: true,
      };
    case 'dup':
      return { res: out.res, effect: out.effect };
  }
}

function modelBatch(model: Model, batch: Op[]): Final[] {
  const expected: Final[] = [];
  let forced = false;
  for (const op of batch) {
    if (op.t === 'issue') {
      model.issued.add(op.p);
      expected.push({ res: { s: 'none' } });
      continue;
    }
    if (op.t === 'close') {
      model.closed = true;
      expected.push({ res: { s: 'none' } });
      continue;
    }
    if (op.t === 'begin') model.issued.add(op.p); // the harness issues lazily
    const normal = normalOutcome(model, op);
    if (normal.consumes) model.consumed.add(op.p);
    const final = withPlan(model, op, normal, forced && normal.io);
    if (final.effect?.set) model.rows.set(op.p, final.effect.set);
    else if (final.effect?.del) model.rows.delete(op.p);
    if (final.forceClosed) forced = true;
    expected.push(final);
  }
  if (forced) model.closed = true;
  return expected;
}

// ---------- damage the harness applies to the store directly (another tab, bit rot, a newer app version)
const gen1 = (row: Row) => (validGen(row.generation) ? Math.max(row.generation, 1) : 1);
const DAMAGE: Record<Damage, (row: Row) => Row | null> = {
  payload: (row) => ({ ...row, kind: 'committed', generation: gen1(row), rec: 'bad', format: 1 }),
  kind: (row) => ({ ...row, kind: 'something-else', generation: gen1(row) }),
  format2ok: (row) => ({ ...row, format: 2, kind: 'committed', generation: gen1(row), rec: 'ok:4' }),
  format2none: (row) => ({ ...row, format: 2, rec: null }),
  genNeg: (row) => ({ ...row, kind: 'committed', generation: -1, rec: 'ok:4' }),
  genStr: (row) => ({ ...row, kind: 'committed', generation: 'x', rec: 'ok:4' }),
  genFloat: (row) => ({ ...row, kind: 'committed', generation: 1.5, rec: 'ok:4' }),
  reservedGen: (row) => ({ ...row, kind: 'reserved', generation: 4, rec: null }),
  committedGen0: (row) => ({ ...row, kind: 'committed', generation: 0, rec: 'ok:4' }),
  foreignLc: (row) => ({ ...row, lc: 'L:other' }),
  vanish: () => null,
};

// ---------- generation of a script
const PHOTOS: Photo[] = ['A', 'B', 'C', 'D'];
const BADS: Bad[] = ['current', 'prefix', 'suffix', 'lc', 'lcsuffix', 'null', 'nonstring'];
const ERRORS = ['QuotaExceededError', 'UnknownError', 'DataError', 'InvalidStateError', 'ConstraintError'];
const REQUESTS: Record<IoOp['t'], FakeOp[]> = {
  begin: ['add'],
  read: ['get'],
  write: ['get', 'put'],
  discard: ['get', 'delete'],
};

function generate(seed: number, steps: number): Step[] {
  const next = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const model = newModel();
  const script: Step[] = [];
  let tag = 1;
  const mkPlan = (type: IoOp['t']): PlanSpec | null => {
    if (next() > 0.25) return null;
    const kinds = [
      'txThrows',
      'storeThrows',
      'throwAt',
      'failAt',
      'failAt',
      'abortAfter',
      'abortAfter',
      'commitError',
      'dup',
    ];
    if (!model.closed && next() < 0.35) kinds.push('forceClose');
    const kind = pick(kinds);
    const op = pick(REQUESTS[type]);
    const err = pick(ERRORS);
    switch (kind) {
      case 'txThrows':
      case 'storeThrows':
        return { kind, err: pick(['InvalidStateError', 'NotFoundError', 'UnknownError']) };
      case 'throwAt':
        return { kind, op, err };
      case 'failAt':
        return { kind, op, err, mode: pick(['abort', 'abort', 'prevented'] as const) };
      case 'abortAfter':
        return { kind, op };
      case 'commitError':
        return { kind, err: pick(['QuotaExceededError', 'UnknownError']) };
      case 'dup':
        return { kind, dup: pick(['abort', 'complete', 'error'] as const) };
      default:
        return {
          kind: 'forceClose',
          op,
          err: pick(['UnknownError', 'AbortError']),
          txErr: next() < 0.4 ? pick(['QuotaExceededError', 'UnknownError']) : null,
          late: pick([undefined, 'abort', 'complete', 'both', 'error'] as const),
        };
    }
  };
  const genOp = (): Op | null => {
    const photo = pick(PHOTOS);
    const row = model.rows.get(photo);
    const gen = row && validGen(row.generation) ? row.generation : 0;
    const w = next();
    const perturb = next() < 0.3;
    if (w < 0.05) return { t: 'issue', p: photo };
    if (w < 0.17) {
      const variant: Variant =
        !model.consumed.has(photo) && next() < 0.85 ? 'normal' : pick(['normal', 'forged', 'invalid'] as const);
      return { t: 'begin', p: photo, variant, bad: pick(BADS), plan: null };
    }
    if (w < 0.32) {
      const variant: Variant = perturb ? pick(['wrong-lifecycle', 'unknown-key', 'invalid'] as const) : 'normal';
      return { t: 'read', p: photo, variant, bad: pick(BADS), plan: null };
    }
    if (w < 0.72) {
      let expected: unknown = gen;
      let nextGen: unknown = gen + pick([1, 1, 1, 2, 5]);
      const rec: { kind: RecKind; tag: number } = { kind: 'ok', tag: tag++ };
      let variant: Variant = 'normal';
      if (perturb) {
        const axis = pick(['expected', 'next', 'rec', 'variant'] as const);
        if (axis === 'expected') {
          expected = pick([gen + 1, Math.max(gen - 1, 0), gen + 3, -1, 1.5, '3', NaN, null, undefined]);
          nextGen = (typeof expected === 'number' && expected >= 0 ? expected : 0) + 1;
        } else if (axis === 'next') nextGen = pick([gen, 0, gen - 1, Number.MAX_SAFE_INTEGER + 2, '9', NaN, -3]);
        else if (axis === 'rec') {
          rec.kind = pick([
            'empty',
            'badmeta',
            'view',
            'nullrec',
            'clone-throws',
            'mutate-after',
            'detach-after',
            'bad-file',
            'bad-doc',
            'bad-branch',
            'bad-rev-float',
            'nullmeta',
            'nobuffer',
          ] as const);
        } else variant = pick(['wrong-lifecycle', 'invalid', 'unknown-key'] as const);
      }
      return { t: 'write', p: photo, expected, next: nextGen, rec, variant, bad: pick(BADS), plan: null };
    }
    if (w < 0.88) {
      let expected: unknown = gen;
      let variant: Variant = 'normal';
      if (perturb) {
        if (next() < 0.6) expected = pick([gen + 1, Math.max(gen - 1, 0), -1, '2', NaN]);
        else variant = pick(['wrong-lifecycle', 'invalid'] as const);
      }
      return { t: 'discard', p: photo, expected, variant, bad: pick(BADS), plan: null };
    }
    return null;
  };
  for (let index = 0; index < steps; index++) {
    if (next() < 0.1) {
      const photo = pick(PHOTOS);
      const raw =
        next() < 0.15 ? { p: photo, collide: true } : { p: photo, damage: pick(Object.keys(DAMAGE) as Damage[]) };
      script.push({ raw });
      const row = model.rows.get(photo);
      if (raw.collide) {
        if (!row) model.rows.set(photo, { format: 1, kind: 'reserved', generation: 0, lc: 'L:other', rec: null });
      } else if (row) {
        const damaged = DAMAGE[raw.damage as Damage](row);
        if (damaged === null) model.rows.delete(photo);
        else model.rows.set(photo, damaged);
      }
      continue;
    }
    const count = next() < 0.7 ? 1 : next() < 0.7 ? 2 : 3;
    const batch: Op[] = [];
    for (let slot = 0; slot < count; slot++) {
      let op = genOp();
      if (!op) {
        if (next() < 0.015) op = { t: 'close' };
        else continue;
      }
      if (op.t !== 'issue' && op.t !== 'close') {
        op.plan = mkPlan(op.t);
        if (op.t === 'begin' && model.rows.has(op.p) && next() < 0.8) op.plan = null;
      }
      batch.push(op);
    }
    if (!batch.length) continue;
    script.push({ batch });
    modelBatch(model, batch);
  }
  return script;
}

// ---------- running a script against the real module
type Authority = { key: string; lifecycle: string };
type Tracked = { done: boolean; rejected: boolean; value?: RecoveryResult<unknown>; atSettle?: string; refs: Refs };
type Refs = { err?: DOMException; reqErr?: DOMException | null; txErr?: DOMException | null };

const dom = (name: string | null) => (name ? new DOMException('injected ' + name, name) : null);
function materialize(plan: PlanSpec | null): { plan: FakePlan | null; refs: Refs } {
  if (!plan) return { plan: null, refs: {} };
  const refs: Refs = {};
  const out: FakePlan = {};
  switch (plan.kind) {
    case 'txThrows':
      refs.err = out.transactionThrows = dom(plan.err) as DOMException;
      break;
    case 'storeThrows':
      refs.err = out.objectStoreThrows = dom(plan.err) as DOMException;
      break;
    case 'throwAt':
      refs.err = dom(plan.err) as DOMException;
      out.throwAt = { op: plan.op, error: refs.err };
      break;
    case 'failAt':
      refs.err = dom(plan.err) as DOMException;
      out.failAt = { op: plan.op, error: refs.err, mode: plan.mode };
      break;
    case 'abortAfter':
      out.abortAfter = plan.op;
      break;
    case 'commitError':
      refs.err = out.commitError = dom(plan.err) as DOMException;
      break;
    case 'forceClose':
      refs.reqErr = dom(plan.err);
      refs.txErr = dom(plan.txErr);
      out.failAt = { op: plan.op, error: refs.reqErr as DOMException, mode: 'force-closed' };
      out.forceTxError = refs.txErr;
      out.late = plan.late;
      break;
    case 'dup':
      out.dup = plan.dup;
      break;
  }
  return { plan: out, refs };
}

function causeIs(ref: string, cause: unknown, refs: Refs): boolean {
  const named = (name: string, message?: string) =>
    cause instanceof DOMException && cause.name === name && (message === undefined || cause.message === message);
  switch (ref) {
    case 'plan.err':
      return cause === refs.err;
    case 'plan.reqErr':
      return cause === refs.reqErr;
    case 'plan.txErr':
      return cause === refs.txErr;
    case 'generic':
      return (
        cause instanceof Error && !(cause instanceof DOMException) && cause.message === 'Recovery transaction aborted'
      );
    case 'abortError':
      return named('AbortError', 'Request aborted');
    case 'queued':
      return named('AbortError', 'Connection is closing');
    case 'closedTx':
      return named('InvalidStateError');
    case 'constraint':
      return named('ConstraintError');
    case 'dataClone':
      // the clone error comes from the runtime's own structured clone, which may live in another realm than the test
      return (cause as { name?: string } | null)?.name === 'DataCloneError';
  }
  return false;
}

function describeStored(value: unknown, labels: Map<string, string>): Row {
  const row = value as Record<string, unknown>;
  const described: Row = {
    format: row.format,
    kind: row.kind,
    generation: row.generation,
    lc: labels.get(row.lifecycle as string) ?? String(row.lifecycle),
    rec: null,
  };
  if ('record' in row) {
    const stored = row.record as { metadata?: { documentRevision?: number }; buffer?: unknown } | null;
    if (stored && stored.buffer instanceof ArrayBuffer && stored.metadata) {
      const tag = stored.metadata.documentRevision as number;
      described.rec = describeRecord(stored) === recordKey(tag) ? 'ok:' + tag : 'drifted:' + describeRecord(stored);
    } else described.rec = 'bad';
  }
  return described;
}
function storedRow(authority: Authority, row: Row, lifecycleFor: (label: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    key: authority.key,
    lifecycle: lifecycleFor(row.lc),
    format: row.format,
    kind: row.kind,
    generation: row.generation,
  };
  if (row.rec === 'bad') out.record = { metadata: null, buffer: null };
  else if (typeof row.rec === 'string' && row.rec.startsWith('ok:')) out.record = record(Number(row.rec.slice(3)));
  return out;
}
const snapshot = (data: Map<string, unknown>) =>
  JSON.stringify(
    [...data].sort(([a], [b]) => (a < b ? -1 : 1)),
    (_key, value) => (value instanceof ArrayBuffer ? { buf: [...new Uint8Array(value)] } : value)
  );

type Mismatch = { step: number; slot: number; kind: string; detail: string };

async function runScript(script: Step[]): Promise<Mismatch | null> {
  const idb = createFakeIdb();
  const api = createKeyedRecoveryStorage(idb.db);
  const model = newModel();
  const auths = new Map<Photo, Authority>();
  const labels = new Map<string, string>();
  const keyToPhoto = new Map<string, Photo>();
  const ensure = (photo: Photo): Authority => {
    let authority = auths.get(photo);
    if (!authority) {
      authority = api.issue();
      auths.set(photo, authority);
      labels.set(authority.lifecycle, lcOf(photo));
      keyToPhoto.set(authority.key, photo);
      model.issued.add(photo);
    }
    return authority;
  };
  const stranger = api.issue();
  labels.set(stranger.lifecycle, 'L:other');
  const lifecycleFor = (label: string) => [...labels].find(([, value]) => value === label)?.[0] ?? stranger.lifecycle;
  idb.data.set('current', { key: 'current', metadata: record(99).metadata, buffer: record(99).buffer });
  const legacy = snapshot(new Map([['current', idb.data.get('current')]]));

  for (let stepIndex = 0; stepIndex < script.length; stepIndex++) {
    const step = script[stepIndex];
    if ('raw' in step) {
      const { p, damage, collide } = step.raw;
      const authority = ensure(p);
      if (collide) {
        if (!idb.data.has(authority.key)) {
          const row: Row = { format: 1, kind: 'reserved', generation: 0, lc: 'L:other', rec: null };
          idb.data.set(authority.key, cloneRow(storedRow(authority, row, lifecycleFor)));
          model.rows.set(p, row);
        }
        continue;
      }
      const current = model.rows.get(p);
      if (!current) continue;
      const damaged = DAMAGE[damage as Damage](current);
      if (damaged === null) {
        idb.data.delete(authority.key);
        model.rows.delete(p);
      } else {
        idb.data.set(authority.key, cloneRow(storedRow(authority, damaged, lifecycleFor)));
        model.rows.set(p, damaged);
      }
      continue;
    }
    const batch = step.batch;
    const expected = modelBatch(model, batch);
    const tracked: (Tracked | null)[] = [];
    for (let slot = 0; slot < batch.length; slot++) {
      const op = batch[slot];
      if (op.t === 'issue') {
        ensure(op.p);
        tracked.push(null);
        continue;
      }
      if (op.t === 'close') {
        idb.db.close();
        tracked.push(null);
        continue;
      }
      const { plan, refs } = materialize(op.plan);
      const authority = ensure(op.p);
      const invalid = (): unknown => {
        switch (op.bad) {
          case 'prefix':
            return { key: 'abcdefghi' + authority.key.slice(9), lifecycle: authority.lifecycle };
          case 'suffix':
            return { key: authority.key + 'x', lifecycle: authority.lifecycle };
          case 'lc':
            return { key: authority.key, lifecycle: 'not-a-uuid' };
          case 'lcsuffix':
            return { key: authority.key, lifecycle: authority.lifecycle + '0' };
          case 'null':
            return null;
          case 'nonstring':
            return { key: 7, lifecycle: authority.lifecycle };
          default:
            return { key: 'current', lifecycle: authority.lifecycle };
        }
      };
      const as = (): Authority => {
        switch (op.variant) {
          case 'forged':
            return { ...authority };
          case 'invalid':
            return invalid() as Authority;
          case 'wrong-lifecycle':
            return { key: authority.key, lifecycle: stranger.lifecycle };
          case 'unknown-key':
            return { key: 'recovery:00000000-0000-4000-8000-0000000000aa', lifecycle: authority.lifecycle };
          default:
            return authority;
        }
      };
      idb.state.nextPlan = plan;
      const before = idb.state.transactions.length;
      let promise: Promise<RecoveryResult<unknown>>;
      if (op.t === 'begin')
        promise = api.begin(
          op.variant === 'normal' ? authority : op.variant === 'forged' ? { ...authority } : (invalid() as Authority)
        );
      else if (op.t === 'read') promise = api.read(as());
      else if (op.t === 'discard') promise = api.discard(as(), op.expected as number);
      else {
        const base = record(op.rec.tag);
        let value: unknown = base;
        switch (op.rec.kind) {
          case 'empty':
            value = { ...base, buffer: new ArrayBuffer(0) };
            break;
          case 'badmeta':
            value = { ...base, metadata: { ...base.metadata, documentRevision: -1 } };
            break;
          case 'view':
            value = { ...base, buffer: new Uint8Array(4) };
            break;
          case 'nullrec':
            value = null;
            break;
          case 'clone-throws':
            value = { ...base, metadata: { ...base.metadata, extra: () => 1 } };
            break;
          case 'bad-file':
            value = { ...base, metadata: { ...base.metadata, fileName: 5 } };
            break;
          case 'bad-doc':
            value = { ...base, metadata: { ...base.metadata, documentId: undefined } };
            break;
          case 'bad-branch':
            value = { ...base, metadata: { ...base.metadata, branchRevision: -1 } };
            break;
          case 'bad-rev-float':
            value = { ...base, metadata: { ...base.metadata, documentRevision: 1.5 } };
            break;
          case 'nullmeta':
            value = { ...base, metadata: null };
            break;
          case 'nobuffer':
            value = { metadata: base.metadata };
            break;
        }
        promise = api.write(as(), op.expected as number, op.next as number, value as AutosaveRecord);
        if (op.rec.kind === 'mutate-after') base.metadata.fileName = 'mutated-after-the-call';
        if (op.rec.kind === 'detach-after') structuredClone(base.buffer, { transfer: [base.buffer] });
      }
      idb.state.nextPlan = null;
      const wantMode = op.t === 'read' ? 'readonly' : 'readwrite';
      const wrongMode = idb.state.transactions.slice(before).find((made) => made.mode !== wantMode);
      if (wrongMode)
        return { step: stepIndex, slot, kind: 'tx-mode', detail: `${op.t} opened a ${wrongMode.mode} transaction` };
      const entry: Tracked = { done: false, rejected: false, refs };
      promise.then(
        (value) => {
          entry.done = true;
          entry.value = value;
          entry.atSettle = snapshot(idb.data);
        },
        () => {
          entry.rejected = true;
        }
      );
      tracked.push(entry);
    }
    await idb.drain();

    for (let slot = 0; slot < batch.length; slot++) {
      const entry = tracked[slot];
      const op = batch[slot];
      if (!entry || op.t === 'issue' || op.t === 'close') continue;
      if (entry.rejected) return { step: stepIndex, slot, kind: 'rejected', detail: op.t };
      if (!entry.done)
        return {
          step: stepIndex,
          slot,
          kind: 'hang',
          detail: `${op.t} never settled; plan ${JSON.stringify(op.plan)}`,
        };
      const mismatch = compare(op, expected[slot].res, entry);
      if (mismatch) return { step: stepIndex, slot, ...mismatch };
    }
    const actual = [...idb.data]
      .filter(([key]) => key !== 'current')
      .map(([key, value]) => [keyToPhoto.get(key) ?? key, describeStored(value, labels)] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const wanted = [...model.rows].sort(([a], [b]) => (a < b ? -1 : 1));
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
      return {
        step: stepIndex,
        slot: -1,
        kind: 'state',
        detail: `store ${JSON.stringify(actual)} != model ${JSON.stringify(wanted)}`,
      };
    }
    if (snapshot(new Map([['current', idb.data.get('current')]])) !== legacy)
      return { step: stepIndex, slot: -1, kind: 'legacy', detail: 'the legacy row changed' };
    const only = tracked.filter(Boolean);
    if (
      batch.length === 1 &&
      only.length === 1 &&
      only[0]?.atSettle !== undefined &&
      only[0].atSettle !== snapshot(idb.data)
    ) {
      return {
        step: stepIndex,
        slot: 0,
        kind: 'state-after-settle',
        detail: 'the store changed after the call settled',
      };
    }
  }
  return null;
}

function compare(op: IoOp, expected: Expect, entry: Tracked): { kind: string; detail: string } | null {
  const value = entry.value as RecoveryResult<unknown> & { generation?: number };
  const brief = (result: RecoveryResult<unknown>) =>
    result.status === 'ok' ? 'ok' : result.status === 'refused' ? 'refused:' + result.reason : 'storage-error';
  if (expected.s === 'storage-error') {
    if (value.status !== 'storage-error')
      return { kind: 'result', detail: `expected storage-error(${expected.ref}) got ${brief(value)}` };
    if (!causeIs(expected.ref, value.cause, entry.refs))
      return {
        kind: 'cause',
        detail: `expected cause ${expected.ref}, got ${String((value.cause as Error)?.message)}`,
      };
    return value.quota === expected.quota ? null : { kind: 'quota', detail: `quota ${value.quota}` };
  }
  if (expected.s === 'refused') {
    if (value.status !== 'refused' || value.reason !== expected.reason)
      return { kind: 'result', detail: `expected refused:${expected.reason} got ${brief(value)}` };
    return value.generation === expected.gen
      ? null
      : { kind: 'generation', detail: `generation ${value.generation} expected ${expected.gen}` };
  }
  if (expected.s !== 'ok' || value.status !== 'ok')
    return { kind: 'result', detail: `expected ok got ${brief(value)}` };
  if (op.t === 'write' || op.t === 'discard')
    return value.value === expected.v
      ? null
      : { kind: 'value', detail: `value ${String(value.value)} expected ${String(expected.v)}` };
  const want = expected.v as { kind: string; generation: number; rec?: string };
  const got = value.value as { kind: string; generation: number; record?: unknown };
  if (want.kind === 'reserved')
    return got.kind === 'reserved' && got.generation === 0 ? null : { kind: 'value', detail: 'expected a reservation' };
  if (got.kind !== 'committed' || got.generation !== want.generation)
    return { kind: 'value', detail: `generation ${got.generation} vs ${want.generation}` };
  return describeRecord(got.record) === recordKey(Number(want.rec))
    ? null
    : { kind: 'payload', detail: describeRecord(got.record) };
}

/** Delete steps one at a time while the same kind of mismatch survives, so a failure prints a short script. */
async function shrink(script: Step[], kind: string): Promise<Step[]> {
  let current = script;
  for (let again = true; again;) {
    again = false;
    for (let index = current.length - 1; index >= 0; index--) {
      const trial = current.slice(0, index).concat(current.slice(index + 1));
      if ((await runScript(trial))?.kind === kind) {
        current = trial;
        again = true;
      }
    }
  }
  return current;
}

describe('keyed recovery storage against the model', () => {
  it(`agrees with the model on ${SEEDS} seeded scripts of ${STEPS} steps, faults included`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS && failures.length < 3; seed++) {
      const script = generate(seed, STEPS);
      const mismatch = await runScript(script);
      if (mismatch) {
        const small = await shrink(script, mismatch.kind);
        failures.push(`seed ${seed}: ${JSON.stringify(mismatch)}\nshrunk script: ${JSON.stringify(small)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('a script that begins, writes and discards one photo ends with no row and an untouched legacy row', async () => {
    const fixed: Step[] = [
      { batch: [{ t: 'begin', p: 'A', variant: 'normal', bad: 'current', plan: null }] },
      {
        batch: [
          {
            t: 'write',
            p: 'A',
            expected: 0,
            next: 3,
            rec: { kind: 'ok', tag: 1 },
            variant: 'normal',
            bad: 'current',
            plan: null,
          },
        ],
      },
      { batch: [{ t: 'read', p: 'A', variant: 'normal', bad: 'current', plan: null }] },
      { batch: [{ t: 'discard', p: 'A', expected: 3, variant: 'normal', bad: 'current', plan: null }] },
      { batch: [{ t: 'read', p: 'A', variant: 'normal', bad: 'current', plan: null }] },
    ];
    expect(await runScript(fixed)).toBeNull();
  });
});
