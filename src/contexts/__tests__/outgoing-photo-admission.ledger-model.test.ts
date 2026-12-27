/**
 * The workspace memory ledger under the second-photo admission, against an independent model, driven through the real
 * `reserveSecondPhotoOpen`, the real holder leases, the real workspace holder and a real `WorkspaceMemoryLedger`. Only the
 * decode plan, the census and the registry are stood in for, by a world the scenario controls.
 *
 * WHAT THE MODEL KNOWS, from the stated behaviour. One workspace holder owns the display entry and the workspace holdings.
 * The display entry is one entry for the four canvases, replaced and never added to, and a high watermark: never below the
 * canvases as they are, nor below the largest size seen with any photo that is still open and was admitted or published. A
 * grant made with the outgoing photo has a guarded scratch: draining charges the canvases first, lending the scratch room
 * when nothing else gives it, and keeps the scratch if the canvases do not fit. `commit` marks the second photo published,
 * `rollback` refuses after it and before the drain, a refused admission leaves the ledger as it was, and a fault inside an
 * admission leaves it as it was too. At the end of every scenario, whatever happened on the way, nothing is charged,
 * reserved or held.
 *
 * A scenario is a seeded list of operations: reserve with the outgoing photo (the header read is a real await, so two
 * admissions interleave and the world can change between the count and the charge), publish the second photo, commit,
 * drain through `drain` or through `scratch.drained`, roll back, fail or cancel the decode, switch photos, lay the canvases
 * out, close a photo, recharge, release the workspace, flag the canvases as staged or unfreed, and a ballast that puts the
 * budget exactly on, or one byte under, the next charge. The whole ledger (every entry with its bytes and holders, and the
 * counters) is compared with the model after every step.
 *
 * Scenario count: 1200 seeded scenarios by default. Set `WORKSPACE_LEDGER_MODEL_SCENARIOS` to a larger number for a heavier
 * sweep; the seeds are fixed, so a failure names its seed and the shortest list of operations that still fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Item = { name: string; bytes: number };
type Release = { fn: () => void; model: () => void };
type Doc = {
  id: string;
  gen: number;
  rev: number;
  open: boolean;
  items: Item[];
  photoStr: number;
  need: number;
  releases: Release[];
};
type World = {
  screen: string;
  canvas: number;
  pending: boolean;
  unfreed: boolean;
  docs: Map<string, Doc>;
  canvasRef: { current: null };
  attachFault: null | { at: number; when: 'before' | 'after' };
  attaches: number;
  nextModel: (() => void) | null;
};

const WS_ITEMS: Item[] = [
  { name: 'ws:clip', bytes: 18 },
  { name: 'ws:cache', bytes: 11 },
];
const WS_STR = 8;
const RASTER = 24;

const judged = vi.hoisted(() => ({ result: null as unknown }));
const world = vi.hoisted(
  () =>
    ({
      screen: 'A',
      canvas: 0,
      pending: false,
      unfreed: false,
      docs: new Map(),
      canvasRef: { current: null },
      attachFault: null,
      attaches: 0,
      nextModel: null,
    }) as World
);

vi.mock('../../engine/memory/decode-profile-qualification.ts', () => ({ qualifyDecodePlan: () => judged.result }));
vi.mock('../../util/document-surfaces.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/document-surfaces.ts')>()),
  isDocumentSurfacePending: () => world.pending,
  hasUnfreedDocumentSurfaces: () => world.unfreed,
}));

function shot() {
  const doc = world.docs.get(world.screen)!;
  const photo = doc.items.map((item) => ({ identity: item, bytes: item.bytes, byteClass: 'cpu', owner: 'photo' }));
  const workspace = WS_ITEMS.map((item) => ({
    identity: item,
    bytes: item.bytes,
    byteClass: 'cpu',
    owner: 'workspace',
  }));
  return {
    ok: true,
    documentId: doc.id,
    generation: doc.gen,
    holdings: Object.freeze([...photo, ...workspace].map((entry) => Object.freeze(entry))),
    totals: {},
    stringBytes: { photo: doc.photoStr, workspace: WS_STR },
    displayBytes: world.canvas,
    stamp: Object.freeze({ roots: Object.freeze([doc.rev, doc.items.length]) }),
  };
}
vi.mock('../outgoing-photo-census.ts', () => ({
  displayRefs: () => [world.canvasRef],
  liveDisplayCanvasBytes: () => world.canvas,
  takeOutgoingPhotoCensus: () => shot(),
  isPhotoCensusCurrent: (before: ReturnType<typeof shot>) => {
    const now = shot();
    return (
      now.documentId === before.documentId &&
      now.displayBytes === before.displayBytes &&
      JSON.stringify(now.stringBytes) === JSON.stringify(before.stringBytes) &&
      JSON.stringify(now.stamp) === JSON.stringify(before.stamp)
    );
  },
}));

import {
  WorkspaceMemoryLedger,
  type AllocationIdentity,
  type HolderCapability,
  type Reservation,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import type { QualificationRuntime } from '../../engine/memory/decode-profile-qualification.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  installSecondPhotoDecodeEvidence,
  reserveSecondPhotoOpen,
  type SecondPhotoDecodeEvidence,
  type SecondPhotoGrant,
} from '../second-photo-open-admission.ts';
import { rechargeWorkspaceDisplay, releaseWorkspaceCharge } from '../workspace-memory-charge.ts';

/* ------------------------------------------------------------------ the ledger, recording every entry in order */
type Entry = { bytes: number; holders: number };
type Row = [string, number, number];
const nameOf = (identity: AllocationIdentity): string => {
  if (typeof identity === 'string') return identity.replace(/^outgoing-display:[0-9a-f-]{36}:/, 'DISPLAY:');
  return (identity as { name?: string }).name ?? '?';
};

