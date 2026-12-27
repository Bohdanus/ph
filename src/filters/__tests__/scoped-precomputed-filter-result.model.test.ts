import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';

import type { FilterAlgorithm, FilterParams, FilterRaster } from '../filter-registry.ts';
import { createScopedPrecomputedFilterSlot } from '../precomputed-filter-result.ts';

/**
 * An independent model of the scoped result slot (PEWORK-1530). The contract, written down before the module was read:
 *
 *  - One result at most. An offer into an occupied slot is refused as 'occupied', whatever it carries.
 *  - An offer needs a well formed presentation token that is current against the observation handed in, else 'stale'
 *    (never a throw); only then is the raster checked, and a raster that is not a fixed-size, non-shared RGBA8 pair
 *    that each fill their whole backing allocation, in separate allocations, is a RangeError and leaves the slot empty.
 *  - A take answers in this order: nothing held 'missing', another handle 'foreign', a token that is no longer current
 *    'stale', then 'mismatch' for anything that differs (algorithm, shape, parameters, bytes, a detached or shared or
 *    non-clamped view, the held output offered back as the current raster). Every refusal keeps the entry.
 *  - A hit hands the exact output object over once and empties the slot; the same handle then reads 'missing'.
 *  - Only the exact handle clears, once. Things the caller handed over (token, parameter object, descriptor) cannot be
 *    changed after the offer.
 *
 * The expectation is computed with the code below, never with the module. Seeded and deterministic;
 * `PH_SCOPED_SLOT_MODEL_SEEDS` raises the number of random sequences (default 1500).
 */

const SEEDS = Math.max(1, Number(process.env.PH_SCOPED_SLOT_MODEL_SEEDS ?? 1500) || 1500);
const OPS = 30;

type Slot = ReturnType<typeof createScopedPrecomputedFilterSlot>;
type Rnd = () => number;

