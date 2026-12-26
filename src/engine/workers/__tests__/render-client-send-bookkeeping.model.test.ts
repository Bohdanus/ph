/**
 * PEWORK-1525: the render client's bookkeeping when `postMessage` throws, against an independent model, over seeded random
 * sequences, on the real client and a scripted fake worker whose post can be armed to throw once for one message type.
 *
 * The model knows only the stated behaviour. What the worker is believed to hold (tile ids and versions in recency order,
 * the grid, the highest revision, the traffic counters) moves only for a composite that `postMessage` ACCEPTED: a composite
 * whose post throws is rethrown to its caller and leaves all of it, and the pending set, exactly as it was. An accepted
 * post refreshes the tiles it references, then records the tiles it uploads (oldest forgotten first beyond
 * `maxTrackedTileIds`), then raises the revision. A grid change clears the record. A resend after `unknown-tile` forgets the
 * named tiles (the worker said it lacks them), takes a new operation ID, and if its own post throws ends only that
 * operation as `failed`, without counting a resend. A cancel whose post throws is rethrown and leaves the cancellation
 * state as it was (an earlier sent cancellation still wins, a never-sent one does not make the operation `cancelled`).
 * Every accepted request ends exactly once, a restart or a worker error ends everything still pending, and a restarted
 * worker is believed to hold nothing.
 *
 * After every step the posts the worker saw (kind, operation ID, revision, grid, and per tile content, reference or
 * anonymous), whether the call threw and what, the endings, `stats()` and `tileStats()` are compared with the model's. At
 * the end of each sequence the pending operations are drained and every tile id at both versions is sent once more, so
 * that what the client believed about recency and the worker's store shows in whether each went as a reference or with
 * content.
 *
 * What the fake cannot show: a real `postMessage` can also lose a message silently (a worker that is already gone) and
 * answers on a later task, never inside the post; the model assumes the second and cannot see the first.
 *
 * `RC_SEND_SEEDS` sets the number of sequences (default 1000; 10000 take a few seconds), `RC_SEND_BASE` shifts the first
 * seed. Lives under src/, so no meta-test registration is needed.
 */
import { describe, expect, it } from 'vitest';

import {
  ALGORITHM_VERSIONS,
  WORKER_PROTOCOL_VERSION,
  type CompositeGrid,
  type UploadTile,
} from '../../contracts/worker-protocol';
import { RenderClient, type CompositeInput, type CompositeInputTile, type WorkerLike } from '../render-client';

const SEEDS = Number(process.env.RC_SEND_SEEDS ?? 1000);
const BASE = Number(process.env.RC_SEND_BASE ?? 1);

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

const ids = { sessionId: 's1', documentId: 'd1' };
const boom = new Error('DataCloneError: scripted');
/** Two grids of 3x3 tiles: two across, and three across. */
const GRIDS: CompositeGrid[] = [
  { width: 6, height: 3, tileSize: 3 },
  { width: 9, height: 3, tileSize: 3 },
];
const NAMES = ['a', 'b', 'c', 'd'];
const TILE_SAMPLES = 3 * 3 * 4;

type TileDesc = { tx: number; id: number; ver: number; anon: boolean };
type Op =
  | { k: 'comp'; normal: boolean; grid: number; layers: TileDesc[][]; rev: number; fail: boolean }
  | { k: 'exec'; fail: boolean }
  | { k: 'cancel'; pick: number; fail: boolean }
  | { k: 'accept'; pick: number }
  | { k: 'finish'; pick: number }
  | { k: 'cancelled'; pick: number }
  | { k: 'unknown'; pick: number; mask: number; fail: boolean; skew: number }
  | { k: 'late'; pick: number }
  | { k: 'restart' }
  | { k: 'werror' }
  | { k: 'oldgen' }
  | { k: 'drain' };
type Cfg = { maxPending: number; maxTracked: number };

