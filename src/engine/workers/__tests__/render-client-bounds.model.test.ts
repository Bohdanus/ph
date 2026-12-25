/**
 * PEWORK-1413: the render client's counters against an independent model, over seeded random sequences.
 *
 * The real client and worker core run over the loopback. The model below knows only the stated behaviour: after
 * `operation-limit` the client refuses by itself; a request is refused before it is copied, transferred or recorded, with
 * `over-budget` when its tile content alone exceeds the byte budget and `queue-full` when the pending count or the queued
 * bytes would exceed theirs; every request ends exactly once; a restart ends everything pending as `restarted`; `renew()`
 * replaces an exhausted worker only while nothing is pending and no canvas is held. It also counts what the client does
 * NOT promise to document (the operation ids it hands out, what a resend asks of the budget).
 *
 * After every action the real client's pending count, queued bytes, state, generation, exhaustion and operation ids are
 * compared with the model's; a refused request must post nothing, transfer nothing, copy nothing and record no tile.
 * Sequences mix executes and composites (with and without tile identity), payloads that are views over a bigger buffer,
 * shared or detached or non-finite or mis-sized, replies delivered in any order, late replays, worker errors, cancel,
 * restart, renew, a held canvas and dispose.
 *
 * `RC_MODEL_SEEDS` sets the number of sequences (default 150, about a second); 3000 take about twelve seconds.
 * `RC_MODEL_BASE` shifts the first seed. Lives under src/, so no meta-test registration is needed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type CompositeInput, RenderClient } from '../render-client';
import { fakeCanvas } from './fake-canvas';
import { createLoopback, type Loopback } from './loopback';

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Message = {
  type: string;
  generation: number;
  operationId?: string | null;
  code?: string;
  reason?: string;
  revision?: number;
  unknownTiles?: { tileId: string; tileVersion: number }[];
};
type Ending = 'done' | 'frame' | 'stale' | 'refused' | 'cancelled' | 'error' | 'restarted' | 'failed';
type ModelState = 'idle' | 'starting' | 'ready' | 'failed' | 'disposed';
type Grid = { width: number; height: number; tileSize: number };
type ModelTile = { id?: string; version?: number; bytes: number };
type ModelOp = {
  callerId: string;
  wireId: string;
  kind: 'execute' | 'composite';
  bytes: number;
  cancelled: boolean;
  accepted: boolean;
  resent: boolean;
  revision: number;
  grid?: Grid;
  tiles?: ModelTile[];
};
type Outcome = { status: string; code?: string };
type Sent = {
  kind: 'execute' | 'composite';
  bytes: number;
  expectation: 'valid' | 'reject' | 'either';
  tag: string;
  handle?: { operationId: string; done: Promise<Outcome> };
  threw?: unknown;
  outcome?: Outcome;
  sources: Float32Array[];
};
type Pending = Map<string, { bytes: number }>;

const sameGrid = (a: Grid, b: Grid) => a.width === b.width && a.height === b.height && a.tileSize === b.tileSize;

class Model {
  generation = 0;
  nextId = 1;
  state: ModelState = 'idle';
  exhausted = false;
  canvasHeld = false;
  readonly pending = new Map<string, ModelOp>();
  readonly ended = new Map<string, { how: Ending; code?: string }>();
  private sentGrid: Grid | null = null;
  private readonly sent = new Map<string, number>();
  private lastSentRevision = Number.NEGATIVE_INFINITY;

  readonly maxPending: number;
  readonly maxBytes: number;

  constructor(maxPending: number, maxBytes: number) {
    this.maxPending = maxPending;
    this.maxBytes = maxBytes;
  }

  /** The first worker: generation 1, not yet answered. */
  begin() {
    this.generation = 1;
    this.state = 'starting';
  }

  queued(except?: ModelOp) {
    let sum = 0;
    for (const op of this.pending.values()) if (op !== except) sum += op.bytes;
    return sum;
  }
  wireBytes(grid: Grid, tiles: ModelTile[]) {
    const changed = !this.sentGrid || !sameGrid(this.sentGrid, grid);
    let bytes = 0;
    for (const tile of tiles) {
      if (tile.id !== undefined && !changed && this.sent.get(tile.id) === tile.version) continue;
      bytes += tile.bytes;
    }
    return bytes;
  }
  private refusal(bytes: number, resending?: ModelOp): string | null {
    if (bytes > this.maxBytes) return 'over-budget';
    if (!resending && this.pending.size >= this.maxPending) return 'queue-full';
    if (this.queued(resending) + bytes > this.maxBytes) return 'queue-full';
    return null;
  }
  /** `null` when a valid request is accepted, else the code it is refused with. */
  predict(bytes: number): string | null {
    return this.exhausted ? 'operation-limit' : this.refusal(bytes);
  }
  private record(grid: Grid, tiles: ModelTile[], revision: number) {
    if (!this.sentGrid || !sameGrid(this.sentGrid, grid)) {
      this.sent.clear();
      this.sentGrid = grid;
    }
    for (const tile of tiles)
      if (tile.id !== undefined && tile.version !== undefined) this.sent.set(tile.id, tile.version);
    this.lastSentRevision = Math.max(this.lastSentRevision, revision);
  }
  acceptExecute(id: string, bytes: number) {
    this.pending.set(id, {
      callerId: id,
      wireId: id,
      kind: 'execute',
      bytes,
      cancelled: false,
      accepted: false,
      resent: false,
      revision: 0,
    });
  }
  acceptComposite(id: string, grid: Grid, tiles: ModelTile[], revision: number) {
    const bytes = this.wireBytes(grid, tiles);
    this.pending.set(id, {
      callerId: id,
      wireId: id,
      kind: 'composite',
      bytes,
      cancelled: false,
      accepted: false,
      resent: false,
      revision,
      grid,
      tiles,
    });
    this.record(grid, tiles, revision);
  }
  private end(op: ModelOp, how: Ending, code?: string) {
    this.pending.delete(op.wireId);
    this.ended.set(op.callerId, { how, code });
  }
  private endAll(how: Ending) {
    for (const op of [...this.pending.values()]) this.end(op, how);
  }
  /** A reply the client's current worker delivers. */
  deliver(msg: Message) {
    if (msg.generation !== this.generation) return;
    if (msg.type === 'ready') {
      if (this.state === 'starting') this.state = 'ready';
      return;
    }
    if (this.state !== 'ready' || msg.operationId === undefined || msg.operationId === null) return;
    const op = this.pending.get(msg.operationId);
    if (!op) return;
    switch (msg.type) {
      case 'accepted':
        op.accepted = true;
        return;
      case 'result':
        if (op.kind === 'execute' && op.accepted) this.end(op, op.cancelled ? 'cancelled' : 'done');
        return;
      case 'cancelled':
        if (op.accepted) this.end(op, 'cancelled');
        return;
      case 'error':
        if (msg.code === 'operation-limit') this.exhausted = true;
        // Cancel wins over a result, a frame, a stale or a refusal; an error reply is not a result.
        this.end(op, 'error', msg.code);
        return;
      case 'refused':
        if (msg.reason === 'unknown-tile') {
          if (op.kind === 'composite' && !op.accepted && msg.revision === op.revision) this.resend(op, msg);
        } else if (op.kind === 'composite' && op.accepted) this.end(op, op.cancelled ? 'cancelled' : 'refused');
        return;
      case 'frame':
      case 'stale':
        if (op.kind === 'composite' && op.accepted)
          this.end(op, op.cancelled ? 'cancelled' : msg.type === 'frame' ? 'frame' : 'stale');
        return;
      default:
        return;
    }
  }
  private resend(op: ModelOp, msg: Message) {
    if (op.cancelled) return this.end(op, 'cancelled');
    if (op.resent) return this.end(op, 'refused');
    if (this.lastSentRevision > op.revision) return this.end(op, 'stale');
    for (const unknown of msg.unknownTiles ?? [])
      if (this.sent.get(unknown.tileId) === unknown.tileVersion) this.sent.delete(unknown.tileId);
    if (!op.grid || !op.tiles) return;
    const bytes = this.wireBytes(op.grid, op.tiles);
    const refused = this.refusal(bytes, op);
    if (refused) return this.end(op, 'error', refused);
    op.bytes = bytes;
    this.pending.delete(op.wireId);
    op.wireId = `op-${this.generation}-${this.nextId++}`;
    op.resent = true;
    this.pending.set(op.wireId, op);
    this.record(op.grid, op.tiles, op.revision);
  }
  private freshWorker() {
    this.exhausted = false;
    this.canvasHeld = false;
    this.sent.clear();
    this.sentGrid = null;
    this.lastSentRevision = Number.NEGATIVE_INFINITY;
  }
  restart() {
    this.endAll('restarted');
    this.generation++;
    this.state = 'starting';
    this.freshWorker();
  }
  renewable() {
    return this.exhausted && this.pending.size === 0 && !this.canvasHeld && this.state === 'ready';
  }
  fail() {
    this.endAll('failed');
    this.state = 'failed';
    this.freshWorker();
  }
  dispose() {
    this.endAll('restarted');
    this.state = 'disposed';
    this.freshWorker();
  }
}