class RecordingLedger extends WorkspaceMemoryLedger {
  readonly record = new Map<AllocationIdentity, Entry>();
  failAdoptAt = -1;
  failReserveAt = -1;
  adoptCalls = 0;
  reserveCalls = 0;
  fired = false;
  readonly everything: HolderCapability[] = [];
  readonly reservations: Reservation[] = [];

  /** After a failed scenario: hands back every holder and reservation, so that the next one starts clean. */
  settleAll() {
    for (const capability of this.everything) capability.release();
    for (const reservation of this.reservations) {
      if (reservation.state === 'pending' || reservation.state === 'cancelled') reservation.fail();
    }
  }

  private track(identity: AllocationIdentity, bytes: number, capability: HolderCapability): HolderCapability {
    const known = this.record.get(identity);
    if (known) known.holders += 1;
    else this.record.set(identity, { bytes, holders: 1 });
    const wrapped = Object.freeze({
      release: () => {
        const released = capability.release();
        if (released) {
          const entry = this.record.get(identity)!;
          entry.holders -= 1;
          if (entry.holders === 0) this.record.delete(identity);
        }
        return released;
      },
    }) as unknown as HolderCapability;
    this.everything.push(wrapped);
    return wrapped;
  }

  override adopt(identity: AllocationIdentity, bytes: number): HolderCapability {
    const call = this.adoptCalls++;
    if (call === this.failAdoptAt) {
      this.fired = true;
      throw new Error('injected adopt fault');
    }
    return this.track(identity, bytes, super.adopt(identity, bytes));
  }

  override tryReserve(finalBytes: number, peakExtraBytes = 0) {
    const call = this.reserveCalls++;
    if (call === this.failReserveAt) {
      this.fired = true;
      throw new Error('injected reserve fault');
    }
    const result = super.tryReserve(finalBytes, peakExtraBytes);
    if (result.ok) {
      const reservation: Reservation = result.reservation;
      this.reservations.push(reservation);
      const materialize = reservation.materialize.bind(reservation);
      Object.defineProperty(reservation, 'materialize', {
        value: (identity: AllocationIdentity) => this.track(identity, reservation.finalBytes, materialize(identity)),
      });
    }
    return result;
  }

  /** Every entry in order, the display entry's fresh key made comparable. */
  rows(): Row[] {
    return [...this.record].map(([identity, entry]) => [nameOf(identity), entry.bytes, entry.holders]);
  }
}

/* ------------------------------------------------------------------ fixtures */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 6;
  view.setUint32(29, crc32(bytes, 12, 29));
  return bytes;
}
const header = pngHeader(3, 2);

/** A file whose header read stays pending until `open()` is called. */
function gatedFile() {
  let open = () => undefined as void;
  const gate = new Promise<void>((resolve) => {
    open = () => resolve();
  });
  const file = {
    name: 'b.png',
    size: 1000,
    slice: () => ({ arrayBuffer: () => gate.then(() => header.slice().buffer) }),
  } as unknown as File;
  return { file, open };
}

function installEvidence(scratch: number) {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
  judged.result = {
    kind: 'qualified',
    plan: {
      finalBytes: RASTER,
      rgba8FloorBytes: RASTER,
      peakExtraBytes: scratch,
      phases: [{ phase: 'surface-stage', bytes: 1_000_000 }],
    },
  };
  installSecondPhotoDecodeEvidence(
    {
      profile: { devicePixelRatio: 1 },
      qualification: {
        claimsUpperBound: true,
        requiredPhases: ['surface-stage', 'document-publication', 'retained-workspace'],
      },
      receipts: [],
    } as unknown as SecondPhotoDecodeEvidence,
    () => ({}) as QualificationRuntime
  );
}

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ the operations of a scenario */
type OpKind =
  | 'start'
  | 'finish'
  | 'publish'
  | 'commit'
  | 'drain'
  | 'rollback'
  | 'settle'
  | 'switch'
  | 'layout'
  | 'close'
  | 'recharge'
  | 'release'
  | 'toggle';
type Op = {
  kind: OpKind;
  a: number;
  b: number;
  /** For `finish` and `drain`: a fault at the nth ledger or registry call of the step (negative: none). */
  fault: number;
  faultKind: 'adopt' | 'reserve' | 'attach-before' | 'attach-after';
  /** A ballast that leaves the next charge exactly its size (0), one byte short (-1), or some spare (> 0). */
  ballast: number | null;
  /** For `commit`: the registry throws while the new photo is watched. */
  watchFault: null | 'before' | 'after';
};
type Scenario = {
  seed: number;
  budgetFactor: number;
  scratch: number;
  docs: { items: Item[]; photoStr: number; need: number }[];
  ops: Op[];
};

const NEEDS = [16, 64, 144, 256, 400, 1024];

function scenarioFor(seed: number): Scenario {
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const docs = Array.from({ length: 8 }, (_, index) => ({
    items: Array.from({ length: Math.floor(random() * 4) }, (_unused, n) => ({
      name: `d${index}:h${n}`,
      bytes: 1 + Math.floor(random() * 40),
    })),
    photoStr: pick([0, 0, 6, 10]),
    need: pick(NEEDS),
  }));
  const weights: [OpKind, number][] = [
    ['start', 5],
    ['finish', 8],
    ['publish', 6],
    ['commit', 6],
    ['drain', 6],
    ['rollback', 2],
    ['settle', 2],
    ['switch', 4],
    ['layout', 4],
    ['close', 3],
    ['recharge', 2],
    ['release', 1],
    ['toggle', 1],
  ];
  const kinds = weights.flatMap(([kind, count]) => Array.from({ length: count }, () => kind));
  const ops: Op[] = [];
  const length = 20 + Math.floor(random() * 50);
  for (let index = 0; index < length; index += 1) {
    const kind = pick(kinds);
    ops.push({
      kind,
      a: Math.floor(random() * 1000),
      b: Math.floor(random() * 1000),
      fault: (kind === 'finish' || kind === 'drain') && random() < 0.12 ? Math.floor(random() * 6) : -1,
      faultKind: kind === 'drain' ? 'adopt' : pick(['adopt', 'reserve', 'attach-before', 'attach-after'] as const),
      ballast: random() < 0.4 ? pick([0, 0, -1, -1, 1, 7, 40]) : null,
      watchFault: kind === 'commit' && random() < 0.06 ? pick(['before', 'after'] as const) : null,
    });
  }
  return { seed, budgetFactor: 0.45 + random() * 1.3, scratch: 96 + Math.floor(random() * 120), docs, ops };
}