function generate(seed: number): { cfg: Cfg; ops: Op[] } {
  const rnd = seeded(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const cfg: Cfg = { maxPending: 3 + int(3), maxTracked: 2 + int(3) };
  const count = 12 + int(40);
  const ops: Op[] = [];
  let rev = 1;
  let lastGrid = 0;
  const fail = () => rnd() < 0.3;
  for (let i = 0; i < count; i++) {
    const r = rnd();
    if (r < 0.3) {
      const grid = rnd() < 0.9 ? 0 : 1;
      lastGrid = grid;
      const across = GRIDS[grid]!.width / 3;
      const normal = rnd() < 0.4;
      const layerCount = normal ? 1 + int(2) : 1;
      const versionOf = new Map<number, number>();
      const version = (id: number) => {
        if (!versionOf.has(id)) versionOf.set(id, 1 + int(2));
        return versionOf.get(id)!;
      };
      const layers: TileDesc[][] = [];
      for (let l = 0; l < layerCount; l++) {
        const tiles: TileDesc[] = [];
        for (let tx = 0; tx < across; tx++) {
          if (rnd() < 0.3) continue;
          const id = int(NAMES.length);
          tiles.push({ tx, id, ver: version(id), anon: rnd() < 0.12 });
        }
        if (tiles.length === 0) tiles.push({ tx: 0, id: 0, ver: version(0), anon: false });
        layers.push(tiles);
      }
      rev = rnd() < 0.8 ? rev + 1 : Math.max(0, rev - int(2));
      ops.push({ k: 'comp', normal, grid, layers, rev, fail: fail() });
    } else if (r < 0.35) ops.push({ k: 'exec', fail: fail() });
    else if (r < 0.47) ops.push({ k: 'cancel', pick: int(1000), fail: fail() });
    else if (r < 0.59) ops.push({ k: 'accept', pick: int(1000) });
    else if (r < 0.75) ops.push({ k: 'finish', pick: int(1000) });
    else if (r < 0.77) ops.push({ k: 'cancelled', pick: int(1000) });
    else if (r < 0.9)
      ops.push({ k: 'unknown', pick: int(1000), mask: 1 + int(7), fail: fail(), skew: rnd() < 0.1 ? 1 : 0 });
    else if (r < 0.93) ops.push({ k: 'late', pick: int(1000) });
    else if (r < 0.945) ops.push({ k: 'restart' });
    else if (r < 0.955) ops.push({ k: 'werror' });
    else if (r < 0.96) ops.push({ k: 'oldgen' });
    else ops.push({ k: 'accept', pick: int(1000) });
  }
  // Settle what is left, then ask for every id at both versions: the answers show what the client believed was sent.
  ops.push({ k: 'drain' });
  for (let id = 0; id < NAMES.length; id++) {
    for (const ver of [1, 2]) {
      rev += 1;
      ops.push({
        k: 'comp',
        normal: false,
        grid: lastGrid,
        layers: [[{ tx: 0, id, ver, anon: false }]],
        rev,
        fail: false,
      });
      ops.push({ k: 'drain' });
    }
  }
  return { cfg, ops };
}

/** One content array per tile id and version: the same id and version always names the same array. */
function contentOf() {
  const cache = new Map<string, Float32Array>();
  return (id: number, ver: number) => {
    const key = `${id}@${ver}`;
    let content = cache.get(key);
    if (!content) {
      content = new Float32Array(TILE_SAMPLES);
      content[3] = 1;
      cache.set(key, content);
    }
    return content;
  };
}

// ---------------------------------------------------------------- the model

type MTile = TileDesc;
type MOp = {
  kind: 'comp' | 'exec';
  caller: string;
  wire: string;
  rev: number;
  grid: number;
  normal: boolean;
  layers: MTile[][];
  accepted: boolean;
  cancelRequested: boolean;
  resent: boolean;
};
type Plan = { gridChanged: boolean; uploads: [number, number][]; refs: [number, number][]; sig: string };

class Model {
  gen = 1;
  nextId = 1;
  state: 'ready' | 'failed' = 'ready';
  /** Believed to be in the worker's tile store, least recently sent first. */
  sent: [number, number][] = [];
  grid: number | null = null;
  lastRev = Number.NEGATIVE_INFINITY;
  traffic = { uploads: 0, references: 0, resends: 0 };
  pending = new Map<string, MOp>();
  retired: string[] = [];
  live: string[] = [];
  stats = { invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0 };
  posts: string[] = [];
  settled: string[] = [];
  thrown = false;
  cover: Record<string, number> = {};

  readonly cfg: Cfg;

  constructor(cfg: Cfg) {
    this.cfg = cfg;
  }

  hit(name: string) {
    this.cover[name] = (this.cover[name] ?? 0) + 1;
  }
  private index(id: number) {
    return this.sent.findIndex((e) => e[0] === id);
  }
  private version(id: number): number | undefined {
    return this.sent[this.index(id)]?.[1];
  }
  private touch(id: number, ver: number) {
    const i = this.index(id);
    if (i >= 0) this.sent.splice(i, 1);
    this.sent.push([id, ver]);
  }
  private settle(p: MOp, outcome: string) {
    this.pending.delete(p.wire);
    this.retired.push(p.wire);
    this.live = this.live.filter((c) => c !== p.caller);
    this.settled.push(`${p.caller}=${outcome}`);
  }
  private plan(p: MOp): Plan {
    const gridChanged = this.grid === null || this.grid !== p.grid;
    const seen = new Set<number>();
    const uploads: [number, number][] = [];
    const refs: [number, number][] = [];
    const layers = p.layers.map((l) =>
      l
        .map((t) => {
          if (t.anon) return `${t.tx}:A`;
          if (seen.has(t.id)) return `${t.tx}:R${t.id}@${t.ver}`;
          seen.add(t.id);
          if (!gridChanged && this.version(t.id) === t.ver) {
            refs.push([t.id, t.ver]);
            return `${t.tx}:R${t.id}@${t.ver}`;
          }
          uploads.push([t.id, t.ver]);
          return `${t.tx}:C${t.id}@${t.ver}`;
        })
        .join(',')
    );
    const sig = `composite ${p.wire} rev${p.rev} g${p.grid} ${p.normal ? 'N' : 'T'} ${layers.join('|')}`;
    return { gridChanged, uploads, refs, sig };
  }
  /** What an accepted post changes: references first, then uploads, then the revision. */
  private commit(p: MOp, plan: Plan) {
    if (plan.gridChanged) {
      this.sent = [];
      this.grid = p.grid;
    }
    for (const [id, ver] of plan.refs) this.touch(id, ver);
    for (const [id, ver] of plan.uploads) {
      this.touch(id, ver);
      if (this.sent.length > this.cfg.maxTracked) this.sent.shift();
    }
    this.traffic.uploads += plan.uploads.length;
    this.traffic.references += plan.refs.length;
    this.lastRev = Math.max(this.lastRev, p.rev);
  }

  private begin(): string {
    return `op-${this.gen}-${this.nextId++}`;
  }

  comp(op: Extract<Op, { k: 'comp' }>): string {
    const caller = this.begin();
    if (this.state !== 'ready') {
      this.settled.push(`${caller}=failed`);
      return caller;
    }
    if (this.pending.size >= this.cfg.maxPending) {
      this.hit('queueFull');
      this.settled.push(`${caller}=error:queue-full`);
      return caller;
    }
    const p: MOp = {
      kind: 'comp',
      caller,
      wire: caller,
      rev: op.rev,
      grid: op.grid,
      normal: op.normal,
      layers: op.layers,
      accepted: false,
      cancelRequested: false,
      resent: false,
    };
    const plan = this.plan(p);
    if (op.fail) {
      this.hit('compSendFail');
      if (plan.gridChanged) this.hit('compSendFailGridChange');
      if (plan.refs.length > 0) this.hit('compSendFailWithRefs');
      this.thrown = true;
      return caller;
    }
    if (plan.refs.length > 0) this.hit('compWithRefs');
    if (this.sent.length + plan.uploads.length > this.cfg.maxTracked) this.hit('compEvicts');
    this.posts.push(plan.sig);
    this.commit(p, plan);
    this.pending.set(caller, p);
    this.live.push(caller);
    return caller;
  }

  exec(fail: boolean): string {
    const caller = this.begin();
    if (this.state !== 'ready') {
      this.settled.push(`${caller}=failed`);
      return caller;
    }
    if (this.pending.size >= this.cfg.maxPending) {
      this.settled.push(`${caller}=error:queue-full`);
      return caller;
    }
    if (fail) {
      this.thrown = true;
      return caller;
    }
    this.posts.push(`execute ${caller}`);
    this.pending.set(caller, {
      kind: 'exec',
      caller,
      wire: caller,
      rev: 0,
      grid: 0,
      normal: false,
      layers: [],
      accepted: false,
      cancelRequested: false,
      resent: false,
    });
    this.live.push(caller);
    return caller;
  }

  cancel(caller: string, fail: boolean) {
    const p = [...this.pending.values()].find((q) => q.caller === caller);
    if (!p || this.state !== 'ready') return;
    if (fail) {
      this.hit(p.cancelRequested ? 'cancelFailAfterCancel' : 'cancelFail');
      this.thrown = true;
      return;
    }
    this.posts.push(`cancel ${p.wire}`);
    p.cancelRequested = true;
  }

  reply(kind: 'accepted' | 'finish' | 'cancelled', wire: string) {
    if (this.state !== 'ready') return;
    const p = this.pending.get(wire);
    if (!p) {
      this.stats.unknownOperation++;
      return;
    }
    if (kind === 'accepted') {
      if (p.accepted) this.stats.outOfOrder++;
      else p.accepted = true;
    } else if (!p.accepted) {
      this.stats.outOfOrder++;
    } else if (kind === 'cancelled' || p.cancelRequested) {
      this.settle(p, 'cancelled');
    } else {
      this.settle(p, p.kind === 'comp' ? 'frame' : 'done');
    }
  }

  unknown(wire: string, names: [number, number][], replyRev: number, fail: boolean) {
    if (this.state !== 'ready') return;
    const p = this.pending.get(wire);
    if (!p) {
      this.stats.unknownOperation++;
      return;
    }
    if (p.kind !== 'comp' || p.accepted || replyRev !== p.rev) {
      this.stats.outOfOrder++;
      return;
    }
    if (p.cancelRequested) {
      this.hit('unknownAfterCancel');
      this.settle(p, 'cancelled');
      return;
    }
    if (p.resent) {
      this.settle(p, 'refused');
      return;
    }
    if (this.lastRev > p.rev) {
      this.hit('unknownStale');
      this.settle(p, 'stale');
      return;
    }
    for (const [id, ver] of names) if (this.version(id) === ver) this.sent.splice(this.index(id), 1);
    this.pending.delete(p.wire);
    this.retired.push(p.wire);
    p.wire = this.begin();
    p.resent = true;
    this.pending.set(p.wire, p);
    const plan = this.plan(p);
    if (fail) {
      this.hit('resendFail');
      this.settle(p, 'failed');
      return;
    }
    this.hit('resendOk');
    this.posts.push(plan.sig);
    this.commit(p, plan);
    this.traffic.resends++;
  }

  private teardown(outcome: string) {
    for (const p of [...this.pending.values()]) this.settle(p, outcome);
  }
  restart() {
    this.hit('restart');
    this.teardown('restarted');
    this.gen++;
    this.sent = [];
    this.grid = null;
    this.lastRev = Number.NEGATIVE_INFINITY;
    this.state = 'ready';
  }
  werror() {
    this.hit('workerError');
    this.teardown('failed');
    this.state = 'failed';
  }
  dispose() {
    this.teardown('restarted');
  }
}

// ------------------------------------------------------------ the real client

type Mismatch = { step: number; op: string; what: string; model?: unknown; real?: unknown };

function describePost(m: Record<string, unknown>): string | null {
  const type = m.type as string;
  if (type === 'initialize' || type === 'dispose') return null;
  if (type === 'cancel' || type === 'execute') return `${type} ${m.operationId as string}`;
  const spec = m.spec as {
    mode: string;
    tiles?: Record<string, unknown>[];
    layers?: { tiles: Record<string, unknown>[] }[];
  };
  const lists = spec.mode === 'normal' ? spec.layers!.map((l) => l.tiles) : [spec.tiles!];
  const grid = GRIDS.findIndex((g) => g.width === (m.grid as CompositeGrid).width);
  const shape = lists.map((tiles) =>
    tiles
      .map((t) => {
        if (t.tileId === undefined) return `${t.tx as number}:A`;
        const id = NAMES.indexOf(t.tileId as string);
        return `${t.tx as number}:${'content' in t ? 'C' : 'R'}${id}@${t.tileVersion as number}`;
      })
      .join(',')
  );
  return `composite ${m.operationId as string} rev${m.revision as number} g${grid} ${spec.mode === 'normal' ? 'N' : 'T'} ${shape.join('|')}`;
}

const settledOf = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

async function run(cfg: Cfg, ops: Op[], cover?: Record<string, number>): Promise<Mismatch | null> {
  const content = contentOf();
  const model = new Model(cfg);
  const posts: string[] = [];
  const armed = new Set<string>();
  const endings: string[] = [];
  const workers: WorkerLike[] = [];
  const handlers: ((event: { data: unknown }) => void)[] = [];
  const create = (): WorkerLike => {
    const worker: WorkerLike = {
      postMessage(message) {
        const type = (message as { type: string }).type;
        if (armed.delete(type)) throw boom;
        const text = describePost(message as unknown as Record<string, unknown>);
        if (text) posts.push(text);
      },
      onmessage: null,
      onerror: null,
      terminate() {},
    };
    workers.push(worker);
    return worker;
  };
  const client = new RenderClient({
    ...ids,
    createWorker: create,
    maxPending: cfg.maxPending,
    maxTrackedTileIds: cfg.maxTracked,
  });
  const current = () => workers[workers.length - 1]!;
  const send = (data: object) =>
    current().onmessage?.({ data: { ...ids, generation: client.getGeneration(), ...data } });
  const ready = async (starting: Promise<boolean>) => {
    handlers.push(current().onmessage!);
    send({ type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION });
    await starting;
  };
  await ready(client.start());
  const track = (id: string, done: Promise<{ status: string; code?: string }>) => {
    void done.then((o) => endings.push(`${id}=${o.status === 'error' ? `error:${o.code}` : o.status}`));
  };
  const frame = (wire: string, p: MOp) => {
    const g = GRIDS[p.grid]!;
    return {
      type: 'frame',
      operationId: wire,
      revision: p.rev,
      path: 'cpu',
      deviceGeneration: 0,
      width: g.width,
      height: g.height,
      pixels: new Float32Array(g.width * g.height * 4),
      presented: false,
      stats: {
        tilesWithContent: 0,
        tilesReferenced: 0,
        gpu: null,
        canvas: null,
        tileStore: { budgetBytes: 1, bytes: 0, entries: 0, evictions: 0 },
      },
    };
  };
  const answer = (kind: 'accepted' | 'finish' | 'cancelled', wire: string) => {
    const p = model.pending.get(wire);
    model.reply(kind, wire);
    if (kind === 'finish' && p?.kind === 'exec') {
      send({
        type: 'result',
        operationId: wire,
        algorithmVersion: ALGORITHM_VERSIONS['invert-rgb'],
        output: { width: 2, height: 2, pixels: new Float32Array(16) },
      });
    } else if (kind === 'finish' && p?.kind === 'comp') send(frame(wire, p));
    else send({ type: kind === 'finish' ? 'accepted' : kind, operationId: wire });
  };

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    const before = posts.length;
    endings.length = 0;
    model.posts = [];
    model.settled = [];
    model.thrown = false;
    armed.clear();
    let thrown: unknown = null;
    let caller: string | null = null;
    const expectedCaller = (id: string): Mismatch | null =>
      caller !== null && caller !== id
        ? { step: i, op: JSON.stringify(op), what: 'operation id', model: id, real: caller }
        : null;
    switch (op.k) {
      case 'comp': {
        const id = model.comp(op);
        if (op.fail) armed.add('composite');
        const tilesOf = (l: TileDesc[]): CompositeInputTile[] =>
          l.map((t): CompositeInputTile =>
            t.anon
              ? { tx: t.tx, ty: 0, content: new Float32Array(content(t.id, t.ver)) }
              : ({
                  tx: t.tx,
                  ty: 0,
                  content: content(t.id, t.ver),
                  tileId: NAMES[t.id]!,
                  tileVersion: t.ver,
                } satisfies UploadTile)
          );
        const input: CompositeInput = {
          revision: op.rev,
          grid: GRIDS[op.grid]!,
          spec: op.normal
            ? { mode: 'normal', layers: op.layers.map((l) => ({ opacity: 1, tiles: tilesOf(l) })) }
            : { mode: 'translate', dx: 0, dy: 0, tiles: tilesOf(op.layers[0]!) },
        };
        try {
          const r = client.composite(input);
          caller = r.operationId;
          track(r.operationId, r.done);
        } catch (e) {
          thrown = e;
        }
        const bad = expectedCaller(id);
        if (bad) return bad;
        break;
      }
      case 'exec': {
        const id = model.exec(op.fail);
        if (op.fail) armed.add('execute');
        try {
          const r = client.execute({ kind: 'invert-rgb' }, { width: 2, height: 2, pixels: new Float32Array(16) });
          caller = r.operationId;
          track(r.operationId, r.done);
        } catch (e) {
          thrown = e;
        }
        const bad = expectedCaller(id);
        if (bad) return bad;
        break;
      }
      case 'cancel': {
        if (model.live.length === 0) continue;
        const target = model.live[op.pick % model.live.length]!;
        model.cancel(target, op.fail);
        if (op.fail) armed.add('cancel');
        try {
          client.cancel(target);
        } catch (e) {
          thrown = e;
        }
        break;
      }
      case 'accept':
      case 'finish':
      case 'cancelled': {
        const pool = [...model.pending.keys()];
        if (pool.length === 0) continue;
        answer(op.k === 'accept' ? 'accepted' : op.k, pool[op.pick % pool.length]!);
        break;
      }
      case 'late': {
        if (model.retired.length === 0) continue;
        const wire = model.retired[op.pick % model.retired.length]!;
        model.reply('accepted', wire);
        send({ type: 'accepted', operationId: wire });
        break;
      }
      case 'unknown': {
        const comps = [...model.pending.values()].filter((p) => p.kind === 'comp');
        if (comps.length === 0) continue;
        const p = comps[op.pick % comps.length]!;
        const named = new Map<number, MTile>();
        for (const t of p.layers.flat()) if (!t.anon && !named.has(t.id)) named.set(t.id, t);
        const list = [...named.values()];
        if (list.length === 0) continue;
        const chosen = list.filter((_, j) => (op.mask >> (j % 3)) & 1);
        const names = chosen.length > 0 ? chosen : [list[0]!];
        const wire = p.wire;
        model.unknown(
          wire,
          names.map((t) => [t.id, t.ver]),
          p.rev + op.skew,
          op.fail
        );
        if (op.fail) armed.add('composite');
        send({
          type: 'refused',
          operationId: wire,
          revision: p.rev + op.skew,
          reason: 'unknown-tile',
          tile: null,
          unknownTiles: names.map((t) => ({ tx: t.tx, ty: 0, tileId: NAMES[t.id], tileVersion: t.ver })),
        });
        break;
      }
      case 'restart': {
        model.restart();
        await ready(client.restart());
        break;
      }
      case 'werror': {
        if (model.state !== 'ready') continue;
        model.werror();
        current().onerror?.({});
        break;
      }
      case 'oldgen': {
        if (handlers.length < 2) continue;
        model.stats.staleIdentity++;
        handlers[0]!({ data: { ...ids, generation: 1, type: 'accepted', operationId: 'op-1-1' } });
        break;
      }
      case 'drain': {
        for (const wire of [...model.pending.keys()]) {
          if (!model.pending.get(wire)?.accepted) answer('accepted', wire);
          answer('finish', wire);
        }
        break;
      }
    }
    await settledOf();
    armed.clear();
    const mismatch = (what: string, expected: unknown, real: unknown): Mismatch => ({
      step: i,
      op: JSON.stringify(op),
      what,
      model: expected,
      real,
    });
    const realPosts = posts.slice(before);
    if (JSON.stringify(realPosts) !== JSON.stringify(model.posts)) return mismatch('posts', model.posts, realPosts);
    if ((thrown !== null) !== model.thrown) return mismatch('threw', model.thrown, thrown !== null);
    if (thrown !== null && thrown !== boom) return mismatch('the thrown value', 'the scripted error', String(thrown));
    if (JSON.stringify([...endings].sort()) !== JSON.stringify([...model.settled].sort())) {
      return mismatch('endings', [...model.settled].sort(), [...endings].sort());
    }
    const expectedStats = { ...model.stats, pending: model.pending.size };
    if (JSON.stringify(client.stats()) !== JSON.stringify(expectedStats))
      return mismatch('stats', expectedStats, client.stats());
    const expectedTiles = { ...model.traffic, trackedIds: model.sent.length };
    if (JSON.stringify(client.tileStats()) !== JSON.stringify(expectedTiles)) {
      return mismatch('tileStats', expectedTiles, client.tileStats());
    }
  }
  endings.length = 0;
  model.settled = [];
  model.dispose();
  client.dispose();
  await settledOf();
  if (JSON.stringify([...endings].sort()) !== JSON.stringify([...model.settled].sort())) {
    return { step: ops.length, op: 'dispose', what: 'endings at dispose', model: model.settled, real: endings };
  }
  if (client.stats().pending !== 0)
    return { step: ops.length, op: 'dispose', what: 'pending after dispose', real: client.stats().pending };
  if (cover) for (const [k, v] of Object.entries(model.cover)) cover[k] = (cover[k] ?? 0) + v;
  return null;
}

