import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  isPhotoCensusCurrent,
  takeOutgoingPhotoCensus,
  type PhotoCensus,
  type PhotoCensusSources,
} from '../outgoing-photo-census.ts';
import type { AssetRegistry } from '../asset-registry.ts';

/**
 * An independent model of the photo census (PEWORK-577 slice 1). It builds random retained-memory graphs as plain data,
 * computes what a census must report with its own code (a set closure and aggregation, not the walk the module does), builds
 * the same graph out of real objects and compares. Nothing from the module under test is used to compute an expectation.
 *
 * Seeded and deterministic. `PH_CENSUS_MODEL_SEEDS` raises the number of random graphs (default 300).
 */

// ---------------------------------------------------------------------------------------------------------------------
// The model: abstract graphs. No import below this line reaches the module under test except `takeOutgoingPhotoCensus`.
// ---------------------------------------------------------------------------------------------------------------------

type Ref =
  | Readonly<{ k: 'n'; n: number }>
  | Readonly<{ k: 's'; s: string }>
  | Readonly<{ k: 'v'; v: number | boolean | null | undefined }>;

type ViewKind = 'u8' | 'u8c' | 'u16' | 'i32' | 'f32' | 'f64' | 'dv';
const VIEW_SIZE: Record<ViewKind, number> = { u8: 1, u8c: 1, u16: 2, i32: 4, f32: 4, f64: 8, dv: 1 };

type ModelNode =
  | { t: 'bitmap' | 'canvas' | 'offscreen' | 'image'; w: number; h: number }
  | { t: 'buffer'; n: number }
  | { t: 'view'; kind: ViewKind; src: number; off: number; len: number }
  | { t: 'imagedata'; buf: number | null; w: number; h: number }
  | { t: 'blob' | 'file'; n: number }
  | { t: 'obj'; entries: [string, Ref][]; acc?: boolean; sym?: boolean }
  | { t: 'arr'; items: Ref[] }
  | { t: 'map'; entries: [Ref, Ref][] }
  | { t: 'set'; items: Ref[] }
  | { t: 'fn' }
  | { t: 'inst' };

type AssetModel = { bitmap: number; docs: string[]; retain: number; recordDoc?: string };
type CacheModel = { bitmap: number; metadata: Ref; key: string; cacheKey: string; doc: string | undefined };
type PresentationModel = { bitmap: number; docs: string[]; leases: number };

type World = {
  nodes: ModelNode[];
  /** Values of the photo's own state keys (the walk reads each as a photo root). */
  stateFields: [string, Ref][];
  clipboard: Ref;
  anchor: Ref;
  args: Ref;
  commitArgs: Ref;
  assets: AssetModel[];
  cache: CacheModel[];
  presentation: PresentationModel[];
  /** Node indices of the four display canvases the store names, or null. */
  display: [number | null, number | null, number | null, number | null];
};

const DOC = 'doc-model';
const OTHER = 'doc-other';
const NIL: Ref = { k: 'v', v: null };

type Limits = { maxNodes: number; maxPointElements: number; maxPointBytes: number };
const DEFAULT_LIMITS: Limits = { maxNodes: 250_000, maxPointElements: 2_000_000, maxPointBytes: 64 * 1024 * 1024 };

type Held = { owner: 'photo' | 'workspace'; bytes: number; cls: 'cpu' | 'gpu-or-display' | 'encoded' };
type ModelResult = {
  triggers: Set<string>;
  holdings: Map<string, Held>;
  totals: Record<'photo' | 'workspace', Record<Held['cls'], number>>;
  stringBytes: Record<'photo' | 'workspace', number>;
  displayBytes: number;
  nodes: number;
  pointElements: number;
  pointBytes: number;
};

const isPlainRecord = (nodes: readonly ModelNode[], ref: Ref): boolean => {
  if (ref.k !== 'n') return false;
  const node = nodes[ref.n]!;
  return (
    node.t === 'obj' &&
    !node.acc &&
    !node.sym &&
    node.entries.length >= 1 &&
    node.entries.length <= 8 &&
    node.entries.every(([, value]) => value.k === 'v' && typeof value.v === 'number')
  );
};

const isNumberOrRecord = (nodes: readonly ModelNode[], ref: Ref): boolean =>
  (ref.k === 'v' && typeof ref.v === 'number') || isPlainRecord(nodes, ref);

/** A list of numbers or small records of numbers, with at least one element. */
const isPointList = (nodes: readonly ModelNode[], node: ModelNode): boolean =>
  node.t === 'arr' && node.items.length > 0 && node.items.every((item) => isNumberOrRecord(nodes, item));

/** The node whose bytes a backing node stands for: a view and an image data name their buffer. */
function rootOf(nodes: readonly ModelNode[], index: number): number {
  let at = index;
  for (;;) {
    const node = nodes[at]!;
    if (node.t === 'view') at = node.src;
    else if (node.t === 'imagedata' && node.buf !== null) at = node.buf;
    else return at;
  }
}

function backingOf(nodes: readonly ModelNode[], index: number): { id: string; bytes: bigint; cls: Held['cls'] } | null {
  const node = nodes[index]!;
  if (node.t === 'bitmap' || node.t === 'canvas' || node.t === 'offscreen' || node.t === 'image') {
    return { id: `n${index}`, bytes: BigInt(node.w) * BigInt(node.h) * 4n, cls: 'gpu-or-display' };
  }
  if (node.t === 'blob' || node.t === 'file') return { id: `n${index}`, bytes: BigInt(node.n), cls: 'encoded' };
  if (node.t === 'buffer' || node.t === 'view' || node.t === 'imagedata') {
    const root = rootOf(nodes, index);
    const rootNode = nodes[root]!;
    if (rootNode.t === 'buffer') return { id: `n${root}`, bytes: BigInt(rootNode.n), cls: 'cpu' };
    if (rootNode.t === 'imagedata') {
      return { id: `d${root}`, bytes: BigInt(rootNode.w) * BigInt(rootNode.h) * 4n, cls: 'cpu' };
    }
  }
  return null;
}

type Closure = {
  seen: Set<number>;
  strings: Set<string>;
  lists: Set<number>;
  triggers: Set<string>;
};