const valid = (samples: number) => {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i += 4) out.set([0.25, 0.25, 0.25, 1], i);
  return out;
};
const nextTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
async function turns() {
  for (let i = 0; i < 3; i++) await nextTurn();
}
const asMessage = (value: unknown) => value as Message;
/** The promise's value, or `'hang'` if it has not settled after two seconds (a mutated client can wait for ever). */
const settled = <T>(promise: Promise<T>) =>
  Promise.race([
    promise,
    new Promise<'hang'>((resolve) => {
      setTimeout(() => resolve('hang'), 2000);
    }),
  ]);

/** Hands everything both ways until quiet, telling the model what the client is about to receive. */
async function pump(lb: Loopback, model: Model, record?: (m: Message) => void) {
  for (let round = 0; round < 60; round++) {
    await lb.deliverToWorker();
    await turns();
    if (lb.toWorker.length === 0 && lb.toClient.length === 0) return;
    while (lb.toClient.length > 0) {
      const m = asMessage(lb.toClient[0]);
      record?.(m);
      model.deliver(m);
      lb.deliverToClient(1);
    }
    await turns();
    if (lb.toWorker.length === 0 && lb.toClient.length === 0) return;
  }
}

/** Counts typed-array copies (a Float32Array built from another view, or sliced) while it is installed. */
function copySpy() {
  const Original = globalThis.Float32Array;
  const counter = { copies: 0 };
  const proxy: Float32ArrayConstructor = new Proxy(Original, {
    construct(target, args, newTarget): object {
      const [first] = args as unknown[];
      if (args.length === 1 && ArrayBuffer.isView(first) && first.byteLength > 0) counter.copies++;
      return Reflect.construct(target, args, newTarget === proxy ? target : newTarget) as object;
    },
  });
  const slice = Original.prototype.slice;
  Original.prototype.slice = function sliceCounted(this: Float32Array, start?: number, end?: number) {
    if (this.byteLength > 0) counter.copies++;
    return slice.call(this, start, end);
  };
  globalThis.Float32Array = proxy;
  return {
    counter,
    restore() {
      globalThis.Float32Array = Original;
      Original.prototype.slice = slice;
    },
  };
}