/** Greedy removal of steps that keep the same kind of disagreement, so a failure names a short sequence. */
async function shrink(cfg: Cfg, ops: Op[], what: string): Promise<Op[]> {
  let current = ops;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = current.length - 1; i >= 0; i--) {
      const candidate = current.filter((_, j) => j !== i);
      if ((await run(cfg, candidate))?.what === what) {
        current = candidate;
        changed = true;
      }
    }
  }
  return current;
}

describe('render client send bookkeeping against an independent model', () => {
  it(`agrees with the model over ${SEEDS} seeded sequences, and the sequences reach what they are for`, async () => {
    const cover: Record<string, number> = {};
    for (let s = 0; s < SEEDS; s++) {
      const seed = BASE + s;
      const { cfg, ops } = generate(seed);
      const mismatch = await run(cfg, ops, cover);
      if (mismatch) {
        const small = await shrink(cfg, ops, mismatch.what);
        const again = await run(cfg, small);
        throw new Error(
          `seed ${seed}: ${JSON.stringify(mismatch)}\nshortest sequence (${small.length} of ${ops.length} steps) ${JSON.stringify(cfg)}: ${JSON.stringify(small)}\nits mismatch: ${JSON.stringify(again)}`
        );
      }
    }
    // The sequences must keep reaching the cases the model exists for, or a green run proves nothing.
    if (SEEDS >= 100) {
      for (const name of [
        'compSendFail',
        'compSendFailGridChange',
        'compSendFailWithRefs',
        'compWithRefs',
        'compEvicts',
        'cancelFail',
        'cancelFailAfterCancel',
        'resendOk',
        'resendFail',
        'unknownStale',
        'unknownAfterCancel',
        'queueFull',
        'restart',
        'workerError',
      ]) {
        expect(cover[name] ?? 0, name).toBeGreaterThan(0);
      }
    }
  });
});