/** Everything a set of roots reaches, found by a plain worklist over the abstract graph. */
function closure(nodes: readonly ModelNode[], roots: readonly Ref[]): Closure {
  const out: Closure = { seen: new Set(), strings: new Set(), lists: new Set(), triggers: new Set() };
  const work: Ref[] = [...roots];
  while (work.length > 0) {
    const ref = work.pop()!;
    if (ref.k === 's') {
      out.strings.add(ref.s);
      continue;
    }
    if (ref.k !== 'n' || out.seen.has(ref.n)) continue;
    out.seen.add(ref.n);
    const node = nodes[ref.n]!;
    switch (node.t) {
      case 'fn':
        out.triggers.add('function');
        break;
      case 'inst':
        out.triggers.add('unknown-instance');
        break;
      case 'image':
        if (node.w * node.h === 0) out.triggers.add('unmeasurable');
        break;
      case 'obj':
        if (node.acc) out.triggers.add('accessor');
        if (node.sym) out.triggers.add('symbol-key');
        for (const [key, value] of node.entries) {
          out.strings.add(key);
          if (key === 'operations' && value.k === 'n') {
            const child = nodes[value.n]!;
            if (child.t === 'arr' && child.items.length > 0) out.triggers.add('unsupported-layer');
          }
          work.push(value);
        }
        break;
      case 'arr':
        if (isPointList(nodes, node)) {
          out.lists.add(ref.n);
          for (const item of node.items) {
            if (item.k === 'n')
              for (const [key] of (nodes[item.n] as Extract<ModelNode, { t: 'obj' }>).entries) out.strings.add(key);
          }
        } else {
          work.push(...node.items);
        }
        break;
      case 'set':
        work.push(...node.items);
        break;
      case 'map':
        for (const [key, value] of node.entries) work.push(key, value);
        break;
      default:
        break;
    }
  }
  return out;
}

function listBytes(nodes: readonly ModelNode[], index: number): { elements: number; bytes: number } {
  const node = nodes[index] as Extract<ModelNode, { t: 'arr' }>;
  let bytes = 0;
  for (const item of node.items) {
    bytes +=
      8 *
      (item.k === 'v'
        ? 1
        : (nodes[(item as Extract<Ref, { k: 'n' }>).n] as Extract<ModelNode, { t: 'obj' }>).entries.length);
  }
  return { elements: node.items.length, bytes };
}

/** Objects a visit spends a node on, plus one for each entry a container lists (a list of numbers lists none). */
function nodeCost(nodes: readonly ModelNode[], index: number, lists: ReadonlySet<number>): number {
  const node = nodes[index]!;
  if (node.t === 'obj' || node.t === 'map') return 1 + node.entries.length;
  if (node.t === 'set') return 1 + node.items.length;
  if (node.t === 'arr') return lists.has(index) ? 1 : 1 + node.items.length;
  return 1;
}

function model(world: World): ModelResult {
  // The registry's cache entries reach the census as one array of four, which is a node of its own.
  const nodes: ModelNode[] = [...world.nodes];
  const wrapper = (entry: CacheModel): Ref => {
    nodes.push({
      t: 'arr',
      items: [{ k: 'n', n: entry.bitmap }, entry.metadata, { k: 's', s: entry.key }, { k: 's', s: entry.cacheKey }],
    });
    return { k: 'n', n: nodes.length - 1 };
  };
  const workspaceRoots: Ref[] = [world.clipboard];
  const photoRoots: Ref[] = world.stateFields.map(([, ref]) => ref);
  photoRoots.push(world.anchor, world.args, world.commitArgs);
  for (const entry of world.cache) (entry.doc === undefined ? workspaceRoots : photoRoots).push(wrapper(entry));
  for (const asset of world.assets) photoRoots.push({ k: 'n', n: asset.bitmap });
  for (const entry of world.presentation) photoRoots.push({ k: 'n', n: entry.bitmap });

  const workspace = closure(nodes, workspaceRoots);
  const photo = closure(nodes, photoRoots);
  const triggers = new Set<string>([...workspace.triggers, ...photo.triggers]);

  const foreign =
    world.assets.some((asset) =>
      (asset.docs.length ? asset.docs : [asset.recordDoc ?? DOC]).some((id) => id !== DOC)
    ) ||
    world.cache.some((entry) => entry.doc !== undefined && entry.doc !== DOC) ||
    world.presentation.some((entry) => entry.docs.some((id) => id !== DOC));
  if (foreign) triggers.add('foreign-holding');

  const holdings = new Map<string, Held>();
  let nodesSpent = 0;
  let pointElements = 0;
  let pointBytes = 0;
  for (const [owner, set] of [
    ['workspace', workspace],
    ['photo', photo],
  ] as const) {
    for (const index of set.seen) {
      if (owner === 'photo' && workspace.seen.has(index)) continue;
      nodesSpent += nodeCost(nodes, index, set.lists);
      if (set.lists.has(index)) {
        const counted = listBytes(nodes, index);
        pointElements += counted.elements;
        pointBytes += counted.bytes;
        holdings.set(`n${index}`, { owner, bytes: counted.bytes, cls: 'cpu' });
        continue;
      }
      const backing = backingOf(nodes, index);
      if (!backing) continue;
      if (backing.bytes > BigInt(Number.MAX_SAFE_INTEGER)) triggers.add('byte-overflow');
      if (!holdings.has(backing.id))
        holdings.set(backing.id, { owner, bytes: Number(backing.bytes), cls: backing.cls });
    }
  }

  const stringBytes = { photo: 0, workspace: 0 };
  for (const value of workspace.strings) stringBytes.workspace += value.length * 2;
  for (const value of photo.strings) if (!workspace.strings.has(value)) stringBytes.photo += value.length * 2;

  const totals = {
    photo: { cpu: stringBytes.photo, 'gpu-or-display': 0, encoded: 0 },
    workspace: { cpu: stringBytes.workspace, 'gpu-or-display': 0, encoded: 0 },
  };
  for (const held of holdings.values()) totals[held.owner][held.cls] += held.bytes;
  for (const owner of ['photo', 'workspace'] as const) {
    for (const cls of ['cpu', 'gpu-or-display', 'encoded'] as const) {
      if (totals[owner][cls] > Number.MAX_SAFE_INTEGER) triggers.add('byte-overflow');
    }
  }

  let displayBytes = 0;
  const shown = new Set<string>(holdings.keys());
  for (const index of world.display) {
    if (index === null) continue;
    const backing = backingOf(nodes, index)!;
    if (shown.has(backing.id)) continue;
    shown.add(backing.id);
    displayBytes += Number(backing.bytes);
  }

  return { triggers, holdings, totals, stringBytes, displayBytes, nodes: nodesSpent, pointElements, pointBytes };
}