describe('the render client against a model of its counters', () => {
  const seeds = Number(process.env.RC_MODEL_SEEDS ?? 150);
  const base = Number(process.env.RC_MODEL_BASE ?? 1);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  beforeAll(() => {
    process.on('unhandledRejection', onUnhandled);
  });
  afterAll(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  it(`agrees with the model over ${seeds} seeded sequences`, async () => {
    const disagreements: string[] = [];
    const spy = copySpy();
    try {
      for (let s = 0; s < seeds; s++) {
        const seed = base + s;
        const rand = seeded(seed * 7919);
        const maxPending = [1, 2, 3, 5, 64][Math.floor(rand() * 5)];
        const maxBytes = [32, 64, 100, 256, 1024][Math.floor(rand() * 5)];
        const maxAccepted = [1, 1, 2, 3, 6, 65536][Math.floor(rand() * 6)];
        const refMode = rand() < 0.4;
        const gate = { open: rand() < 0.5, waiting: [] as (() => void)[] };
        const lbs: Loopback[] = [];
        const posts = { ops: 0, all: 0, transferred: 0 };
        const client = new RenderClient({
          sessionId: 's',
          documentId: 'd',
          maxPending,
          maxQueuedBytes: maxBytes,
          createWorker: () => {
            const lb = createLoopback({
              maxAcceptedOperations: maxAccepted,
              maxQueued: 100,
              composite: refMode ? { tileStoreBytes: 16 } : undefined,
              yieldToEvents: () =>
                gate.open
                  ? Promise.resolve()
                  : new Promise<void>((resolve) => {
                      gate.waiting.push(resolve);
                    }),
            });
            const original = lb.postMessage.bind(lb);
            lb.postMessage = (message, transfer) => {
              posts.all++;
              if (message.type === 'execute' || message.type === 'composite') {
                posts.ops++;
                posts.transferred += transfer.length;
              }
              original(message, transfer);
            };
            lbs.push(lb);
            return lb;
          },
        });
        const model = new Model(maxPending, maxBytes);
        const sentList: Sent[] = [];
        const history: Message[] = [];
        const log: string[] = [];
        let failed = 0;
        const fail = (reason: string) => {
          if (failed++ > 0) return;
          disagreements.push(`seed ${seed}: ${reason} | ${log.slice(-10).join(' ; ')}`);
        };
        const current = () => lbs[lbs.length - 1];
        const keep = (m: Message) => {
          history.push(structuredClone(m));
        };
        const tiles = new Map<string, Float32Array>();
        let revision = 1000;
        const pendingOf = () => (client as unknown as { pending: Pending }).pending;

        model.begin();
        const started = client.start();
        await pump(current(), model);
        expect(await settled(started)).toBe(true);

        const send = async (kind: 'execute' | 'composite') => {
          const r = rand();
          const sent: Sent = { kind, bytes: 0, expectation: 'valid', tag: '', sources: [] };
          let call!: () => { operationId: string; done: Promise<Outcome> };
          let composite: { grid: Grid; tiles: ModelTile[]; revision: number } | null = null;
          if (kind === 'execute') {
            const width = 1 + Math.floor(rand() * 4);
            const height = 1 + Math.floor(rand() * 2);
            const samples = width * height * 4;
            let pixels = valid(samples);
            let payload: unknown = { width, height, pixels };
            if (r < 0.12) {
              pixels = new Float32Array(new ArrayBuffer(samples * 4 + 512), 16 * (1 + Math.floor(rand() * 3)), samples);
              pixels.set(valid(samples));
              payload = { width, height, pixels };
              sent.tag = 'view';
            } else if (r < 0.16) {
              pixels = new Float32Array(new SharedArrayBuffer(samples * 4)) as unknown as Float32Array<ArrayBuffer>;
              pixels.set(valid(samples));
              payload = { width, height, pixels };
              sent.expectation = 'either';
              sent.tag = 'shared';
            } else if (r < 0.2) {
              structuredClone(pixels.buffer, { transfer: [pixels.buffer] });
              sent.expectation = 'reject';
              sent.tag = 'detached';
            } else if (r < 0.24) {
              pixels[1] = Number.NaN;
              sent.expectation = 'either';
              sent.tag = 'nan-sample';
            } else if (r < 0.3) {
              const bad = [1.5, -1, 0, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53][Math.floor(rand() * 6)];
              payload = { width: bad, height, pixels };
              sent.expectation = 'reject';
              sent.tag = 'bad-width';
            } else if (r < 0.34) {
              payload = { width, height, pixels: valid(samples + 4) };
              sent.expectation = 'reject';
              sent.tag = 'length-mismatch';
            } else if (r < 0.37) {
              payload = { width, height, pixels: new Float64Array(samples) };
              sent.expectation = 'reject';
              sent.tag = 'float64';
            } else if (r < 0.39) {
              payload = null;
              sent.expectation = 'reject';
              sent.tag = 'null-payload';
            }
            sent.bytes = samples * 4;
            sent.sources = [pixels];
            const operation =
              rand() < 0.85 ? ({ kind: 'invert-rgb' } as const) : ({ kind: 'gain-rgb', gain: 1 + rand() } as const);
            call = () => client.execute(operation, payload as { width: number; height: number; pixels: Float32Array });
          } else {
            const tileSize = rand() < 0.8 ? 1 : 2;
            const grid: Grid = { width: 2 * tileSize, height: 2 * tileSize, tileSize };
            const count = 1 + Math.floor(rand() * 3);
            const callerTiles: {
              tx: number;
              ty: number;
              content: Float32Array;
              tileId?: string;
              tileVersion?: number;
            }[] = [];
            const modelTiles: ModelTile[] = [];
            for (const [tx, ty] of [
              [0, 0],
              [1, 0],
              [0, 1],
              [1, 1],
            ].slice(0, count)) {
              const bytes = tileSize * tileSize * 16;
              if (refMode) {
                const version = rand() < 0.3 ? 2 : 1;
                const id = `t${tx}${ty}`;
                const key = `${tileSize}:${id}@${version}`;
                let content = tiles.get(key);
                if (!content) {
                  content = valid(tileSize * tileSize * 4);
                  tiles.set(key, content);
                }
                callerTiles.push({ tx, ty, content, tileId: id, tileVersion: version });
                modelTiles.push({ id, version, bytes });
                sent.sources.push(content);
              } else {
                let content = valid(tileSize * tileSize * 4);
                if (rand() < 0.1) {
                  const view = new Float32Array(new ArrayBuffer(content.byteLength + 256), 32, content.length);
                  view.set(content);
                  content = view;
                  sent.tag = 'view';
                }
                callerTiles.push({ tx, ty, content });
                modelTiles.push({ bytes });
                sent.sources.push(content);
              }
            }
            const odd = rand();
            if (!refMode && odd < 0.05) {
              callerTiles[0].content = new Float32Array(callerTiles[0].content.length + 4);
              sent.expectation = 'reject';
              sent.tag = 'wrong-tile-size';
            } else if (!refMode && odd < 0.1) {
              const content = valid(callerTiles[0].content.length);
              content[0] = Number.NaN;
              callerTiles[0].content = content;
              sent.expectation = 'reject';
              sent.tag = 'nan-tile';
            } else if (!refMode && odd < 0.14) {
              const content = valid(callerTiles[0].content.length);
              structuredClone(content.buffer, { transfer: [content.buffer] });
              callerTiles[0].content = content;
              sent.expectation = 'reject';
              sent.tag = 'detached-tile';
            } else if (!refMode && odd < 0.17) {
              const content = new Float32Array(new SharedArrayBuffer(callerTiles[0].content.byteLength));
              content.set(valid(content.length));
              callerTiles[0].content = content;
              sent.expectation = 'either';
              sent.tag = 'shared-tile';
            }
            const at = rand() < 0.1 ? Math.max(1, revision - 5) : ++revision;
            composite = { grid, tiles: modelTiles, revision: at };
            sent.bytes = modelTiles.reduce((n, t) => n + t.bytes, 0);
            const input: CompositeInput = {
              revision: at,
              grid,
              spec: { mode: 'translate', dx: 0, dy: 0, tiles: callerTiles },
            };
            call = () => client.composite(input);
          }
          const before = { pending: client.stats().pending, tile: JSON.stringify(client.tileStats()) };
          const postedBefore = posts.ops;
          const transferredBefore = posts.transferred;
          const copiesBefore = spy.counter.copies;
          const predictedId = `op-${model.generation}-${model.nextId++}`;
          try {
            sent.handle = call();
          } catch (e) {
            sent.threw = e;
          }
          sent.handle?.done.then((o) => (sent.outcome = o));
          await nextTurn();
          sentList.push(sent);
          const posted = posts.ops - postedBefore;
          const pending = client.stats().pending;
          const copies = spy.counter.copies - copiesBefore;
          if (sent.handle && sent.handle.operationId !== predictedId)
            fail(`operation id ${sent.handle.operationId} != predicted ${predictedId}`);
          const label = `send(${kind}${sent.tag ? ':' + sent.tag : ''},${sent.bytes}B)`;
          if (model.state !== 'ready') {
            log.push(`${label} not-ready`);
            if (posted !== 0 || pending !== before.pending) fail('a client that is not ready posted or kept a request');
            if (!sent.threw && sent.outcome?.status !== 'failed')
              fail(`a send in state ${model.state} did not end failed`);
            return;
          }
          if (model.exhausted) {
            log.push(`${label} exhausted`);
            if (posted !== 0 || pending !== before.pending || copies !== 0 || sent.threw)
              fail('an exhausted client posted, kept, copied or threw');
            if (sent.outcome?.code !== 'operation-limit') fail(`exhausted send ended ${JSON.stringify(sent.outcome)}`);
            return;
          }
          if (sent.expectation === 'reject') {
            log.push(`${label} reject`);
            if (posted !== 0 || pending !== before.pending || posts.transferred !== transferredBefore)
              fail(`a rejected payload (${sent.tag}) was posted or kept`);
            if (!sent.threw && sent.outcome?.status !== 'error')
              fail(`a rejected payload (${sent.tag}) neither threw nor ended in error`);
            return;
          }
          const bytes = composite && refMode ? model.wireBytes(composite.grid, composite.tiles) : sent.bytes;
          const refused = model.predict(bytes);
          log.push(`${label} -> ${refused ?? 'accept'}`);
          if (refused === null) {
            if (sent.threw) {
              if (sent.expectation === 'valid') fail(`a valid request threw: ${String(sent.threw)}`);
              return;
            }
            if (sent.expectation === 'either' && pending === before.pending) return;
            if (posted !== 1) fail(`an accepted request posted ${posted} messages`);
            if (!sent.handle) return;
            if (composite)
              model.acceptComposite(sent.handle.operationId, composite.grid, composite.tiles, composite.revision);
            else model.acceptExecute(sent.handle.operationId, bytes);
          } else {
            if (posted !== 0 || posts.transferred !== transferredBefore)
              fail(`a request refused as ${refused} was posted or transferred`);
            if (pending !== before.pending) fail(`a request refused as ${refused} changed the pending count`);
            if (kind === 'execute' && copies !== 0) fail(`a request refused as ${refused} copied ${copies} array(s)`);
            if (JSON.stringify(client.tileStats()) !== before.tile)
              fail(`a request refused as ${refused} recorded tile traffic`);
            if (sent.threw) return fail(`a request refused as ${refused} threw: ${String(sent.threw)}`);
            if (sent.outcome?.status !== 'error' || sent.outcome.code !== refused)
              fail(`expected error ${refused}, got ${JSON.stringify(sent.outcome)}`);
            for (const source of sent.sources)
              if (source.buffer.byteLength === 0) fail('a refused request detached the caller array');
          }
        };

        const steps = 20 + Math.floor(rand() * 40);
        for (let step = 0; step < steps && failed === 0; step++) {
          const a = rand();
          const lb = current();
          if (a < 0.26) await send('execute');
          else if (a < 0.42) await send('composite');
          else if (a < 0.58) {
            const take = lb.toWorker.splice(0, 1 + Math.floor(rand() * 3));
            const rest = lb.toWorker.splice(0);
            lb.toWorker.push(...take);
            log.push(`toWorker(${take.length})`);
            await lb.deliverToWorker();
            lb.toWorker.push(...rest);
            await turns();
          } else if (a < 0.78) {
            for (let i = 0, k = 1 + Math.floor(rand() * 3); i < k && lb.toClient.length > 0; i++) {
              const m = asMessage(lb.toClient[0]);
              keep(m);
              model.deliver(m);
              log.push(`toClient(${m.type}${m.code ? ':' + m.code : ''} ${m.operationId ?? ''})`);
              lb.deliverToClient(1);
            }
            await turns();
          } else if (a < 0.82) {
            const ops = [...model.pending.values()];
            const pick = rand();
            let id = 'bogus';
            let target: ModelOp | undefined;
            if (pick < 0.6 && ops.length > 0) {
              target = ops[Math.floor(rand() * ops.length)];
              id = rand() < 0.5 ? target.callerId : target.wireId;
            } else if (pick < 0.8 && model.ended.size > 0) id = [...model.ended.keys()][0];
            log.push(`cancel(${id})`);
            const postedBefore = posts.all;
            client.cancel(id);
            await turns();
            if (target) target.cancelled = true;
            else if (posts.all !== postedBefore) fail('cancel of an unknown or ended operation posted a message');
          } else if (a < 0.86) {
            if (!gate.open || gate.waiting.length > 0) {
              log.push('openGate');
              for (const release of gate.waiting.splice(0)) release();
              if (rand() < 0.5) gate.open = true;
              await turns();
            }
          } else if (a < 0.89) {
            log.push('drain');
            gate.open = true;
            for (const release of gate.waiting.splice(0)) release();
            if (model.state === 'ready') await pump(lb, model, keep);
          } else if (a < 0.91) {
            log.push('restart');
            if (model.state === 'disposed') {
              if ((await settled(client.restart())) !== false) fail('restart() of a disposed client resolved true');
            } else {
              model.restart();
              const restarted = client.restart();
              await nextTurn();
              if (rand() < 0.2) {
                model.fail();
                current().onerror?.({ message: 'boom' });
                if ((await settled(restarted)) !== false) fail('a start resolved true after a worker error');
              } else {
                await pump(current(), model, keep);
                if ((await settled(restarted)) !== true) fail('restart() did not resolve true');
              }
              if (client.getGeneration() !== model.generation)
                fail(`generation ${client.getGeneration()} != model ${model.generation}`);
            }
          } else if (a < 0.94) {
            const want = model.renewable();
            log.push(`renew(want ${want})`);
            const generation = client.getGeneration();
            const workers = lbs.length;
            const renewed = client.renew();
            await nextTurn();
            if (want) {
              model.restart();
              await pump(current(), model, keep);
            }
            const got = await settled(renewed);
            if (got !== want) fail(`renew() resolved ${got}, the model says ${want}`);
            if (!want && (lbs.length !== workers || client.getGeneration() !== generation))
              fail('a refused renew() replaced the worker');
          } else if (a < 0.955) {
            if (model.state === 'ready' && !model.canvasHeld) {
              log.push('attachCanvas');
              model.canvasHeld = true;
              model.nextId++;
              void client.attachCanvas(fakeCanvas().asOffscreen());
              await nextTurn();
            } else if (model.state === 'ready') {
              log.push('attachCanvas twice');
              expect(() => client.attachCanvas(fakeCanvas().asOffscreen())).toThrow();
            }
          } else if (a < 0.975) {
            if (history.length > 0) {
              const m = structuredClone(history[Math.floor(rand() * history.length)]);
              log.push(`replay(${m.type} ${m.operationId ?? ''} g${m.generation})`);
              model.deliver(m);
              current().onmessage?.({ data: m });
              await nextTurn();
            }
          } else if (a < 0.99) {
            if (model.state === 'ready' || model.state === 'starting') {
              log.push('workerError');
              model.fail();
              lb.onerror?.({ message: 'boom' });
              await turns();
            }
          } else {
            log.push('dispose');
            model.dispose();
            client.dispose();
            await turns();
          }
          // After every action.
          const real = pendingOf();
          let realBytes = 0;
          for (const p of real.values()) realBytes += p.bytes;
          if (client.stats().pending !== model.pending.size)
            fail(`pending ${client.stats().pending} != model ${model.pending.size}`);
          if (client.stats().pending > maxPending) fail(`pending ${client.stats().pending} > ${maxPending}`);
          if (!Number.isFinite(realBytes) || realBytes < 0) fail(`queued bytes ${realBytes}`);
          if (realBytes !== model.queued()) fail(`queued bytes ${realBytes} != model ${model.queued()}`);
          if (realBytes > maxBytes) fail(`queued bytes ${realBytes} > budget ${maxBytes}`);
          if (client.getState() !== model.state) fail(`state ${client.getState()} != model ${model.state}`);
          if (client.isExhausted() !== model.exhausted)
            fail(`exhausted ${client.isExhausted()} != model ${model.exhausted}`);
          if (JSON.stringify([...real.keys()].sort()) !== JSON.stringify([...model.pending.keys()].sort()))
            fail('pending ids differ from the model');
        }
        // Drain; an idle client then accepts a request of exactly the byte budget.
        gate.open = true;
        for (const release of gate.waiting.splice(0)) release();
        if (model.state === 'ready') await pump(current(), model, keep);
        if (client.stats().pending !== model.pending.size)
          fail(`after drain pending ${client.stats().pending} != model ${model.pending.size}`);
        if (model.state === 'ready' && model.pending.size === 0 && !model.exhausted && failed === 0) {
          const width = Math.floor(maxBytes / 16);
          const probe = client.execute({ kind: 'invert-rgb' }, { width, height: 1, pixels: valid(width * 4) });
          await nextTurn();
          const first = await Promise.race([probe.done, nextTurn().then(() => null)]);
          if (first !== null) fail(`an idle client refused a request of exactly the budget: ${JSON.stringify(first)}`);
        }
        model.dispose();
        client.dispose();
        await turns();
        for (const sent of sentList) {
          if (sent.handle && !sent.outcome) fail(`operation ${sent.handle.operationId} never settled`);
          const end = sent.handle ? model.ended.get(sent.handle.operationId) : undefined;
          if (!end || !sent.outcome || sent.tag === 'nan-sample') continue;
          if (end.how !== sent.outcome.status)
            fail(`operation ${sent.handle?.operationId}: model ${end.how}, real ${sent.outcome.status}`);
          if (end.how === 'error' && end.code && sent.outcome.code !== end.code)
            fail(`operation ${sent.handle?.operationId}: code ${sent.outcome.code} != ${end.code}`);
        }
        // Enough has been shown: do not wait out every remaining sequence of a client that is broken.
        if (disagreements.length >= 5) break;
      }
    } finally {
      spy.restore();
    }
    expect(disagreements.slice(0, 20)).toEqual([]);
    expect(unhandled).toEqual([]);
  }, 600_000);
});