/* ------------------------------------------------------------------ the independent model */
type Ent = { label: string; bytes: number };
type Holder = {
  display: number;
  /** For each photo admitted or published through this workspace: the largest canvas size seen with it on screen. */
  marks: Map<string, number>;
  /** The largest canvas size a charge of the canvases saw with each document on screen. */
  seen: Map<string, number>;
  claims: number;
  published: boolean;
  closed: boolean;
  /** The last published admission, whose workspace part the next one replaces, and the published photo part by photo. */
  committed: Grant | null;
  photos: Map<string, Grant>;
};
type Grant = {
  k: number;
  holder: Holder;
  outDoc: string;
  photo: Ent[];
  ws: Ent[];
  photoHeld: boolean;
  wsState: 'inflight' | 'published' | 'released';
  raster: 'pending' | 'materialized' | 'failed' | 'cancelled' | 'drained';
  returned: boolean;
  outcome: 'open' | 'committed' | 'rolled-back';
  bDoc: string | null;
  real: SecondPhotoGrant;
};
type Started = { k: number; doc: string; canvas: number; open: () => void; promise: Promise<unknown> };
type Outcome = { result?: { ok: boolean; reason?: string }; error?: unknown };

class Failure extends Error {}

/** How often the sweep reached each situation, so a sweep that stops reaching one fails instead of passing quietly. */
const reached: Record<string, number> = {};
const reach = (what: string) => {
  reached[what] = (reached[what] ?? 0) + 1;
};

class Sim {
  readonly ledger: RecordingLedger;
  readonly budget: number;
  readonly scratch: number;
  holder: Holder | null = null;
  holders: Holder[] = [];
  grants: Grant[] = [];
  started: Started[] = [];
  /** The raster lease of each published photo while it is held. */
  rasters = new Map<string, boolean>();
  ballast: { bytes: number; cap: HolderCapability } | null = null;
  ballastObject = { name: 'ballast' };
  trace: string[] = [];
  nextDoc = 1;
  nextK = 1;
  sources: unknown;

  readonly scenario: Scenario;

  constructor(scenario: Scenario) {
    this.scenario = scenario;
    this.scratch = scenario.scratch;
    const everything = scenario.docs.reduce((sum, d) => sum + d.items.reduce((s, i) => s + i.bytes, 0) + 16, 0);
    const shared = WS_ITEMS.reduce((s, i) => s + i.bytes, 0) + WS_STR;
    this.budget = Math.max(
      60,
      Math.floor((everything + shared + 3 * 400 + 2 * this.scratch + 2 * RASTER) * scenario.budgetFactor)
    );
    this.ledger = new RecordingLedger(this.budget);
    setExportMemoryPolicy({
      ledger: this.ledger,
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    } as unknown as Parameters<typeof setExportMemoryPolicy>[0]);
    world.docs = new Map();
    world.canvasRef = { current: null };
    world.pending = false;
    world.unfreed = false;
    world.attachFault = null;
    world.attaches = 0;
    world.nextModel = null;
    const first = scenario.docs[0]!;
    this.addDoc('A', first.items, first.photoStr, first.need);
    world.screen = 'A';
    world.canvas = first.need;
    this.sources = {
      store: {
        getCurrentState: () => ({ documentId: world.screen, documentRevision: world.docs.get(world.screen)!.rev }),
        canvasRef: world.canvasRef,
      },
      registry: {
        getDocumentGeneration: (id: string) => world.docs.get(id)!.gen,
        attachDocumentRelease: (id: string, fn: () => void, generation?: number) => {
          const call = world.attaches++;
          const fault = world.attachFault;
          const model = world.nextModel ?? (() => undefined);
          world.nextModel = null;
          if (fault && fault.at === call) world.attachFault = null;
          if (fault && fault.at === call && fault.when === 'before') throw new Error('injected attach fault');
          const doc = world.docs.get(id)!;
          if (!doc.open || (generation !== undefined && generation !== doc.gen)) {
            try {
              fn();
            } catch {
              /* the real registry records it */
            }
            model();
          } else doc.releases.push({ fn, model });
          if (fault && fault.at === call) throw new Error('injected attach fault');
          return () => {
            const at = doc.releases.findIndex((release) => release.fn === fn);
            if (at >= 0) doc.releases.splice(at, 1);
          };
        },
      },
      openDocumentIds: () => [...world.docs.values()].filter((d) => d.open).map((d) => d.id),
    };
  }

  addDoc(id: string, items: Item[], photoStr: number, need: number) {
    world.docs.set(id, { id, gen: 1, rev: 1, open: true, items, photoStr, need, releases: [] });
  }

  newHolder(): Holder {
    const holder: Holder = {
      display: 0,
      marks: new Map(),
      seen: new Map(),
      claims: 0,
      published: false,
      closed: false,
      committed: null,
      photos: new Map(),
    };
    this.holders.push(holder);
    return holder;
  }

  fail(message: string): never {
    throw new Failure(`${message}\n  steps: ${this.trace.join(' | ')}`);
  }