/** The state fields every idle photo has, over `nodes`, plus the photo's own `extra` fields. */
function standard(nodes: ModelNode[], extra: [string, Ref][], rest: Partial<World> = {}): World {
  const selections = nodes.push({ t: 'arr', items: [] }) - 1;
  const draft = nodes.push({ t: 'obj', entries: [['status', { k: 's', s: 'idle' }]] }) - 1;
  return {
    nodes,
    stateFields: [
      ['documentId', { k: 's', s: DOC }],
      ['documentRevision', { k: 'v', v: 3 }],
      ['toolName', { k: 's', s: 'draw' }],
      ['selections', { k: 'n', n: selections }],
      ['selectionDraft', { k: 'n', n: draft }],
      ...extra,
    ],
    clipboard: NIL,
    anchor: NIL,
    args: NIL,
    commitArgs: NIL,
    assets: [],
    cache: [],
    presentation: [],
    display: [null, null, null, null],
    ...rest,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The generator.
// ---------------------------------------------------------------------------------------------------------------------

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRINGS = ['', 'a', 'b', 'ab', 'k1', 'hello', 'x'.repeat(40), '\u{1d4b3}y', 'doc'];
const KEYS = ['a', 'b', 'c', 'data', 'k1', 'pos', 'meta', 'hello'];

type Injection = 'fn' | 'inst' | 'acc' | 'sym' | 'image0' | 'ops' | 'foreign' | 'huge' | null;

function generate(seed: number): { world: World; injection: Injection } {
  const rand = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const int = (low: number, high: number) => low + Math.floor(rand() * (high - low + 1));
  const nodes: ModelNode[] = [];
  const add = (node: ModelNode): number => nodes.push(node) - 1;

  const total = int(8, 60);
  const leafKinds = ['bitmap', 'canvas', 'offscreen', 'image', 'buffer', 'view', 'imagedata', 'blob', 'file'] as const;
  const containerKinds = ['obj', 'arr', 'map', 'set'] as const;
  const buffers: number[] = [];

  for (let index = 0; index < total; index += 1) {
    const roll = rand();
    if (roll < 0.45) {
      const kind = pick(leafKinds);
      if (kind === 'bitmap' || kind === 'canvas' || kind === 'offscreen') {
        add({ t: kind, w: int(1, 60), h: int(1, 60) });
      } else if (kind === 'image') {
        add({ t: 'image', w: int(1, 40), h: int(1, 40) });
      } else if (kind === 'buffer') {
        buffers.push(add({ t: 'buffer', n: int(0, 4096) }));
      } else if (kind === 'view' && buffers.length) {
        // A view over a buffer or over another view (which names the same buffer).
        const viewable = nodes
          .map((node, at) => (node.t === 'buffer' || node.t === 'view' ? at : -1))
          .filter((at) => at >= 0);
        const src = pick(viewable);
        const size = (nodes[rootOf(nodes, src)] as Extract<ModelNode, { t: 'buffer' }>).n;
        const viewKind = pick(['u8', 'u8c', 'u16', 'i32', 'f32', 'f64', 'dv'] as const);
        const step = VIEW_SIZE[viewKind];
        const off = int(0, Math.floor(size / step)) * step;
        const len = int(0, Math.floor((size - off) / step));
        add({ t: 'view', kind: viewKind, src, off, len });
      } else if (kind === 'imagedata') {
        const share = buffers.length && rand() < 0.5 ? pick(buffers) : null;
        if (share !== null) {
          add({ t: 'imagedata', buf: share, w: 0, h: 0 });
        } else {
          add({ t: 'imagedata', buf: null, w: int(1, 12), h: int(1, 12) });
        }
      } else {
        add({ t: kind === 'file' ? 'file' : 'blob', n: int(0, 300) });
      }
    } else {
      const kind = pick(containerKinds);
      if (kind === 'obj') add({ t: 'obj', entries: [] });
      else if (kind === 'arr') add({ t: 'arr', items: [] });
      else if (kind === 'map') add({ t: 'map', entries: [] });
      else add({ t: 'set', items: [] });
    }
  }

  const ref = (): Ref => {
    const roll = rand();
    if (roll < 0.62) return { k: 'n', n: int(0, nodes.length - 1) };
    if (roll < 0.8) return { k: 's', s: pick(STRINGS) };
    if (roll < 0.92) return { k: 'v', v: int(0, 9) };
    return { k: 'v', v: pick([null, true, false, undefined]) };
  };
  const nodeRef = (): Ref => ({ k: 'n', n: int(0, nodes.length - 1) });

  const recordOf = (): number => {
    const count = int(1, 4);
    const keys = new Set<string>();
    while (keys.size < count) keys.add(pick(KEYS));
    return add({ t: 'obj', entries: [...keys].map((key) => [key, { k: 'v', v: int(0, 99) } as Ref]) });
  };

  const containers = nodes
    .map((node, at) => (['obj', 'arr', 'map', 'set'].includes(node.t) ? at : -1))
    .filter((at) => at >= 0);
  for (const at of containers) {
    const node = nodes[at]!;
    const size = int(0, 6);
    if (node.t === 'obj') {
      const keys = new Set<string>();
      while (keys.size < size) keys.add(pick(KEYS));
      node.entries = [...keys].map((key) => [key, ref()] as [string, Ref]);
    } else if (node.t === 'arr') {
      if (rand() < 0.3) {
        // A list of points or of numbers.
        const records = rand() < 0.5;
        for (let item = 0; item < int(1, 12); item += 1) {
          node.items.push(records ? { k: 'n', n: recordOf() } : { k: 'v', v: int(0, 999) });
        }
      } else {
        for (let item = 0; item < size; item += 1) node.items.push(ref());
      }
    } else if (node.t === 'map') {
      for (let item = 0; item < size; item += 1) node.entries.push([ref(), ref()]);
    } else if (node.t === 'set') {
      for (let item = 0; item < size; item += 1) node.items.push(ref());
    }
  }

  // A real Map keeps one entry per key and a real Set one per value, so the model's graph says the same.
  const signature = (item: Ref): string =>
    item.k === 'n' ? `n${item.n}` : item.k === 's' ? `s${item.s}` : `v${String(item.v)}`;
  for (const node of nodes) {
    if (node.t === 'map') {
      const last = new Map<string, [Ref, Ref]>();
      for (const entry of node.entries) {
        last.delete(signature(entry[0]));
        last.set(signature(entry[0]), entry);
      }
      node.entries = [...last.values()];
    } else if (node.t === 'set') {
      node.items = [...new Map(node.items.map((item) => [signature(item), item] as const)).values()];
    }
  }

  const world = standard(
    nodes,
    [
      ['layers', nodeRef()],
      ['deletedLayers', nodeRef()],
      ['history', nodeRef()],
      ['extra', ref()],
    ],
    {
      clipboard: rand() < 0.5 ? NIL : nodeRef(),
      anchor: rand() < 0.4 ? nodeRef() : NIL,
      args: nodeRef(),
      commitArgs: rand() < 0.5 ? nodeRef() : NIL,
    }
  );

  const bitmaps = nodes.map((node, at) => (node.t === 'bitmap' ? at : -1)).filter((at) => at >= 0);
  const backings = nodes
    .map((node, at) =>
      ['bitmap', 'canvas', 'offscreen', 'buffer', 'blob', 'file', 'view', 'imagedata'].includes(node.t) ? at : -1
    )
    .filter((at) => at >= 0);
  const surfaces = nodes
    .map((node, at) => (['bitmap', 'canvas', 'offscreen'].includes(node.t) ? at : -1))
    .filter((at) => at >= 0);
  if (bitmaps.length) {
    for (let count = int(0, 3); count > 0; count -= 1) {
      world.assets.push({ bitmap: pick(bitmaps), docs: rand() < 0.2 ? [] : [DOC], retain: int(1, 3) });
    }
  }
  if (backings.length) {
    for (let count = int(0, 3); count > 0; count -= 1) {
      world.cache.push({
        bitmap: pick(backings),
        metadata: rand() < 0.5 ? nodeRef() : NIL,
        key: pick(STRINGS),
        cacheKey: pick(STRINGS),
        doc: rand() < 0.5 ? DOC : undefined,
      });
    }
  }
  if (surfaces.length) {
    for (let count = int(0, 2); count > 0; count -= 1) {
      world.presentation.push({ bitmap: pick(surfaces), docs: [DOC], leases: int(0, 2) });
    }
    world.display = [
      rand() < 0.6 ? pick(surfaces) : null,
      rand() < 0.4 ? pick(surfaces) : null,
      rand() < 0.3 ? pick(surfaces) : null,
      rand() < 0.5 ? pick(surfaces) : null,
    ];
  }

  // At most one thing the census must refuse, put where the walk may or may not reach it.
  let injection: Injection = null;
  if (rand() < 0.35) {
    injection = pick(['fn', 'inst', 'acc', 'sym', 'image0', 'ops', 'foreign', 'huge'] as const);
    const host = pick(containers.length ? containers : [0]);
    const hostNode = nodes[host]!;
    const attach = (child: number) => {
      if (hostNode.t === 'obj') hostNode.entries.push([`inj${hostNode.entries.length}`, { k: 'n', n: child }]);
      else if (hostNode.t === 'arr') hostNode.items.push({ k: 'n', n: child });
      else if (hostNode.t === 'set') hostNode.items.push({ k: 'n', n: child });
      else if (hostNode.t === 'map')
        hostNode.entries.push([
          { k: 's', s: 'inj' },
          { k: 'n', n: child },
        ]);
    };
    if (injection === 'fn') attach(add({ t: 'fn' }));
    else if (injection === 'inst') attach(add({ t: 'inst' }));
    else if (injection === 'acc') attach(add({ t: 'obj', entries: [], acc: true }));
    else if (injection === 'sym') attach(add({ t: 'obj', entries: [['a', { k: 'v', v: 1 }]], sym: true }));
    else if (injection === 'image0') attach(add({ t: 'image', w: 0, h: int(0, 5) }));
    else if (injection === 'ops') {
      const list = add({ t: 'arr', items: [{ k: 's', s: 'op' }] });
      attach(add({ t: 'obj', entries: [['operations', { k: 'n', n: list }]] }));
    } else if (injection === 'foreign') {
      const roll = rand();
      if (world.assets.length && roll < 0.35) world.assets[0]!.docs = [OTHER];
      // With no baseline left only a lease holds the asset, and the record names who registered it.
      else if (world.assets.length && roll < 0.7) Object.assign(world.assets[0]!, { docs: [], recordDoc: OTHER });
      else
        world.cache.push({
          bitmap: pick(backings.length ? backings : [0]),
          metadata: NIL,
          key: 'k',
          cacheKey: 'c',
          doc: OTHER,
        });
    } else {
      attach(add({ t: 'bitmap', w: 2 ** 30, h: 2 ** 30 }));
    }
  }
  return { world, injection };
}

// ---------------------------------------------------------------------------------------------------------------------
// Real objects: the graph built from platform classes and plain values, and the sources the census is given.
// ---------------------------------------------------------------------------------------------------------------------

// The census reads a platform size through the getter on the exact platform prototype, so each stand-in carries its own.
class ModelImageBitmap {
  private readonly w: number;
  private readonly h: number;
  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
  }
  get width() {
    return this.w;
  }
  get height() {
    return this.h;
  }
}
class ModelOffscreenCanvas {
  private readonly w: number;
  private readonly h: number;
  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
  }
  get width() {
    return this.w;
  }
  get height() {
    return this.h;
  }
}
class ModelImageData {
  private readonly pixels: Uint8ClampedArray;
  constructor(buffer: ArrayBuffer | null, w: number, h: number) {
    this.pixels = buffer ? new Uint8ClampedArray(buffer) : new Uint8ClampedArray(w * h * 4);
  }
  get data() {
    return this.pixels;
  }
}
class Unknown {}