function mulberry32(seed: number): Rnd {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// postMessage detaches synchronously; Node's channel works even in the jsdom test realm.
function detach(data: Uint8ClampedArray): void {
  const { port1, port2 } = new MessageChannel();
  try {
    port1.postMessage(data, [data.buffer as ArrayBuffer]);
  } finally {
    port1.close();
    port2.close();
  }
}

const algorithms = ['a', 'b', 'c'].map(
  (id) => ({ id, cpu: () => new Uint8ClampedArray(0) }) as unknown as FilterAlgorithm
);
const resizableSupported = (() => {
  const buffer = Reflect.construct(ArrayBuffer, [4, { maxByteLength: 8 }]) as ArrayBuffer;
  return 'resizable' in buffer && buffer.resizable === true;
})();

// ---------------------------------------------------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------------------------------------------------

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function view(x: unknown, byteLength: number, wholeBacking: boolean): boolean {
  if (!(x instanceof Uint8ClampedArray)) return false;
  const buffer: ArrayBufferLike = x.buffer;
  if (Object.prototype.toString.call(buffer) !== '[object ArrayBuffer]') return false;
  if ((buffer as { resizable?: boolean }).resizable === true) return false;
  return x.byteLength === byteLength && (!wholeBacking || buffer.byteLength === byteLength);
}

type Held = {
  handle: symbol;
  token: { sessionId: string; revision: number; branchRevision: number; activationEpoch: number };
  algorithm: FilterAlgorithm;
  width: number;
  height: number;
  input: Uint8ClampedArray;
  output: Uint8ClampedArray;
  params: Record<string, number>;
  byteLength: number;
};

type Observation = Record<string, unknown> | null | undefined;

function readObservation(o: unknown): {
  sessionId: string;
  revision: number;
  branchRevision: number;
  activationEpoch: number;
  closed: boolean;
  active: boolean;
} | null {
  try {
    if (o === null || typeof o !== 'object') return null;
    const r = o as Record<string, unknown>;
    const c = {
      sessionId: r.sessionId,
      revision: r.revision,
      branchRevision: r.branchRevision,
      activationEpoch: r.activationEpoch,
      closed: r.closed,
      active: r.active,
    };
    if (typeof c.sessionId !== 'string' || c.sessionId.length === 0) return null;
    if (!isCount(c.revision) || !isCount(c.branchRevision) || !isCount(c.activationEpoch)) return null;
    if (typeof c.closed !== 'boolean' || typeof c.active !== 'boolean') return null;
    return {
      sessionId: c.sessionId,
      revision: c.revision,
      branchRevision: c.branchRevision,
      activationEpoch: c.activationEpoch,
      closed: c.closed,
      active: c.active,
    };
  } catch {
    return null;
  }
}

function current(token: Held['token'], observation: unknown): boolean {
  const o = readObservation(observation);
  return (
    o !== null &&
    !o.closed &&
    o.active &&
    o.sessionId === token.sessionId &&
    o.revision === token.revision &&
    o.branchRevision === token.branchRevision &&
    o.activationEpoch === token.activationEpoch
  );
}

function wellFormedToken(t: unknown): Held['token'] | null {
  try {
    if (t === null || typeof t !== 'object') return null;
    const r = t as Record<string, unknown>;
    if (r.kind !== 'presentation' || typeof r.sessionId !== 'string' || r.sessionId.length === 0) return null;
    if (!isCount(r.revision) || !isCount(r.branchRevision) || !isCount(r.activationEpoch)) return null;
    return {
      sessionId: r.sessionId,
      revision: r.revision,
      branchRevision: r.branchRevision,
      activationEpoch: r.activationEpoch,
    };
  } catch {
    return null;
  }
}

type Offered = { algorithm: FilterAlgorithm; input: FilterRaster; output: Uint8ClampedArray; params: FilterParams };
type OfferOutcome =
  { kind: 'accept'; held: Omit<Held, 'handle'> } | { kind: 'refuse'; reason: string } | { kind: 'throw' };

function modelOffer(held: Held | null, result: Offered, token: unknown, observation: unknown): OfferOutcome {
  if (held !== null) return { kind: 'refuse', reason: 'occupied' };
  const t = wellFormedToken(token);
  if (t === null || !current(t, observation)) return { kind: 'refuse', reason: 'stale' };
  const { width, height, data } = result.input;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    return { kind: 'throw' };
  const byteLength = width * height * 4;
  if (!Number.isSafeInteger(byteLength)) return { kind: 'throw' };
  if (!view(data, byteLength, true) || !view(result.output, byteLength, true)) return { kind: 'throw' };
  if (data.buffer === result.output.buffer) return { kind: 'throw' };
  return {
    kind: 'accept',
    held: {
      token: t,
      algorithm: result.algorithm,
      width,
      height,
      input: data,
      output: result.output,
      params: { ...result.params },
      byteLength,
    },
  };
}

function sameParams(a: Record<string, number>, b: FilterParams): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}