  /* ---------------------------------------------- the model's arithmetic */
  /** What every part of every grant, every raster, the ballast and every display entry holds. */
  expected(): Map<string, Entry> {
    const out = new Map<string, Entry>();
    const add = (label: string, bytes: number) => {
      const known = out.get(label);
      if (known) known.holders += 1;
      else out.set(label, { bytes, holders: 1 });
    };
    for (const g of this.grants) {
      if (g.photoHeld) g.photo.forEach((e) => add(e.label, e.bytes));
      if (g.wsState !== 'released') g.ws.forEach((e) => add(e.label, e.bytes));
    }
    for (const [doc, held] of this.rasters) if (held) add(`${doc}:raster`, RASTER);
    if (this.ballast) add('ballast', this.ballast.bytes);
    for (const h of this.holders) if (h.display) add(`DISPLAY:${h.display}`, h.display);
    return out;
  }

  totals() {
    const live = [...this.expected().values()].reduce((sum, e) => sum + e.bytes, 0);
    let unmaterialized = 0;
    let headroom = 0;
    for (const g of this.grants) {
      if (g.raster === 'pending' || g.raster === 'cancelled') unmaterialized += RASTER;
      if (!g.returned) headroom += this.scratch;
    }
    return { live, unmaterialized, headroom };
  }

  available() {
    const t = this.totals();
    return this.budget - t.live - t.unmaterialized - t.headroom;
  }

  newBytes(ents: Ent[]): number {
    const held = this.expected();
    const seen = new Set<string>();
    let sum = 0;
    for (const e of ents) {
      if (held.has(e.label) || seen.has(e.label)) continue;
      seen.add(e.label);
      sum += e.bytes;
    }
    return sum;
  }

  censusEnts(docId: string): { photo: Ent[]; ws: Ent[] } {
    const doc = world.docs.get(docId)!;
    const photo: Ent[] = doc.items.map((i) => ({ label: i.name, bytes: i.bytes }));
    if (doc.photoStr) photo.push({ label: `outgoing-photo:${docId}:${doc.gen}:${doc.photoStr}`, bytes: doc.photoStr });
    const ws: Ent[] = WS_ITEMS.map((i) => ({ label: i.name, bytes: i.bytes }));
    ws.push({ label: `outgoing-workspace:${WS_STR}`, bytes: WS_STR });
    return { photo, ws };
  }

  isCharging(h: Holder) {
    return !h.closed && (h.published || h.claims > 0);
  }

  sizeFor(h: Holder, bytes: number) {
    return Math.max(bytes, ...h.marks.values());
  }

  /** The canvases as they are, or the reason their size cannot be relied on. */
  measure(): number | string {
    if (world.pending) return 'surfaces-pending';
    if (world.unfreed) return 'release-unconfirmed';
    return world.canvas;
  }

  /** The photo is gone: the display entry may come down to what the screen and the other photos need. */
  forget(h: Holder, doc: string) {
    h.seen.delete(doc);
    if (!h.marks.delete(doc) || !this.isCharging(h)) return;
    const measured = this.measure();
    if (typeof measured !== 'number') return;
    const size = this.sizeFor(h, measured);
    if (size < h.display) h.display = size;
  }

  /** Charges the canvases as they are. `lend` is the room a scratch could give. Returns the refusal, or null. */
  chargeLive(h: Holder, lend: number): string | null {
    if (!this.isCharging(h)) return null;
    const measured = this.measure();
    if (typeof measured !== 'number') return measured;
    this.observe(h, measured);
    const target = this.sizeFor(h, measured);
    if (target === h.display) return null;
    if (target > this.available() + h.display + lend) return 'over-budget';
    h.display = target;
    return null;
  }

  observe(h: Holder, measured: number) {
    h.seen.set(world.screen, Math.max(measured, h.seen.get(world.screen) ?? 0));
    if (h.marks.has(world.screen)) h.marks.set(world.screen, Math.max(measured, h.marks.get(world.screen)!));
  }

  published(g: Grant) {
    return g.outcome === 'committed' || (g.raster === 'materialized' && world.screen !== g.outDoc);
  }

  giveBack(g: Grant, undo: { display: number; mark: number | undefined } | null) {
    g.photoHeld = false;
    g.wsState = 'released';
    const h = g.holder;
    h.claims -= 1;
    if (h.closed) return;
    if (!this.isCharging(h)) {
      h.marks.clear();
      h.seen.clear();
      h.display = 0;
    } else if (undo) {
      if (undo.mark === undefined) h.marks.delete(g.outDoc);
      else h.marks.set(g.outDoc, undo.mark);
      h.display = undo.display;
    }
  }