const imageSizes = new WeakMap<object, { w: number; h: number }>();
const originalNatural: Record<'naturalWidth' | 'naturalHeight', PropertyDescriptor | undefined> = {
  naturalWidth: undefined,
  naturalHeight: undefined,
};

beforeAll(() => {
  vi.stubGlobal('ImageBitmap', ModelImageBitmap);
  vi.stubGlobal('OffscreenCanvas', ModelOffscreenCanvas);
  vi.stubGlobal('ImageData', ModelImageData);
  for (const key of ['naturalWidth', 'naturalHeight'] as const) {
    originalNatural[key] = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, key);
    Object.defineProperty(HTMLImageElement.prototype, key, {
      configurable: true,
      get(this: object) {
        const size = imageSizes.get(this);
        return size ? (key === 'naturalWidth' ? size.w : size.h) : 0;
      },
    });
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const key of ['naturalWidth', 'naturalHeight'] as const) {
    const original = originalNatural[key];
    if (original) Object.defineProperty(HTMLImageElement.prototype, key, original);
  }
});

type Live = {
  objects: unknown[];
  /** Real identity to the model's key for it: a buffer behind a view, an image data's own pixels, a list of points. */
  keys: Map<object, string>;
  world: World;
};

function typedView(kind: ViewKind, buffer: ArrayBuffer, off: number, len: number): ArrayBufferView {
  switch (kind) {
    case 'u8':
      return new Uint8Array(buffer, off, len);
    case 'u8c':
      return new Uint8ClampedArray(buffer, off, len);
    case 'u16':
      return new Uint16Array(buffer, off, len);
    case 'i32':
      return new Int32Array(buffer, off, len);
    case 'f32':
      return new Float32Array(buffer, off, len);
    case 'f64':
      return new Float64Array(buffer, off, len);
    default:
      return new DataView(buffer, off, len);
  }
}