function sameBytes(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

type TakeOutcome = { kind: 'accept'; output: Uint8ClampedArray } | { kind: 'refuse'; reason: string };

function modelTake(
  held: Held | null,
  handle: unknown,
  observation: unknown,
  algorithm: FilterAlgorithm,
  raster: FilterRaster,
  params: FilterParams
): TakeOutcome {
  if (held === null) return { kind: 'refuse', reason: 'missing' };
  if (handle !== held.handle) return { kind: 'refuse', reason: 'foreign' };
  if (!current(held.token, observation)) return { kind: 'refuse', reason: 'stale' };
  const ok =
    algorithm === held.algorithm &&
    raster.width === held.width &&
    raster.height === held.height &&
    sameParams(held.params, params) &&
    view(held.input, held.byteLength, false) &&
    view(held.output, held.byteLength, false) &&
    view(raster.data, held.byteLength, false) &&
    raster.data.buffer !== held.output.buffer &&
    sameBytes(held.input, raster.data);
  return ok ? { kind: 'accept', output: held.output } : { kind: 'refuse', reason: 'mismatch' };
}

// ---------------------------------------------------------------------------------------------------------------------
// The world: sessions whose observations move
// ---------------------------------------------------------------------------------------------------------------------

type Session = { id: string; revision: number; branch: number; closed: boolean };
type World = { epoch: number; active: string; sessions: Map<string, Session>; nextId: number };

function observe(world: World, id: string): Record<string, unknown> | null {
  const s = world.sessions.get(id);
  return s
    ? {
        sessionId: s.id,
        revision: s.revision,
        branchRevision: s.branch,
        closed: s.closed,
        active: world.active === s.id,
        activationEpoch: world.epoch,
      }
    : null;
}

function sessionEvent(world: World, rnd: Rnd): void {
  const ids = [...world.sessions.keys()];
  const id = ids[Math.floor(rnd() * ids.length)] ?? 'S0';
  const s = world.sessions.get(id);
  if (!s) return;
  const k = Math.floor(rnd() * 6);
  if (k === 0) s.revision += 1;
  else if (k === 1) s.branch += 1;
  else if (k === 2) s.closed = true;
  else if (k === 3) {
    world.active = ids[Math.floor(rnd() * ids.length)] ?? id; // another document comes forward; A-B-A moves the epoch only
    world.epoch += 1;
  } else if (k === 4) {
    const fresh = `S${world.nextId++}`; // the same file reopened: a new lifetime id
    world.sessions.set(fresh, { id: fresh, revision: 0, branch: 0, closed: false });
    world.active = fresh;
    world.epoch += 1;
  } else {
    world.active = id;
    world.epoch += 1;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Builders of good and bad arguments
// ---------------------------------------------------------------------------------------------------------------------

const bytes = (rnd: Rnd, n: number): Uint8ClampedArray =>
  Uint8ClampedArray.from({ length: n }, () => Math.floor(rnd() * 256));

function buildResult(rnd: Rnd): { result: Offered; label: string } {
  const width = 1 + Math.floor(rnd() * 3);
  const height = 1 + Math.floor(rnd() * 3);
  const byteLength = width * height * 4;
  const data = bytes(rnd, byteLength);
  let output = rnd() < 0.15 ? data.slice() : bytes(rnd, byteLength);
  let input: FilterRaster = { width, height, data };
  const params: FilterParams = rnd() < 0.15 ? { radius: Number.NaN } : { radius: 1 + Math.floor(rnd() * 3), mode: 7 };
  let label = 'valid';
  const v = rnd();
  const resizable = (): Uint8ClampedArray =>
    new Uint8ClampedArray(
      Reflect.construct(ArrayBuffer, [byteLength, { maxByteLength: byteLength + 8 }]) as ArrayBuffer
    );
  if (v < 0.45) {
    // a valid pair: nothing is broken
  } else if (v < 0.48) {
    label = 'width-zero';
    input = { width: 0, height, data };
  } else if (v < 0.5) {
    label = 'width-fraction';
    input = { width: 1.5, height, data };
  } else if (v < 0.52) {
    label = 'huge-dimensions';
    input = { width: Number.MAX_SAFE_INTEGER, height, data };
  } else if (v < 0.55) {
    label = 'height-lies';
    input = { width, height: height + 1, data };
  } else if (v < 0.58) {
    label = 'shared-input';
    input = { width, height, data: new Uint8ClampedArray(new SharedArrayBuffer(byteLength)) };
  } else if (v < 0.61) {
    label = 'shared-output';
    output = new Uint8ClampedArray(new SharedArrayBuffer(byteLength));
  } else if (v < 0.64) {
    label = 'input-in-larger-backing';
    input = { width, height, data: new Uint8ClampedArray(new ArrayBuffer(byteLength + 8), 0, byteLength) };
  } else if (v < 0.67) {
    label = 'output-in-larger-backing';
    output = new Uint8ClampedArray(new ArrayBuffer(byteLength + 8), 4, byteLength);
  } else if (v < 0.7 && resizableSupported) {
    label = 'resizable-output';
    output = resizable();
  } else if (v < 0.73) {
    label = 'input-and-output-share-a-buffer';
    output = data;
  } else if (v < 0.76) {
    label = 'output-wrong-length';
    output = new Uint8ClampedArray(byteLength + 4);
  } else if (v < 0.79) {
    label = 'detached-input';
    detach(data);
  } else if (v < 0.82) {
    label = 'detached-output';
    detach(output);
  } else if (v < 0.85) {
    label = 'input-not-clamped';
    input = { width, height, data: new Uint8Array(byteLength) as unknown as Uint8ClampedArray };
  } else if (v < 0.88) {
    label = 'output-is-an-array';
    output = Array.from({ length: byteLength }, () => 0) as unknown as Uint8ClampedArray;
  } else if (v < 0.91) {
    label = 'fraction-with-matching-bytes';
    input = { width: 1.5, height: 2, data: new Uint8ClampedArray(12) };
    output = new Uint8ClampedArray(12);
  } else if (v < 0.94) {
    label = 'zero-width-empty-views';
    input = { width: 0, height, data: new Uint8ClampedArray(0) };
    output = new Uint8ClampedArray(0);
  } else if (v < 0.97) {
    label = 'negative-dimensions-matching-bytes';
    input = { width: -1, height: -1, data: new Uint8ClampedArray(4) };
    output = new Uint8ClampedArray(4);
  } else {
    label = 'zero-height-empty-views';
    input = { width, height: 0, data: new Uint8ClampedArray(0) };
    output = new Uint8ClampedArray(0);
  }
  return {
    result: { algorithm: algorithms[Math.floor(rnd() * algorithms.length)] as FilterAlgorithm, input, output, params },
    label,
  };
}

function buildToken(rnd: Rnd, world: World, sessionId: string): { token: unknown; label: string } {
  const o = observe(world, sessionId) ?? { sessionId, revision: 0, branchRevision: 0, activationEpoch: world.epoch };
  const base = {
    kind: 'presentation',
    sessionId: o.sessionId,
    revision: o.revision,
    branchRevision: o.branchRevision,
    activationEpoch: o.activationEpoch,
  };
  const v = rnd();
  if (v < 0.6) return { token: base, label: 'fresh' };
  if (v < 0.67) return { token: { ...base, revision: (base.revision as number) + 1 }, label: 'revision-moved' };
  if (v < 0.73)
    return { token: { ...base, activationEpoch: (base.activationEpoch as number) + 1 }, label: 'epoch-moved' };
  if (v < 0.77) return { token: { ...base, kind: 'data' }, label: 'data-token' };
  if (v < 0.81) return { token: { ...base, sessionId: '' }, label: 'empty-id' };
  if (v < 0.85) return { token: { ...base, revision: -1 }, label: 'negative-revision' };
  if (v < 0.89) return { token: { ...base, branchRevision: 1.5 }, label: 'fractional-branch' };
  if (v < 0.92) return { token: { ...base, activationEpoch: Number.NaN }, label: 'nan-epoch' };
  if (v < 0.95) return { token: null, label: 'null-token' };
  return {
    token: new Proxy(base, {
      get(target, key) {
        if (key === 'sessionId') throw new Error('token getter');
        return Reflect.get(target, key) as unknown;
      },
    }),
    label: 'throwing-token',
  };
}

function buildObservation(rnd: Rnd, world: World, sessionId: string): { observation: Observation; label: string } {
  const o = observe(world, sessionId);
  const v = rnd();
  if (v < 0.62 || o === null) return { observation: o, label: 'true' };
  if (v < 0.66) return { observation: null, label: 'null' };
  if (v < 0.69) return { observation: undefined, label: 'undefined' };
  if (v < 0.72) return { observation: { ...o, closed: true }, label: 'closed' };
  if (v < 0.75) return { observation: { ...o, active: !o.active }, label: 'activity-flipped' };
  if (v < 0.78) return { observation: { ...o, revision: (o.revision as number) + 1 }, label: 'revision-moved' };
  if (v < 0.8)
    return { observation: { ...o, branchRevision: (o.branchRevision as number) + 1 }, label: 'branch-moved' };
  if (v < 0.83)
    return { observation: { ...o, activationEpoch: (o.activationEpoch as number) + 1 }, label: 'epoch-moved' };
  if (v < 0.86) return { observation: { ...o, sessionId: `${String(o.sessionId)}x` }, label: 'other-session' };
  if (v < 0.88) return { observation: { ...o, revision: Number.NaN }, label: 'nan-revision' };
  if (v < 0.9) return { observation: { ...o, closed: 'false' }, label: 'closed-as-string' };
  if (v < 0.92) return { observation: { sessionId: o.sessionId }, label: 'partial' };
  if (v < 0.95) {
    return {
      observation: new Proxy(o, {
        get(target, key) {
          if (key === 'revision') throw new Error('observation getter');
          return Reflect.get(target, key) as unknown;
        },
      }),
      label: 'throwing-observation',
    };
  }
  return { observation: { ...o }, label: 'copy' };
}

// ---------------------------------------------------------------------------------------------------------------------
// The sequences
// ---------------------------------------------------------------------------------------------------------------------

type Outcome = { kind: string; reason?: string; output?: Uint8ClampedArray; handle?: symbol };

function runSequence(seed: number): string[] {
  const rnd = mulberry32(seed * 7919 + 13);
  const failures: string[] = [];
  const fail = (step: number, what: string) => failures.push(`seed ${seed} step ${step}: ${what}`);
  const worlds: World[] = [0, 1, 2].map(() => ({
    epoch: 0,
    active: 'S0',
    sessions: new Map([['S0', { id: 'S0', revision: 0, branch: 0, closed: false }]]),
    nextId: 1,
  }));
  const slots: Slot[] = worlds.map(() => createScopedPrecomputedFilterSlot());
  const held: (Held | null)[] = [null, null, null];
  const issued: symbol[] = [];

  for (let step = 0; step < OPS; step++) {
    const w = Math.floor(rnd() * 3);
    const world = worlds[w] as World;
    const slot = slots[w] as Slot;
    const entry = held[w] ?? null;
    const sessionIds = [...world.sessions.keys()];
    const sid =
      rnd() < 0.75 && world.sessions.has(world.active)
        ? world.active
        : (sessionIds[Math.floor(rnd() * sessionIds.length)] ?? 'S0');
    let r = rnd();
    if (entry === null) r = r < 0.55 ? r * (0.28 / 0.55) : 0.28 + (r - 0.55) * (0.72 / 0.45);
    else if (r < 0.28 && r >= 0.08) r = 0.28 + (r - 0.08) * 0.6;

    if (r < 0.28) {
      const { result, label } = buildResult(rnd);
      const { token, label: tokenLabel } = buildToken(rnd, world, sid);
      const { observation, label: observationLabel } = buildObservation(rnd, world, sid);
      const expected = modelOffer(entry, result, token, observation);
      let actual: Outcome;
      try {
        const o = slot.offer(result, token as never, observation as never);
        actual = o.ok ? { kind: 'accept', handle: o.handle } : { kind: 'refuse', reason: o.reason };
      } catch (error) {
        actual = { kind: error instanceof RangeError ? 'throw' : `other throw: ${String(error)}` };
      }
      const same = expected.kind === actual.kind && (expected.kind !== 'refuse' || expected.reason === actual.reason);
      if (!same)
        fail(
          step,
          `offer ${label}/${tokenLabel}/${observationLabel}: expected ${JSON.stringify(expected.kind === 'accept' ? 'accept' : expected)} got ${JSON.stringify(actual.kind === 'accept' ? 'accept' : actual)}`
        );
      if (actual.kind === 'accept' && actual.handle) {
        if (issued.includes(actual.handle)) fail(step, 'a handle was issued twice');
        issued.push(actual.handle);
        const accepted = expected.kind === 'accept' ? expected.held : null;
        if (accepted) {
          held[w] = { handle: actual.handle, ...accepted };
          // the caller changes what it handed over: none of it may reach the held entry
          if (rnd() < 0.45) {
            const tamper = Math.floor(rnd() * 7);
            if (tamper === 0 && tokenLabel !== 'throwing-token' && token !== null && typeof token === 'object')
              Object.assign(token, { revision: 99, sessionId: 'tampered' });
            else if (tamper === 1) (result.params as Record<string, number>).radius = 99;
            else if (tamper === 2) delete (result.params as Record<string, number>).radius;
            else if (tamper === 3) (result.input as { width: number }).width += 1;
            else if (tamper === 4)
              (result.input as { data: Uint8ClampedArray }).data = new Uint8ClampedArray(
                result.input.width * result.input.height * 4
              );
            else if (tamper === 5) detach(result.output);
            else detach(accepted.input);
          }
        }
      }
    } else if (r < 0.6) {
      const good = rnd() < 0.45;
      const hp = good ? 0 : rnd();
      let handle: unknown;
      let handleLabel = 'current';
      if (hp < 0.55 && entry) handle = entry.handle;
      else if (hp < 0.7 && issued.length) {
        handle = issued[Math.floor(rnd() * issued.length)];
        handleLabel = 'issued earlier';
      } else if (hp < 0.8) {
        handle = Symbol('precomputed filter job');
        handleLabel = 'look-alike symbol';
      } else if (hp < 0.85) {
        handle = 'precomputed filter job';
        handleLabel = 'string';
      } else if (hp < 0.9) {
        handle = undefined;
        handleLabel = 'undefined';
      } else {
        handle = entry ? entry.handle : Symbol('x');
      }
      const forObservation = entry ? entry.token.sessionId : sid;
      const built = buildObservation(rnd, world, forObservation);
      const observation = good ? observe(world, forObservation) : built.observation;
      const observationLabel = good ? 'true' : built.label;
      const ap = good ? 0 : rnd();
      const algorithm =
        ap < 0.8 && entry
          ? entry.algorithm
          : ap < 0.88 && entry
            ? ({ ...entry.algorithm } as FilterAlgorithm)
            : (algorithms[Math.floor(rnd() * algorithms.length)] as FilterAlgorithm);
      const algorithmLabel = ap < 0.8 && entry ? 'same' : ap < 0.88 && entry ? 'structural clone' : 'random';
      const width = entry ? entry.width : 1;
      const height = entry ? entry.height : 1;
      const heldBytes = entry ? entry.input : new Uint8ClampedArray(4);
      const byteLength = heldBytes.length > 0 ? heldBytes.length : width * height * 4;
      const copy = (): Uint8ClampedArray =>
        heldBytes.byteLength > 0 ? heldBytes.slice() : new Uint8ClampedArray(byteLength);
      const rp = good ? 0 : rnd();
      let raster: FilterRaster;
      let rasterLabel: string;
      if (rp < 0.4) [raster, rasterLabel] = [{ width, height, data: copy() }, 'exact copy'];
      else if (rp < 0.47) [raster, rasterLabel] = [{ width, height, data: heldBytes }, 'the held view itself'];
      else if (rp < 0.54) {
        const d = copy();
        if (d.length) d[Math.floor(rnd() * d.length)] ^= 1;
        [raster, rasterLabel] = [{ width, height, data: d }, 'one byte flipped'];
      } else if (rp < 0.6) [raster, rasterLabel] = [{ width: width + 1, height, data: copy() }, 'width + 1'];
      else if (rp < 0.625) [raster, rasterLabel] = [{ width, height: height + 1, data: copy() }, 'height + 1'];
      else if (rp < 0.65)
        [raster, rasterLabel] = [{ width: height, height: width, data: copy() }, 'swapped dimensions'];
      else if (rp < 0.72) {
        const offset = [1, 2, 3, 4, 8][Math.floor(rnd() * 5)] ?? 1;
        const big = new Uint8ClampedArray(byteLength + 16);
        big.set(copy(), offset);
        [raster, rasterLabel] = [
          { width, height, data: new Uint8ClampedArray(big.buffer, offset, byteLength) },
          `view at offset ${offset}`,
        ];
      } else if (rp < 0.77) {
        const d = copy();
        detach(d);
        [raster, rasterLabel] = [{ width, height, data: d }, 'detached'];
      } else if (rp < 0.82 && entry && entry.output.byteLength > 0)
        [raster, rasterLabel] = [{ width, height, data: entry.output }, 'the held output'];
      else if (rp < 0.86) {
        const shared = new Uint8ClampedArray(new SharedArrayBuffer(byteLength));
        shared.set(copy());
        [raster, rasterLabel] = [{ width, height, data: shared }, 'shared backing'];
      } else if (rp < 0.9)
        [raster, rasterLabel] = [
          { width, height, data: new Uint8Array(copy().buffer) as unknown as Uint8ClampedArray },
          'not clamped',
        ];
      else if (rp < 0.93)
        [raster, rasterLabel] = [
          { width, height, data: Array.from(copy()) as unknown as Uint8ClampedArray },
          'plain array',
        ];
      else if (rp < 0.96)
        [raster, rasterLabel] = [
          { width, height, data: entry && entry.output.byteLength > 0 ? entry.output.slice() : copy() },
          'copy of the held output',
        ];
      else
        [raster, rasterLabel] = [
          { width, height, data: copy().subarray(0, Math.max(0, byteLength - 4)) },
          'shorter view',
        ];
      const pp = good ? 0 : rnd();
      const base: Record<string, number> = entry ? entry.params : { radius: 1 };
      let params: FilterParams;
      let paramsLabel: string;
      if (pp < 0.6) [params, paramsLabel] = [{ ...base }, 'equal'];
      else if (pp < 0.7) [params, paramsLabel] = [{ ...base, radius: (base.radius ?? 0) + 1 }, 'one value differs'];
      else if (pp < 0.78) [params, paramsLabel] = [{ ...base, extra: 1 }, 'extra key'];
      else if (pp < 0.86) {
        const rest: Record<string, number> = { ...base };
        delete rest.radius;
        [params, paramsLabel] = [rest, 'key missing'];
      } else if (pp < 0.92) [params, paramsLabel] = [Object.create(base) as FilterParams, 'inherited only'];
      else [params, paramsLabel] = [{ ...base }, 'equal again'];

      const expected = modelTake(entry, handle, observation, algorithm, raster, params);
      let actual: Outcome;
      try {
        const t = slot.take(handle as symbol, observation as never, algorithm, raster, params);
        actual = t.ok ? { kind: 'accept', output: t.output } : { kind: 'refuse', reason: t.reason };
      } catch (error) {
        actual = { kind: `throw: ${String(error)}` };
      }
      const same =
        expected.kind === actual.kind &&
        (expected.kind === 'accept' ? actual.output === expected.output : expected.reason === actual.reason);
      if (!same)
        fail(
          step,
          `take handle ${handleLabel}, observation ${observationLabel}, algorithm ${algorithmLabel}, raster ${rasterLabel}, params ${paramsLabel}: expected ${JSON.stringify(expected.kind === 'accept' ? 'accept' : expected)} got ${JSON.stringify(actual.kind === 'accept' ? 'accept' : actual)}`
        );
      if (actual.kind === 'accept' && entry && handle === entry.handle) held[w] = null;
    } else if (r < 0.74) {
      const hp = rnd();
      const handle =
        hp < 0.5 && entry
          ? entry.handle
          : hp < 0.8 && issued.length
            ? issued[Math.floor(rnd() * issued.length)]
            : Symbol('precomputed filter job');
      const expected = entry !== null && handle === entry.handle;
      const actual = slot.clear(handle as symbol);
      if (actual !== expected) fail(step, `clear expected ${String(expected)} got ${String(actual)}`);
      if (expected && actual) held[w] = null;
    } else {
      sessionEvent(world, rnd);
    }

    // Occupancy through the public surface only: a look-alike handle reads 'missing' on an empty slot and 'foreign' on a held one.
    const probe = slot.take(
      Symbol('probe'),
      observe(world, sid) as never,
      algorithms[0] as FilterAlgorithm,
      { width: 1, height: 1, data: new Uint8ClampedArray(4) },
      {}
    );
    const expectedProbe = held[w] === null ? 'missing' : 'foreign';
    if (probe.ok || probe.reason !== expectedProbe)
      fail(step, `occupancy probe expected ${expectedProbe} got ${probe.ok ? 'ok' : probe.reason}`);
  }
  return failures;
}

describe('scoped precomputed filter slot: model-based sequences', () => {
  it(`agrees with the contract model over ${SEEDS} seeded sequences of ${OPS} operations (offers, takes, clears, session moves, three workspaces)`, () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS && failures.length < 10; seed++) failures.push(...runSequence(seed));
    expect(failures.slice(0, 10)).toEqual([]);
  });
});