  /* ---------------------------------------------- comparison with the real ledger */
  check(step: string) {
    this.ledger.assertConsistent();
    const snap = this.ledger.snapshot();
    const totals = this.totals();
    const got = [snap.liveBytes, snap.unmaterializedBytes, snap.headroomBytes];
    const wanted = [totals.live, totals.unmaterialized, totals.headroom];
    if (JSON.stringify(got) !== JSON.stringify(wanted)) {
      this.fail(
        `${step}: live/unmaterialized/headroom ${JSON.stringify(got)}, the model holds ${JSON.stringify(wanted)}`
      );
    }
    const expected = [...this.expected()].map(([label, e]) => [label, e.bytes, e.holders] as Row).sort();
    const actual = this.ledger.rows().sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      this.fail(`${step}: entries ${JSON.stringify(actual)}, the model holds ${JSON.stringify(expected)}`);
    }
    const open = this.grants.reduce(
      (sum, g) => sum + (g.raster === 'pending' || g.raster === 'cancelled' ? 1 : 0) + (g.returned ? 0 : 1),
      0
    );
    if (snap.openReservations !== open)
      this.fail(`${step}: ${snap.openReservations} open reservations, the model holds ${open}`);
  }

  /** A refusal or a fault leaves every entry as it was, in its order; only the display entry may be taken afresh. */
  checkUnchanged(before: { rows: Row[]; snap: ReturnType<RecordingLedger['snapshot']> }, what: string) {
    const rows = this.ledger.rows();
    const keep = (list: Row[]) => list.filter(([name]) => !name.startsWith('DISPLAY'));
    const displays = (list: Row[]) =>
      list
        .filter(([name]) => name.startsWith('DISPLAY'))
        .map((r) => JSON.stringify(r))
        .sort();
    if (JSON.stringify(keep(rows)) !== JSON.stringify(keep(before.rows))) {
      this.fail(
        `${what} changed the entries (or their order):\n    before ${JSON.stringify(before.rows)}\n    after  ${JSON.stringify(rows)}`
      );
    }
    if (JSON.stringify(displays(rows)) !== JSON.stringify(displays(before.rows))) {
      this.fail(
        `${what} changed the display entry: ${JSON.stringify(displays(before.rows))} to ${JSON.stringify(displays(rows))}`
      );
    }
    const snap = this.ledger.snapshot();
    const view = (s: typeof snap) => [s.liveBytes, s.unmaterializedBytes, s.headroomBytes, s.openReservations];
    if (JSON.stringify(view(snap)) !== JSON.stringify(view(before.snap))) {
      this.fail(`${what} changed the counters: ${JSON.stringify(view(before.snap))} to ${JSON.stringify(view(snap))}`);
    }
  }

  /* ---------------------------------------------- the ballast */
  private setBallast(bytes: number) {
    if (this.ballast) {
      this.ballast.cap.release();
      this.ballast = null;
    }
    if (bytes > 0) this.ballast = { bytes, cap: this.ledger.adopt(this.ballastObject, bytes) };
  }

  /** Leaves exactly `need + delta` bytes free, when that can be done. */
  tune(need: number, delta: number) {
    this.setBallast(0);
    const ballast = this.available() - Math.max(0, need + delta);
    if (ballast > 0) this.setBallast(ballast);
  }

  /**
   * The free bytes an admission of the screen photo needs, in the order it takes them: its holdings, then the display
   * entry (a larger one is taken in place of the old, a smaller one gives room back), then the second photo's raster, then
   * its scratch. Each step must fit when it is taken, so a stale display entry returned late does not pay for the holdings.
   */
  admissionNeed(): number {
    const { photo, ws } = this.censusEnts(world.screen);
    const h = this.holder && !this.holder.closed ? this.holder : { display: 0, marks: new Map<string, number>() };
    const holdings = this.newBytes([...photo, ...ws]);
    const delta = Math.max(world.canvas, ...h.marks.values()) - h.display;
    return Math.max(
      holdings,
      holdings + Math.max(0, delta),
      holdings + delta + RASTER,
      holdings + delta + RASTER + this.scratch
    );
  }

  /* ---------------------------------------------- operations */
  start() {
    if (this.started.length >= 2) return;
    const { file, open } = gatedFile();
    const k = this.nextK++;
    const outgoing = world.docs.get(world.screen)!;
    const promise: Promise<Outcome> = reserveSecondPhotoOpen(file, {
      sources: this.sources,
      documentId: outgoing.id,
      generation: outgoing.gen,
      documentRevision: outgoing.rev,
    } as never).then(
      (result) => ({ result }),
      (error: unknown) => ({ error })
    );
    this.started.push({ k, doc: outgoing.id, canvas: world.canvas, open, promise });
    this.trace.push(`start#${k}(${outgoing.id}@${world.canvas})`);
  }

  /** Where the one fault of a step goes: inside the holdings charge, the two reservations, or the first registry call. */
  armFault(op: Op, holdings: number) {
    this.ledger.fired = false;
    if (op.fault < 0) return;
    if (op.faultKind === 'adopt')
      this.ledger.failAdoptAt = this.ledger.adoptCalls + (holdings ? op.fault % holdings : 0);
    if (op.faultKind === 'reserve') this.ledger.failReserveAt = this.ledger.reserveCalls + (op.fault % 2);
    if (op.faultKind === 'attach-before') world.attachFault = { at: world.attaches, when: 'before' };
    if (op.faultKind === 'attach-after') world.attachFault = { at: world.attaches, when: 'after' };
  }

  /** Whether the fault armed for this step was reached. */
  faultReached(op: Op) {
    if (op.fault < 0) return false;
    return op.faultKind.startsWith('attach') ? world.attachFault === null : this.ledger.fired;
  }

  disarm() {
    this.ledger.failAdoptAt = -1;
    this.ledger.failReserveAt = -1;
    world.attachFault = null;
  }

  async finish(op: Op) {
    if (!this.started.length) return;
    const entry = this.started.splice(op.a % this.started.length, 1)[0]!;
    if (op.ballast !== null && world.screen === entry.doc) this.tune(this.admissionNeed(), op.ballast);
    const before = { rows: this.ledger.rows(), snap: this.ledger.snapshot() };
    const faulted = op.fault >= 0;
    const census = this.censusEnts(world.screen);
    this.armFault(op, [...census.photo, ...census.ws].length);
    const doc = world.docs.get(world.screen)!;
    const changed = world.screen !== entry.doc || world.canvas !== entry.canvas || !doc.open;
    const need = this.admissionNeed();
    const free = this.available();
    const k = entry.k;
    // The photo part of the grant is released when the outgoing photo goes; an aborted admission leaves the same closure.
    world.nextModel = () => {
      const g = this.grants.find((x) => x.k === k);
      if (g) g.photoHeld = false;
      const h = g?.holder ?? this.holder;
      if (h) this.forget(h, entry.doc);
    };
    entry.open();
    const outcome = (await entry.promise) as Outcome;
    const fired = this.faultReached(op);
    this.disarm();
    world.nextModel = null;
    this.trace.push(`finish#${k}${faulted ? `[${op.faultKind}@${op.fault}${fired ? ' fired' : ''}]` : ''}`);
    if (outcome.error) {
      if (!fired || !String(outcome.error).includes('injected')) throw outcome.error;
      reach('a fault inside an admission');
      this.checkUnchanged(before, 'a fault inside the admission');
      this.check('after a fault inside the admission');
      return;
    }
    const result = outcome.result!;
    if (fired && !changed && need <= free)
      this.fail('a fault inside the admission was swallowed and the admission granted');
    if (changed) {
      if (result.ok || result.reason !== 'outgoing-changed')
        this.fail(`a photo that changed was not refused as changed: ${JSON.stringify(result)}`);
      reach('a photo that changed while its header was read');
      this.checkUnchanged(before, 'a changed photo');
      return;
    }
    if (need > free) {
      if (result.ok || result.reason !== 'over-budget')
        this.fail(`needing ${need} with ${free} free: ${JSON.stringify(result)}`);
      reach('an over-budget admission');
      if (need === free + 1) reach('an admission one byte over');
      this.checkUnchanged(before, 'an over-budget admission');
      return;
    }
    if (!result.ok) this.fail(`an admission needing ${need} with ${free} free was refused: ${result.reason}`);
    reach('an admission granted');
    if (need === free) reach('an admission that fits exactly');
    const h = this.holder && !this.holder.closed ? this.holder : (this.holder = this.newHolder());
    const { photo, ws } = this.censusEnts(entry.doc);
    h.display = Math.max(world.canvas, ...h.marks.values());
    h.marks.set(entry.doc, Math.max(world.canvas, h.marks.get(entry.doc) ?? 0));
    h.claims += 1;
    this.grants.push({
      k,
      holder: h,
      outDoc: entry.doc,
      photo,
      ws,
      photoHeld: true,
      wsState: 'inflight',
      raster: 'pending',
      returned: false,
      outcome: 'open',
      bDoc: null,
      real: result as unknown as SecondPhotoGrant,
    });
    this.check(`after admission #${k}`);
  }

  publish(op: Op) {
    const open = this.grants.filter((g) => g.raster === 'pending');
    if (!open.length) return;
    const g = open[op.a % open.length]!;
    const id = `B${this.nextDoc++}`;
    const identity = { name: `${id}:raster`, bytes: RASTER };
    const adopted = g.real.pending.acquire(identity);
    if (!adopted.ok) this.fail(`the raster of #${g.k} could not be adopted: ${adopted.message}`);
    g.raster = 'materialized';
    g.bDoc = id;
    this.rasters.set(id, true);
    const extra = this.scenario.docs[1 + (this.nextDoc % 7)]!;
    this.addDoc(
      id,
      [identity, ...extra.items.map((i) => ({ ...i, name: `${id}:${i.name}` }))],
      extra.photoStr,
      extra.need
    );
    const doc = world.docs.get(id)!;
    doc.releases.push({ fn: adopted.lease.release, model: () => this.rasters.set(id, false) });
    world.screen = id;
    if (op.b % 3 !== 0) world.canvas = doc.need;
    reach('a second photo published');
    this.trace.push(`publish#${g.k}(${id}${op.b % 3 !== 0 ? `@${doc.need}` : ' canvases not resized'})`);
    this.check(`after publishing #${g.k}`);
  }

  pickGrant(op: Op): Grant | null {
    return this.grants.length ? this.grants[op.a % this.grants.length]! : null;
  }

  commit(op: Op) {
    const g = this.pickGrant(op);
    if (!g) return;
    // B by its own id, whatever is on screen by now.
    const second = g.bDoc ?? 'unpublished';
    if (op.watchFault) world.attachFault = { at: world.attaches, when: op.watchFault };
    const wasOpen = g.outcome === 'open' && g.raster === 'materialized';
    const tracked = () => {
      const measured = this.measure();
      const h = g.holder;
      return Math.max(typeof measured === 'number' ? measured : 0, h.marks.get(second) ?? 0, h.seen.get(second) ?? 0);
    };
    let releasedAtOnce = false;
    if (wasOpen) {
      const h = g.holder;
      world.nextModel = () => {
        // Called during the commit only when B is already gone: it was marked, and is forgotten at once.
        if (g.outcome === 'open' && !world.docs.get(second)!.open) {
          releasedAtOnce = true;
          if (!h.closed) h.marks.set(second, tracked());
        }
        this.forget(h, second);
      };
    }
    const answer = g.real.outgoing!.commit(second);
    world.attachFault = null;
    world.nextModel = null;
    this.trace.push(`commit#${g.k}${op.watchFault ? `[watch ${op.watchFault}]` : ''}->${answer}`);
    if (wasOpen) {
      g.outcome = 'committed';
      const h = g.holder;
      if (!h.closed && !releasedAtOnce) h.marks.set(second, tracked());
      if (!op.watchFault && world.screen !== second) {
        this.chargeLive(h, 0);
        reach('a commit after B left the screen');
      }
      h.claims -= 1;
      if (h.closed) g.wsState = 'released';
      else {
        const previous = h.committed;
        const previousPhoto = h.photos.get(g.outDoc);
        h.committed = g;
        h.photos.set(g.outDoc, g);
        h.published = true;
        g.wsState = 'published';
        if (previous) previous.wsState = 'released';
        if (previousPhoto) previousPhoto.photoHeld = false;
      }
    }
    const wanted = g.outcome === 'committed';
    reach(wasOpen ? 'a commit' : 'a commit that did nothing');
    if (op.watchFault && wasOpen) reach('a commit whose watch the registry refused');
    if (answer !== wanted) this.fail(`commit#${g.k} answered ${answer}, the model says ${wanted}`);
    this.check(`after committing #${g.k}`);
  }

  drain(op: Op) {
    const g = this.pickGrant(op);
    if (!g) return;
    const lend = g.returned ? 0 : this.scratch;
    if (!g.returned && op.ballast !== null) {
      const h = g.holder;
      if (this.isCharging(h) && typeof this.measure() === 'number') {
        const probe = Math.max(world.canvas, ...h.marks.values()) - h.display - lend;
        this.tune(probe, op.ballast);
      }
    }
    const before = { rows: this.ledger.rows(), snap: this.ledger.snapshot() };
    this.armFault(op, 1);
    const viaScratch = op.b % 2 === 0;
    let answer: { ok: boolean; reason?: string } | { error: unknown };
    try {
      if (viaScratch) {
        g.real.scratch!.drained();
        answer = { ok: true };
      } else answer = g.real.outgoing!.drain() as { ok: boolean; reason?: string };
    } catch (error) {
      answer = { error };
    }
    const fired = this.faultReached(op);
    this.disarm();
    this.trace.push(`drain#${g.k}${viaScratch ? '(scratch)' : ''}${fired ? '[fault fired]' : ''}`);
    if ('error' in answer) {
      const text = String(answer.error);
      if (text.includes('injected')) {
        // the canvas size seen with the photo on screen was noted before the charge was tried
        const h = g.holder;
        const measured = this.measure();
        if (this.isCharging(h) && typeof measured === 'number') this.observe(h, measured);
        reach('a fault while charging the canvases');
        this.checkUnchanged(before, 'a fault while charging the canvases');
        this.check('after the fault');
        return;
      }
      if (!text.includes('the display canvases are not charged')) throw answer.error;
    }
    // the model
    if (!g.returned) {
      const refusal = this.chargeLive(g.holder, this.scratch);
      if (!(refusal && this.published(g))) g.returned = true;
    }
    const refused = 'error' in answer || answer.ok === false;
    const kept = !g.returned;
    if (kept !== refused) {
      this.fail(
        `drain#${g.k}: the real call ${refused ? 'refused' : 'returned the scratch'}, the model says the scratch is ${kept ? 'kept' : 'returned'}`
      );
    }
    reach(kept ? 'a drain that kept the scratch' : 'a drain that returned the scratch');
    if (kept) this.checkUnchanged(before, 'a refused drain');
    this.check(`after draining #${g.k}`);
  }

  rollback(op: Op) {
    const g = this.pickGrant(op);
    if (!g) return;
    const before = { rows: this.ledger.rows(), snap: this.ledger.snapshot() };
    const answer = g.real.outgoing!.rollback();
    let wanted: boolean;
    if (g.outcome === 'rolled-back') wanted = true;
    else if (this.published(g)) wanted = false;
    else if (g.raster === 'pending' || g.raster === 'cancelled' || !g.returned) wanted = false;
    else {
      g.outcome = 'rolled-back';
      this.giveBack(g, null);
      wanted = true;
    }
    this.trace.push(`rollback#${g.k}->${answer}`);
    if (answer !== wanted) this.fail(`rollback#${g.k} answered ${answer}, the model says ${wanted}`);
    reach(wanted ? 'a rollback that returned the holdings' : 'a refused rollback');
    if (!wanted) this.checkUnchanged(before, 'a refused rollback');
    this.check(`after rolling back #${g.k}`);
  }

  settle(op: Op) {
    const open = this.grants.filter((g) => g.raster === 'pending' || g.raster === 'cancelled');
    if (!open.length) return;
    const g = open[op.a % open.length]!;
    if (g.raster === 'cancelled') {
      g.real.pending.drain();
      g.raster = 'drained';
    } else if (op.b % 2 === 0) {
      g.real.pending.fail();
      g.raster = 'failed';
    } else {
      g.real.pending.cancel();
      g.raster = 'cancelled';
    }
    this.trace.push(`settle#${g.k}->${g.raster}`);
    this.check(`after settling #${g.k}`);
  }

  openDocs() {
    return [...world.docs.values()].filter((d) => d.open);
  }

  switchTo(op: Op) {
    const others = this.openDocs().filter((d) => d.id !== world.screen);
    if (!others.length) return;
    const doc = others[op.a % others.length]!;
    world.screen = doc.id;
    if (op.b % 2 === 0) world.canvas = doc.need;
    reach('a switch between photos');
    this.trace.push(`switch(${doc.id}${op.b % 2 === 0 ? `@${doc.need}` : ' canvases not resized'})`);
    this.check('after a switch');
  }

  layout() {
    world.canvas = world.docs.get(world.screen)!.need;
    this.trace.push(`layout(@${world.canvas})`);
    this.check('after a layout');
  }

  close(op: Op) {
    const open = this.openDocs();
    if (open.length < 2) return;
    const doc = open[op.a % open.length]!;
    doc.open = false;
    doc.gen += 1;
    const releases = doc.releases.splice(0);
    if (world.screen === doc.id) world.screen = this.openDocs()[0]!.id;
    for (const r of releases) {
      try {
        r.fn();
      } catch {
        /* the registry records it */
      }
      r.model();
    }
    reach('a photo closed');
    this.trace.push(`close(${doc.id})`);
    this.check(`after closing ${doc.id}`);
  }

  recharge(op: Op) {
    const h = this.holder && !this.holder.closed ? this.holder : null;
    if (h && op.ballast !== null && this.isCharging(h) && typeof this.measure() === 'number') {
      this.tune(Math.max(world.canvas, ...h.marks.values()) - h.display, op.ballast);
    }
    const before = { rows: this.ledger.rows(), snap: this.ledger.snapshot() };
    const answer = rechargeWorkspaceDisplay(this.sources as never);
    const refusal = h ? this.chargeLive(h, 0) : null;
    this.trace.push(`recharge->${answer.ok ? 'ok' : answer.reason}`);
    if (answer.ok !== (refusal === null))
      this.fail(`recharge answered ${JSON.stringify(answer)}, the model says ${refusal}`);
    if (!answer.ok && answer.reason !== refusal)
      this.fail(`recharge refused as ${answer.reason}, the model says ${refusal}`);
    reach(answer.ok ? (h ? 'a recharge that charged' : 'a recharge with no holder') : 'a refused recharge');
    if (!answer.ok) this.checkUnchanged(before, 'a refused recharge');
    this.check('after a recharge');
  }

  releaseWorkspace() {
    releaseWorkspaceCharge(this.sources as never);
    const h = this.holder;
    if (h && !h.closed) {
      h.closed = true;
      h.display = 0;
      if (h.committed) h.committed.wsState = 'released';
      h.committed = null;
      h.marks.clear();
      h.seen.clear();
    }
    this.holder = null;
    this.trace.push('release workspace');
    this.check('after the workspace went');
  }

  toggle(op: Op) {
    if (op.a % 2 === 0) world.pending = !world.pending;
    else world.unfreed = !world.unfreed;
    this.trace.push(`canvases pending=${world.pending} unfreed=${world.unfreed}`);
  }

  async run(op: Op) {
    switch (op.kind) {
      case 'start':
        return this.start();
      case 'finish':
        return this.finish(op);
      case 'publish':
        return this.publish(op);
      case 'commit':
        return this.commit(op);
      case 'drain':
        return this.drain(op);
      case 'rollback':
        return this.rollback(op);
      case 'settle':
        return this.settle(op);
      case 'switch':
        return this.switchTo(op);
      case 'layout':
        return this.layout();
      case 'close':
        return this.close(op);
      case 'recharge':
        return this.recharge(op);
      case 'release':
        return this.releaseWorkspace();
      case 'toggle':
        return this.toggle(op);
    }
  }

  /** Every exit path: give everything back by the documented calls, then nothing may be left. */
  async teardown() {
    world.pending = false;
    world.unfreed = false;
    this.setBallast(0);
    while (this.started.length) {
      await this.finish({ kind: 'finish', a: 0, b: 0, fault: -1, faultKind: 'adopt', ballast: null, watchFault: null });
    }
    for (const g of this.grants) {
      if (g.raster === 'pending') g.real.pending.fail();
      else if (g.raster === 'cancelled') g.real.pending.drain();
    }
    this.grants.forEach((g) => {
      if (g.raster === 'pending') g.raster = 'failed';
      else if (g.raster === 'cancelled') g.raster = 'drained';
    });
    // the workspace goes first, so the canvases need no charge and every scratch comes back
    releaseWorkspaceCharge(this.sources as never);
    for (const g of this.grants) {
      const drained = g.real.outgoing!.drain();
      if (!drained.ok) this.fail(`#${g.k} could not be drained after the workspace went: ${JSON.stringify(drained)}`);
    }
    for (const g of this.grants) if (!g.real.outgoing!.rollback()) g.real.outgoing!.commit(g.bDoc ?? 'unpublished');
    for (const doc of this.openDocs()) {
      doc.open = false;
      doc.gen += 1;
      for (const r of doc.releases.splice(0)) {
        try {
          r.fn();
        } catch {
          /* the registry records it */
        }
      }
    }
    releaseWorkspaceCharge(this.sources as never);
    const snap = this.ledger.snapshot();
    const left = [
      snap.liveBytes,
      snap.unmaterializedBytes,
      snap.headroomBytes,
      snap.liveAllocations,
      snap.openReservations,
    ];
    if (left.some((n) => n !== 0)) {
      this.fail(
        `left behind after every exit path: live ${snap.liveBytes}, unmaterialized ${snap.unmaterializedBytes}, headroom ${snap.headroomBytes}, ${snap.liveAllocations} entries ${JSON.stringify(this.ledger.rows())}, ${snap.openReservations} reservations`
      );
    }
    this.ledger.assertConsistent();
  }
}