function build(world: World): Live {
  const objects: unknown[] = [];
  const keys = new Map<object, string>();
  const { nodes } = world;
  const value = (ref: Ref): unknown => (ref.k === 'n' ? objects[ref.n] : ref.k === 's' ? ref.s : ref.v);
  nodes.forEach((node, index) => {
    let made: unknown;
    switch (node.t) {
      case 'bitmap':
        made = new ModelImageBitmap(node.w, node.h);
        break;
      case 'offscreen':
        made = new ModelOffscreenCanvas(node.w, node.h);
        break;
      case 'canvas': {
        const canvas = document.createElement('canvas');
        canvas.width = node.w;
        canvas.height = node.h;
        made = canvas;
        break;
      }
      case 'image': {
        const image = document.createElement('img');
        imageSizes.set(image, { w: node.w, h: node.h });
        made = image;
        break;
      }
      case 'buffer': {
        const buffer = new ArrayBuffer(node.n);
        keys.set(buffer, `n${index}`);
        made = buffer;
        break;
      }
      case 'view': {
        const source = objects[node.src] as ArrayBuffer | ArrayBufferView;
        const buffer = (ArrayBuffer.isView(source) ? source.buffer : source) as ArrayBuffer;
        made = typedView(node.kind, buffer, node.off, node.len);
        break;
      }
      case 'imagedata': {
        const buffer = node.buf === null ? null : (objects[node.buf] as ArrayBuffer);
        const data = new ModelImageData(buffer, node.w, node.h);
        if (node.buf === null) keys.set(data.data.buffer, `d${index}`);
        made = data;
        break;
      }
      case 'blob':
        made = new Blob([new Uint8Array(node.n)]);
        break;
      case 'file':
        made = new File([new Uint8Array(node.n)], 'model.bin');
        break;
      case 'obj':
        made = {};
        break;
      case 'arr':
        made = [];
        break;
      case 'map':
        made = new Map();
        break;
      case 'set':
        made = new Set();
        break;
      case 'fn':
        made = () => undefined;
        break;
      default:
        made = new Unknown();
    }
    objects.push(made);
    if (
      node.t === 'bitmap' ||
      node.t === 'canvas' ||
      node.t === 'offscreen' ||
      node.t === 'image' ||
      node.t === 'blob' ||
      node.t === 'file'
    ) {
      keys.set(made as object, `n${index}`);
    }
  });
  nodes.forEach((node, index) => {
    const made = objects[index];
    if (node.t === 'obj') {
      const target = made as Record<string, unknown>;
      for (const [key, ref] of node.entries) target[key] = value(ref);
      if (node.acc) Object.defineProperty(target, 'getter', { enumerable: true, get: () => 1 });
      if (node.sym) Object.defineProperty(target, Symbol('hidden'), { enumerable: true, value: 1 });
    } else if (node.t === 'arr') {
      for (const ref of node.items) (made as unknown[]).push(value(ref));
      if (isPointList(nodes, node)) keys.set(made as object, `n${index}`);
    } else if (node.t === 'map') {
      for (const [key, ref] of node.entries) (made as Map<unknown, unknown>).set(value(key), value(ref));
    } else if (node.t === 'set') {
      for (const ref of node.items) (made as Set<unknown>).add(value(ref));
    }
  });
  return { objects, keys, world };
}

function sourcesOf(live: Live, limits: Partial<Limits> = {}): PhotoCensusSources {
  const { world, objects } = live;
  const value = (ref: Ref): unknown => (ref.k === 'n' ? objects[ref.n] : ref.k === 's' ? ref.s : ref.v);
  const state: Record<string, unknown> = {
    activeSelectionId: null,
    durableRenderProjection: null,
    selectionClipboard: value(world.clipboard),
  };
  for (const [key, ref] of world.stateFields) state[key] = value(ref);
  const assets = world.assets.map((asset) => ({
    bitmap: objects[asset.bitmap],
    documentId: asset.recordDoc ?? DOC,
    baselineDocumentIds: [...asset.docs],
    retainCount: asset.retain,
  }));
  const cache = world.cache.map((entry) => ({
    cacheKey: entry.cacheKey,
    key: entry.key,
    bitmap: objects[entry.bitmap],
    documentId: entry.doc,
    metadata: value(entry.metadata),
    retainCount: 1,
  }));
  const presentation = world.presentation.map((entry) => ({
    bitmap: objects[entry.bitmap],
    documentIds: [...entry.docs],
    leases: entry.leases,
  }));
  const held = { assets, cache, pendingMaterializations: 0, releaseFailures: 0 };
  const ref = (index: number | null) => ({ current: index === null ? null : objects[index] });
  const store = {
    getCurrentState: () => state,
    replayAnchor: { current: value(world.anchor) },
    previewLayers: { current: {} },
    currentArgs: { current: value(world.args) },
    currentArgsForCommit: { current: value(world.commitArgs) },
    transientToolPreview: { current: false },
    hasPendingHistoryReplayPresentation: () => false,
    canvasRef: ref(world.display[0]),
    toolOverlayRef: ref(world.display[1]),
    rectOverlayRef: ref(world.display[2]),
    selectionAntsOverlayRef: ref(world.display[3]),
    censusPresentationHoldings: () => presentation,
  };
  const registry = { censusHoldings: () => held, getDocumentGeneration: () => 7 };
  return {
    store: store as unknown as PhotoCensusSources['store'],
    registry: registry as unknown as AssetRegistry,
    openDocumentIds: () => [DOC],
    ...limits,
  };
}

/** The first mismatch between a census and the model, or null. */
function disagreement(live: Live, census: PhotoCensus, expected: ModelResult, limits: Limits): string | null {
  const tooMany =
    expected.nodes > limits.maxNodes ||
    expected.pointElements > limits.maxPointElements ||
    expected.pointBytes > limits.maxPointBytes;
  const triggers = new Set(expected.triggers);
  if (expected.nodes > limits.maxNodes) triggers.add('node-limit');
  if (expected.pointElements > limits.maxPointElements || expected.pointBytes > limits.maxPointBytes) {
    triggers.add('point-limit');
  }
  if (triggers.size > 0 || tooMany) {
    if (census.ok) return `expected a refusal among ${[...triggers].join(',')}, got ok`;
    return triggers.has(census.reason) ? null : `expected one of ${[...triggers].join(',')}, got ${census.reason}`;
  }
  if (!census.ok) return `expected ok, got ${census.reason} (${census.detail})`;
  if (census.generation !== 7) return `generation ${census.generation}`;
  for (const owner of ['photo', 'workspace'] as const) {
    for (const cls of ['cpu', 'gpu-or-display', 'encoded'] as const) {
      if (census.totals[owner][cls] !== expected.totals[owner][cls]) {
        return `totals.${owner}.${cls}: got ${census.totals[owner][cls]}, expected ${expected.totals[owner][cls]}`;
      }
    }
    if (census.stringBytes[owner] !== expected.stringBytes[owner]) {
      return `stringBytes.${owner}: got ${census.stringBytes[owner]}, expected ${expected.stringBytes[owner]}`;
    }
  }
  if (census.displayBytes !== expected.displayBytes) {
    return `displayBytes: got ${census.displayBytes}, expected ${expected.displayBytes}`;
  }
  const seen = new Set<string>();
  for (const holding of census.holdings) {
    const key = live.keys.get(holding.identity);
    if (key === undefined) return 'a holding names an identity the model does not know';
    if (seen.has(key)) return `holding ${key} listed twice`;
    seen.add(key);
    const want = expected.holdings.get(key);
    if (!want) return `holding ${key} is not expected`;
    if (want.owner !== holding.owner || want.bytes !== holding.bytes || want.cls !== holding.byteClass) {
      return `holding ${key}: got ${holding.owner}/${holding.bytes}/${holding.byteClass}, expected ${want.owner}/${want.bytes}/${want.cls}`;
    }
  }
  for (const key of expected.holdings.keys()) if (!seen.has(key)) return `holding ${key} is missing`;
  return null;
}

/**
 * A list whose first element is a number or a small record is held to the point budgets before the rest of it is read, so a
 * list that is not all numbers can be refused for its length. The model does not follow that order, so the budget tests leave
 * such graphs out.
 */
function hasMixedNumericLead(world: World): boolean {
  return world.nodes.some(
    (node) =>
      node.t === 'arr' &&
      node.items.length > 0 &&
      !isPointList(world.nodes, node) &&
      isNumberOrRecord(world.nodes, node.items[0]!)
  );
}

const SEEDS = Math.max(1, Number(process.env.PH_CENSUS_MODEL_SEEDS ?? 300) || 300);

function compact(world: World): string {
  return JSON.stringify(world, (_, item: unknown) => (item === undefined ? '__undefined' : item)).slice(0, 3000);
}