async function runScenario(scenario: Scenario, ops: Op[]): Promise<string | null> {
  installEvidence(scenario.scratch);
  const sim = new Sim(scenario);
  try {
    for (const op of ops) await sim.run(op);
    await sim.teardown();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    sim.ledger.settleAll();
    setExportMemoryPolicy(null);
  }
}

/** The shortest list of operations, found by dropping one at a time, that still fails. */
async function shrink(scenario: Scenario): Promise<{ ops: Op[]; message: string }> {
  let ops = scenario.ops;
  let message = (await runScenario(scenario, ops))!;
  for (let again = true; again;) {
    again = false;
    for (let index = ops.length - 1; index >= 0; index -= 1) {
      const trial = ops.filter((_, i) => i !== index);
      const outcome = await runScenario(scenario, trial);
      if (outcome !== null) {
        ops = trial;
        message = outcome;
        again = true;
      }
    }
  }
  return { ops, message };
}

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
});
afterEach(() => {
  installSecondPhotoDecodeEvidence(null);
  setExportMemoryPolicy(null);
  vi.unstubAllEnvs();
});

const SCENARIOS = Number(process.env.WORKSPACE_LEDGER_MODEL_SCENARIOS ?? 1200);

describe('the workspace ledger against an independent model', () => {
  it(`agrees with the model after every step of ${SCENARIOS} seeded scenarios, and ends empty`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SCENARIOS && failures.length < 3; seed += 1) {
      const scenario = scenarioFor(seed);
      const outcome = await runScenario(scenario, scenario.ops);
      if (outcome !== null) {
        const small = await shrink(scenario);
        failures.push(
          `seed ${seed}: ${small.message}\n  ops: ${JSON.stringify(small.ops.map(({ kind, a, b, fault, faultKind, ballast, watchFault }) => ({ kind, a, b, fault, faultKind, ballast, watchFault })))}`
        );
      }
    }
    expect(failures).toEqual([]);
    if (SCENARIOS >= 1000) {
      for (const what of [
        'an admission granted',
        'an admission that fits exactly',
        'an admission one byte over',
        'an over-budget admission',
        'a photo that changed while its header was read',
        'a fault inside an admission',
        'a second photo published',
        'a commit',
        'a commit whose watch the registry refused',
        'a commit after B left the screen',
        'a drain that returned the scratch',
        'a drain that kept the scratch',
        'a rollback that returned the holdings',
        'a refused rollback',
        'a switch between photos',
        'a photo closed',
        'a recharge that charged',
        'a refused recharge',
      ]) {
        expect(reached[what] ?? 0, what).toBeGreaterThan(0);
      }
    }
    if (process.env.WORKSPACE_LEDGER_MODEL_REPORT)
      process.stderr.write(`\nreached ${JSON.stringify(reached, null, 1)}\n`);
  });
});