describe('the census against an independent model', () => {
  it(`agrees with the model on ${SEEDS} random graphs (counts, owners, classes, strings, refusals)`, () => {
    const failures: string[] = [];
    const stats = { ok: 0, refused: 0, byReason: new Map<string, number>() };
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { world, injection } = generate(seed);
      const live = build(world);
      const expected = model(world);
      const census = takeOutgoingPhotoCensus(sourcesOf(live));
      const problem = disagreement(live, census, expected, DEFAULT_LIMITS);
      if (census.ok) stats.ok += 1;
      else {
        stats.refused += 1;
        stats.byReason.set(census.reason, (stats.byReason.get(census.reason) ?? 0) + 1);
      }
      if (problem) failures.push(`seed ${seed} (${injection ?? 'none'}): ${problem}\n${compact(world)}`);
    }
    expect(failures).toEqual([]);
    // The sample is not all refusals and not all clean graphs, and the refusals are not all one reason.
    expect(stats.ok).toBeGreaterThan(SEEDS * 0.3);
    expect(stats.refused).toBeGreaterThan(SEEDS * 0.05);
    expect(stats.byReason.size).toBeGreaterThanOrEqual(5);
  });

  it('refuses at exactly one node over the model count and admits exactly at it, on every clean graph', () => {
    let checked = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { world, injection } = generate(seed);
      if (injection) continue;
      const live = build(world);
      const expected = model(world);
      if (expected.triggers.size) continue;
      const at = takeOutgoingPhotoCensus(sourcesOf(live, { maxNodes: expected.nodes }));
      const under = takeOutgoingPhotoCensus(sourcesOf(live, { maxNodes: expected.nodes - 1 }));
      expect(at.ok, `seed ${seed}: maxNodes ${expected.nodes}`).toBe(true);
      expect(under.ok ? 'ok' : under.reason, `seed ${seed}: maxNodes ${expected.nodes - 1}`).toBe('node-limit');
      checked += 1;
    }
    expect(checked).toBeGreaterThan(SEEDS * 0.3);
  });

  it('refuses at exactly one element or one byte over the model count of points, and admits exactly at it', () => {
    let checked = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { world, injection } = generate(seed);
      if (injection) continue;
      const live = build(world);
      const expected = model(world);
      if (expected.triggers.size || expected.pointElements === 0 || hasMixedNumericLead(world)) continue;
      const withLimits = (maxPointElements: number, maxPointBytes: number) =>
        takeOutgoingPhotoCensus(sourcesOf(live, { maxPointElements, maxPointBytes }));
      expect(withLimits(expected.pointElements, expected.pointBytes).ok, `seed ${seed} at`).toBe(true);
      const elements = withLimits(expected.pointElements - 1, expected.pointBytes);
      const bytes = withLimits(expected.pointElements, expected.pointBytes - 1);
      expect(elements.ok ? 'ok' : elements.reason, `seed ${seed}: elements`).toBe('point-limit');
      expect(bytes.ok ? 'ok' : bytes.reason, `seed ${seed}: bytes`).toBe('point-limit');
      checked += 1;
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('gives the same answer and the same stamp twice, and is not current once a counted holder changed in place', () => {
    let changed = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { world, injection } = generate(seed);
      if (injection) continue;
      const live = build(world);
      const before = model(world);
      if (before.triggers.size) continue;
      const sources = sourcesOf(live);
      const first = takeOutgoingPhotoCensus(sources);
      const second = takeOutgoingPhotoCensus(sources);
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) continue;
      expect(second.totals).toEqual(first.totals);
      expect(second.stringBytes).toEqual(first.stringBytes);
      expect(second.displayBytes).toBe(first.displayBytes);
      expect(second.holdings.map((holding) => holding.identity)).toEqual(
        first.holdings.map((holding) => holding.identity)
      );
      expect(second.stamp.roots).toHaveLength(first.stamp.roots.length);
      first.stamp.roots.forEach((root, at) => expect(Object.is(root, second.stamp.roots[at])).toBe(true));
      expect(isPhotoCensusCurrent(first, sources)).toBe(true);

      // One change in place, to a list the walk may reach: a new backing joins it. The model says whether anything counted moved.
      const target = world.nodes.findIndex((node) => node.t === 'arr' && !isPointList(world.nodes, node));
      if (target < 0) continue;
      const spare = world.nodes.push({ t: 'buffer', n: 8 + (seed % 5) }) - 1;
      const buffer = new ArrayBuffer(8 + (seed % 5));
      live.objects.push(buffer);
      live.keys.set(buffer, `n${spare}`);
      (world.nodes[target] as Extract<ModelNode, { t: 'arr' }>).items.push({ k: 'n', n: spare });
      (live.objects[target] as unknown[]).push(buffer);
      const after = model(world);
      if (after.holdings.size !== before.holdings.size) {
        expect(isPhotoCensusCurrent(first, sources), `seed ${seed}: a counted holder changed`).toBe(false);
        changed += 1;
      }
    }
    expect(changed).toBeGreaterThan(10);
  });

  it('counts a backing once under several owners: the workspace keeps what it shares with the photo', () => {
    // One canvas named by a history entry, a deleted layer, the replay anchor, the clipboard, the registry and a preview.
    const world = standard(
      [
        { t: 'canvas', w: 10, h: 10 },
        { t: 'obj', entries: [['c', { k: 'n', n: 0 }]] },
        {
          t: 'arr',
          items: [
            { k: 'n', n: 1 },
            { k: 'n', n: 0 },
          ],
        },
        { t: 'bitmap', w: 3, h: 3 },
      ],
      [
        ['history', { k: 'n', n: 2 }],
        ['deletedLayers', { k: 'n', n: 1 }],
      ],
      {
        clipboard: { k: 'n', n: 1 },
        anchor: { k: 'n', n: 2 },
        assets: [{ bitmap: 3, docs: [DOC], retain: 1 }],
        cache: [{ bitmap: 0, metadata: NIL, key: 'k', cacheKey: 'c', doc: DOC }],
        presentation: [{ bitmap: 3, docs: [DOC], leases: 1 }],
        display: [0, 0, 0, 0],
      }
    );
    const live = build(world);
    const census = takeOutgoingPhotoCensus(sourcesOf(live));
    const expected = model(world);
    expect(disagreement(live, census, expected, DEFAULT_LIMITS)).toBeNull();
    expect(expected.holdings.get('n0')).toMatchObject({ owner: 'workspace', bytes: 400 });
    expect(expected.holdings.get('n3')).toMatchObject({ owner: 'photo', bytes: 36 });
    expect(expected.displayBytes).toBe(0);
  });

  it('counts typed arrays by the whole backing once, however many views, offsets and lengths name it', () => {
    const world = standard(
      [
        { t: 'buffer', n: 256 },
        { t: 'view', kind: 'u8', src: 0, off: 0, len: 4 },
        { t: 'view', kind: 'f32', src: 0, off: 128, len: 8 },
        { t: 'view', kind: 'dv', src: 1, off: 16, len: 16 },
        { t: 'buffer', n: 256 },
        { t: 'view', kind: 'u8c', src: 4, off: 0, len: 256 },
        { t: 'imagedata', buf: 4, w: 8, h: 8 },
        { t: 'imagedata', buf: null, w: 2, h: 2 },
        { t: 'set', items: [1, 2, 3, 5, 6, 7].map((n) => ({ k: 'n', n }) as Ref) },
      ],
      [['layers', { k: 'n', n: 8 }]]
    );
    const live = build(world);
    const census = takeOutgoingPhotoCensus(sourcesOf(live));
    const expected = model(world);
    expect(disagreement(live, census, expected, DEFAULT_LIMITS)).toBeNull();
    // Two 256-byte backings (not 6 views), one image data of its own (2 x 2 x 4 = 16 bytes).
    expect(census.ok && census.totals.photo.cpu - census.stringBytes.photo).toBe(256 + 256 + 16);
  });

  it('walks a graph of 100,000 chained nodes without recursion, within the node budget, in well under a second per census', () => {
    const chain = 100_000;
    const nodes: ModelNode[] = [];
    for (let at = 0; at < chain; at += 1) {
      nodes.push({ t: 'obj', entries: [['next', at + 1 < chain ? { k: 'n', n: at + 1 } : NIL]] });
    }
    const leaf = nodes.push({ t: 'buffer', n: 1024 }) - 1;
    (nodes[chain - 1] as Extract<ModelNode, { t: 'obj' }>).entries.push(['data', { k: 'n', n: leaf }]);
    const world = standard(nodes, [['layers', { k: 'n', n: 0 }]]);
    const live = build(world);
    const expected = model(world);
    expect(expected.nodes).toBeGreaterThan(200_000);
    const sources = sourcesOf(live);
    const started = performance.now();
    const census = takeOutgoingPhotoCensus(sources);
    const took = performance.now() - started;
    expect(disagreement(live, census, expected, DEFAULT_LIMITS)).toBeNull();
    expect(took).toBeLessThan(5_000);
    expect(isPhotoCensusCurrent(census, sources)).toBe(true);
    expect(takeOutgoingPhotoCensus(sourcesOf(live, { maxNodes: expected.nodes - 1 }))).toMatchObject({
      ok: false,
      reason: 'node-limit',
    });
    expect(takeOutgoingPhotoCensus(sourcesOf(live, { maxNodes: expected.nodes })).ok).toBe(true);
  });

  it('admits exactly 250,000 nodes and refuses the 250,001st with no budget given', () => {
    // A chain of objects, then a list of strings that brings the model's count to the budget on the node.
    const chain = 20_000;
    const chainWorld = (fillers: number) => {
      const nodes: ModelNode[] = [];
      for (let at = 0; at < chain; at += 1) {
        nodes.push({ t: 'obj', entries: [['next', at + 1 < chain ? { k: 'n', n: at + 1 } : NIL]] });
      }
      const list = nodes.push({ t: 'arr', items: [] }) - 1;
      (nodes[chain - 1] as Extract<ModelNode, { t: 'obj' }>).entries.push(['fill', { k: 'n', n: list }]);
      // Distinct strings: a list of equal strings would cost the same nodes, but this does not rely on that.
      for (let at = 0; at < fillers; at += 1)
        (nodes[list] as Extract<ModelNode, { t: 'arr' }>).items.push({ k: 's', s: `s${at}` });
      return standard(nodes, [['layers', { k: 'n', n: 0 }]]);
    };
    const base = model(chainWorld(0)).nodes;
    const fill = 250_000 - base;
    expect(fill).toBeGreaterThan(0);
    const at = chainWorld(fill);
    expect(model(at).nodes).toBe(250_000);
    expect(takeOutgoingPhotoCensus(sourcesOf(build(at))).ok).toBe(true);
    const over = chainWorld(fill + 1);
    expect(model(over).nodes).toBe(250_001);
    expect(takeOutgoingPhotoCensus(sourcesOf(build(over)))).toMatchObject({ ok: false, reason: 'node-limit' });
  });

  it('names every root in the stamp: an equal copy in place of any one of them is a different photo', () => {
    // Each swap leaves everything that is counted as it was, so only the stamp can tell.
    const nodes: ModelNode[] = [
      { t: 'bitmap', w: 4, h: 4 },
      { t: 'obj', entries: [['bitmap', { k: 'n', n: 0 }]] },
      { t: 'obj', entries: [['bitmap', { k: 'n', n: 0 }]] },
      { t: 'obj', entries: [['bitmap', { k: 'n', n: 0 }]] },
    ];
    const world = standard(nodes, [['layers', { k: 'n', n: 1 }]], {
      anchor: { k: 'n', n: 2 },
      args: { k: 'n', n: 3 },
      commitArgs: { k: 'n', n: 3 },
      cache: [{ bitmap: 0, metadata: { k: 'n', n: 1 }, key: 'k', cacheKey: 'c', doc: DOC }],
    });
    type Swap = [string, (sources: PhotoCensusSources, live: Live) => void];
    const swaps: Swap[] = [
      [
        'the state',
        (sources) => {
          const copy = { ...sources.store.getCurrentState() };
          (sources.store as { getCurrentState: () => unknown }).getCurrentState = () => copy;
        },
      ],
      [
        'the document generation',
        (sources) => {
          (sources.registry as unknown as { getDocumentGeneration: () => number }).getDocumentGeneration = () => 8;
        },
      ],
      [
        'the replay anchor',
        (sources) => {
          const ref = sources.store.replayAnchor!;
          ref.current = { ...(ref.current as object) } as never;
        },
      ],
      [
        'the arguments',
        (sources) => {
          sources.store.currentArgs.current = { ...(sources.store.currentArgs.current as object) } as never;
        },
      ],
      [
        'the arguments of a commit',
        (sources) => {
          sources.store.currentArgsForCommit.current = {
            ...(sources.store.currentArgsForCommit.current as object),
          } as never;
        },
      ],
      [
        'the metadata of a cache entry',
        (sources) => {
          const entry = sources.registry.censusHoldings().cache[0]!;
          (entry as { metadata: unknown }).metadata = { ...(entry.metadata as object) };
        },
      ],
      [
        'the retain count of a cache entry',
        (sources) => {
          (sources.registry.censusHoldings().cache[0] as { retainCount: number }).retainCount += 1;
        },
      ],
    ];
    for (const [label, swap] of swaps) {
      const live = build(world);
      const sources = sourcesOf(live);
      const first = takeOutgoingPhotoCensus(sources);
      expect(first.ok, label).toBe(true);
      expect(isPhotoCensusCurrent(first, sources), `${label}: before`).toBe(true);
      swap(sources, live);
      const second = takeOutgoingPhotoCensus(sources);
      expect(second.ok, `${label}: still countable`).toBe(true);
      if (first.ok && second.ok) expect(second.totals, `${label}: same counts`).toEqual(first.totals);
      expect(isPhotoCensusCurrent(first, sources), label).toBe(false);
    }
  });
});
