/**
 * An independent model of what the second-photo admission charges, driven against the real `reserveSecondPhotoOpen` and
 * a real `WorkspaceMemoryLedger`. Only the decode plan and the census are replaced by a controllable world; the ledger,
 * the holder leases and the reservation code are the production ones.
 *
 * The model was written before the arithmetic was read and corrected once, where the code showed a rule the card does not
 * state: a zero-byte holding is never adopted. Its rules: the charge order is the census order, then the photo's strings
 * under a key that names the document, then the workspace strings under a key that names their size, then the display
 * canvases as one entry of the workspace's own holder;
 * a shared identity at equal bytes costs nothing; the final raster is reserved before the scratch; every refusal and every
 * throw leaves the ledger exactly as it was (entries, holders, order); the four staged canvases are priced at the rounded
 * axes of each side.
 *
 * Scenario count: 2400 seeded scenarios by default, which take about a tenth of a second. Set
 * `SECOND_PHOTO_ADMISSION_MODEL_SCENARIOS` to a larger number for a heavier sweep (12000 take under half a second); the
 * seeds are fixed, so a failure names its seed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Holding = {
  identity: object;
  bytes: number;
  byteClass: 'cpu' | 'gpu-or-display' | 'encoded';
  owner: 'photo' | 'workspace';
};
type Census =
  | { ok: false; reason: string; detail: string }
  | {
      ok: true;
      documentId: string;
      generation: number;
      holdings: readonly Readonly<Holding>[];
      totals: unknown;
      stringBytes: { photo: number; workspace: number };
      displayBytes: number;
      stamp: { roots: readonly unknown[] };
    };

const judged = vi.hoisted(() => ({ result: null as unknown }));
vi.mock('../../engine/memory/decode-profile-qualification.ts', () => ({
  qualifyDecodePlan: () => judged.result,
}));

const world = vi.hoisted(() => ({
  doc: 'A',
  rev: 1,
  gen: 1,
  /** A census whose stamp says nothing about the revision or the generation: only the photo identity check can see them. */
  blindStamp: false,
  refuse: null as string | null,
  holdings: [] as unknown[],
  strings: { photo: 0, workspace: 0 },
  display: 0,
  takes: 0,
  currents: 0,
  attached: [] as { id: string; release: () => void; generation?: number }[],
  /** The store's document canvas ref, which is how a workspace is told from another. */
  canvasRef: { current: null },
}));

function shot(): Census {
  world.takes += 1;
  if (world.refuse) return { ok: false, reason: world.refuse, detail: 'world' };
  const holdings = (world.holdings as Holding[]).map((holding) => Object.freeze({ ...holding }));
  return {
    ok: true,
    documentId: world.doc,
    generation: world.gen,
    holdings: Object.freeze(holdings),
    totals: {},
    stringBytes: { ...world.strings },
    displayBytes: world.display,
    stamp: Object.freeze({
      roots: Object.freeze(world.blindStamp ? [0, 0] : [world.rev, world.holdings.length]),
    }),
  };
}
vi.mock('../outgoing-photo-census.ts', () => ({
  displayRefs: () => [],
  liveDisplayCanvasBytes: () => world.display,
  takeOutgoingPhotoCensus: () => shot(),
  isPhotoCensusCurrent: (before: Census) => {
    world.currents += 1;
    const now = shot();
    if (!now.ok || !before.ok) return false;
    return (
      now.displayBytes === before.displayBytes &&
      now.stringBytes.photo === before.stringBytes.photo &&
      now.stringBytes.workspace === before.stringBytes.workspace &&
      now.stamp.roots[0] === before.stamp.roots[0] &&
      now.stamp.roots[1] === before.stamp.roots[1] &&
      now.holdings.length === before.holdings.length &&
      now.holdings.every((holding, index) => {
        const was = before.holdings[index]!;
        return holding.identity === was.identity && holding.bytes === was.bytes && holding.owner === was.owner;
      })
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
  type SecondPhotoAdmission,
  type SecondPhotoDecodeEvidence,
  type SecondPhotoGrant,
} from '../second-photo-open-admission.ts';
import { observeOutgoingPhoto, type OutgoingPhoto } from '../outgoing-photo-admission.ts';

/* ------------------------------------------------------------------ a ledger that keeps its own record of the entries */
type Entry = { bytes: number; holders: number };

class RecordingLedger extends WorkspaceMemoryLedger {
  readonly record = new Map<AllocationIdentity, Entry>();
  readonly attempts: string[] = [];
  readonly caps: HolderCapability[] = [];
  readonly reservations: Reservation[] = [];
  private readonly labels = new Map<AllocationIdentity, string>();
  failAdoptAt = -1;
  adoptCalls = 0;

  label(identity: AllocationIdentity): string {
    if (typeof identity === 'string') return identity;
    let label = this.labels.get(identity);
    if (!label) {
      label = `object-${this.labels.size}`;
      this.labels.set(identity, label);
    }
    return label;
  }

  override adopt(identity: AllocationIdentity, bytes: number): HolderCapability {
    const call = this.adoptCalls++;
    if (call === this.failAdoptAt) {
      this.attempts.push(`${this.label(identity)} ${bytes} threw`);
      throw new Error('injected adopt failure');
    }
    try {
      const cap = super.adopt(identity, bytes);
      const known = this.record.get(identity);
      if (known) known.holders += 1;
      else this.record.set(identity, { bytes, holders: 1 });
      this.attempts.push(`${this.label(identity)} ${bytes} ok`);
      const wrapped = Object.freeze({
        release: () => {
          const released = cap.release();
          if (released) {
            const entry = this.record.get(identity)!;
            entry.holders -= 1;
            if (entry.holders === 0) this.record.delete(identity);
          }
          return released;
        },
      }) as unknown as HolderCapability;
      this.caps.push(wrapped);
      return wrapped;
    } catch (error) {
      this.attempts.push(`${this.label(identity)} ${bytes} refused`);
      throw error;
    }
  }

  /** Everything that decides what the next admission sees: totals, then each entry in insertion order. */
  state() {
    return JSON.stringify({
      totals: this.snapshot(),
      entries: [...this.record].map(([identity, entry]) => [this.label(identity), entry.bytes, entry.holders]),
    });
  }

  entryNames(): string[] {
    return [...this.record.keys()].map((identity) => this.label(identity));
  }

  holdersOfEveryEntry(): number[] {
    return [...this.record.values()].map((entry) => entry.holders);
  }

  override reserve(finalBytes: number, peakExtraBytes = 0): Reservation {
    const reservation = super.reserve(finalBytes, peakExtraBytes);
    this.reservations.push(reservation);
    return reservation;
  }

  /** Hands back every holder and every reservation still open, so that one failing case cannot poison the next. */
  settle(pending: readonly { fail(): void; state: string }[] = []) {
    for (const cap of this.caps) cap.release();
    for (const reservation of [...pending, ...this.reservations]) {
      if (reservation.state === 'pending' || reservation.state === 'cancelled') reservation.fail();
    }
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

const PHASES = ['surface-stage', 'document-publication', 'retained-workspace'];

function install(ratio: number) {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: ratio });
  installSecondPhotoDecodeEvidence(
    {
      profile: { devicePixelRatio: ratio },
      qualification: { claimsUpperBound: true, requiredPhases: PHASES },
      receipts: [],
    } as unknown as SecondPhotoDecodeEvidence,
    () => ({}) as QualificationRuntime
  );
}

type FileOptions = { duringRead?: () => void; rejects?: boolean; reads?: { count: number } };
function fileOf(width: number, height: number, options: FileOptions = {}): File {
  const header = pngHeader(width, height);
  return {
    name: 'b.png',
    size: 1000,
    slice: () => ({
      arrayBuffer: async () => {
        if (options.reads) options.reads.count += 1;
        options.duringRead?.();
        await Promise.resolve();
        if (options.rejects) throw new Error('read failed');
        return header.slice().buffer;
      },
    }),
  } as unknown as File;
}

function outgoingPhoto(overrides: Partial<Pick<OutgoingPhoto, 'documentRevision' | 'generation'>> = {}): OutgoingPhoto {
  return {
    sources: {
      store: {
        getCurrentState: () => ({ documentId: world.doc, documentRevision: world.rev }),
        canvasRef: world.canvasRef,
      },
      registry: {
        getDocumentGeneration: () => world.gen,
        attachDocumentRelease: (id: string, release: () => void, generation?: number) => {
          const entry = { id, release, generation };
          world.attached.push(entry);
          return () => {
            const at = world.attached.indexOf(entry);
            if (at >= 0) world.attached.splice(at, 1);
          };
        },
      },
      openDocumentIds: () => [world.doc],
    },
    documentId: world.doc,
    generation: world.gen,
    documentRevision: world.rev,
    ...overrides,
  } as unknown as OutgoingPhoto;
}

function granted(result: SecondPhotoAdmission): SecondPhotoGrant {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result;
}

let active: RecordingLedger | null = null;

/** Hands back every holder and reservation the ledger still has, so the policy can be replaced or cleared. */
function retire() {
  active?.settle([]);
  active = null;
  setExportMemoryPolicy(null);
}

function installLedger(ledger: RecordingLedger) {
  active = ledger;
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true } as unknown as Parameters<
    typeof setExportMemoryPolicy
  >[0]);
}

function giveEverythingBack(
  ledger: RecordingLedger,
  result: SecondPhotoAdmission | undefined,
  pending: unknown[] = []
) {
  if (result?.ok) {
    result.pending.fail();
    result.scratch?.drained();
  }
  ledger.settle(pending as { fail(): void; state: string }[]);
  setExportMemoryPolicy(null);
}

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
  world.doc = 'A';
  world.rev = 1;
  world.gen = 1;
  world.blindStamp = false;
  world.refuse = null;
  world.holdings = [];
  world.strings = { photo: 0, workspace: 0 };
  world.display = 0;
  world.takes = 0;
  world.currents = 0;
  world.attached = [];
  // a fresh workspace for each test
  world.canvasRef = { current: null };
});
afterEach(() => {
  installSecondPhotoDecodeEvidence(null);
  retire();
  vi.unstubAllEnvs();
});

/* ------------------------------------------------------------------ the independent model */
const raster = (width: number, height: number) => width * height * 4;
const canvasBytes = (width: number, height: number, ratio: number) =>
  Math.round(width * ratio) * Math.round(height * ratio) * 4;
const stageFloor = (width: number, height: number, ratio: number) =>
  raster(width, height) + 4 * canvasBytes(width, height, ratio);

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

type Hold = { id: number; bytes: number; byteClass: Holding['byteClass']; owner: Holding['owner'] };
type Scenario = {
  seed: number;
  budget: number;
  priorLive: { id: number; bytes: number; holders: number }[];
  priorPending: { final: number; peak: number; cancel: boolean }[];
  outgoing: null | {
    holdings: Hold[];
    strings: { photo: number; workspace: number };
    display: number;
    refuse: boolean;
  };
  change: 'none' | 'add' | 'bytes' | 'rev' | 'display' | 'refuse' | 'strings' | 'remove' | 'swap';
  width: number;
  height: number;
  ratio: number;
  scratch: number;
  stageDelta: number;
  rejectRead: boolean;
  coherent: boolean;
};

const SIZES: [number, number][] = [
  [1, 1],
  [3, 2],
  [7, 5],
  [1, 40],
  [40, 1],
  [33, 17],
  [101, 99],
  [4001, 3001],
];
const RATIOS = [1, 1.25, 1.5, 2, 2.625, 3];

function scenarioFor(seed: number): Scenario {
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const [width, height] = random() < 0.08 ? SIZES[7]! : pick(SIZES.slice(0, 7));
  const ratio = pick(RATIOS);
  const holdingCount = random() < 0.15 ? 0 : Math.floor(random() * 9);
  const holdings: Hold[] = [];
  for (let i = 0; i < holdingCount; i += 1) {
    holdings.push({
      id: i,
      bytes: random() < 0.1 ? 0 : 1 + Math.floor(random() * 5000),
      byteClass: pick(['cpu', 'gpu-or-display', 'encoded'] as const),
      owner: pick(['photo', 'workspace'] as const),
    });
  }
  const priorLive: Scenario['priorLive'] = [];
  const priorCount = Math.floor(random() * 5);
  for (let i = 0; i < priorCount; i += 1) {
    const shared = holdings.length && random() < 0.35 ? pick(holdings) : null;
    if (shared && priorLive.some((entry) => entry.id === shared.id)) continue;
    priorLive.push(
      shared
        ? {
            id: shared.id,
            bytes: random() < 0.8 ? shared.bytes : shared.bytes + 1,
            holders: 1 + Math.floor(random() * 2),
          }
        : { id: 1000 + i, bytes: 1 + Math.floor(random() * 3000), holders: 1 }
    );
  }
  const priorPending: Scenario['priorPending'] = [];
  const pendingCount = Math.floor(random() * 3);
  for (let i = 0; i < pendingCount; i += 1) {
    priorPending.push({ final: Math.floor(random() * 2000), peak: Math.floor(random() * 500), cancel: random() < 0.3 });
  }
  const withExtras = random() < 0.3;
  const outgoing =
    random() < 0.12
      ? null
      : {
          holdings,
          strings: withExtras
            ? { photo: 2 * Math.floor(random() * 50), workspace: 2 * Math.floor(random() * 50) }
            : { photo: 0, workspace: 0 },
          display: withExtras ? 4 * Math.floor(random() * 300) : 0,
          refuse: random() < 0.06,
        };
  const change =
    outgoing && random() < 0.18
      ? pick(['add', 'bytes', 'rev', 'display', 'refuse', 'strings', 'remove', 'swap'] as const)
      : 'none';
  return {
    seed,
    budget: 0,
    priorLive,
    priorPending,
    outgoing,
    change,
    width,
    height,
    ratio,
    scratch: Math.floor(random() * 4000),
    stageDelta: pick([0, 0, -1, 1, 0, -1000, 5000, -4, 4]),
    rejectRead: random() < 0.04,
    coherent: random() < 0.85,
  };
}

/** A planner-made plan has a peak at or above every phase, so its scratch covers stage minus final; an incoherent one need not. */
function scratchOf(s: Scenario) {
  if (!s.coherent) return s.scratch;
  return Math.max(s.scratch, stageFloor(s.width, s.height, s.ratio) + s.stageDelta - raster(s.width, s.height), 0);
}

function costsOf(s: Scenario) {
  const live = new Map<number, number>();
  for (const prior of s.priorLive) live.set(prior.id, prior.bytes);
  const usedLive = [...live.values()].reduce((a, b) => a + b, 0);
  const used = usedLive + s.priorPending.reduce((a, p) => a + p.final + p.peak, 0);
  const out = s.outgoing;
  const steps: { id: number; bytes: number; shared: boolean; mismatch: boolean }[] = [];
  if (out) {
    const seen = new Map<number, number>();
    for (const hold of out.holdings) {
      if (hold.bytes === 0) continue;
      const known = live.get(hold.id) ?? seen.get(hold.id);
      steps.push({
        id: hold.id,
        bytes: hold.bytes,
        shared: known !== undefined && known === hold.bytes,
        mismatch: known !== undefined && known !== hold.bytes,
      });
      seen.set(hold.id, hold.bytes);
    }
  }
  const extras = out ? out.strings.photo + out.strings.workspace + out.display : 0;
  const outgoingNew = steps.filter((step) => !step.shared).reduce((a, step) => a + step.bytes, 0) + extras;
  return {
    used,
    steps,
    outgoingNew,
    final: raster(s.width, s.height),
    scratch: scratchOf(s),
    mismatch: steps.some((step) => step.mismatch),
  };
}

function expectedCauses(s: Scenario): Set<string> {
  const costs = costsOf(s);
  const causes = new Set<string>();
  const floor = stageFloor(s.width, s.height, s.ratio);
  if (floor + s.stageDelta < floor) causes.add('unqualified');
  if (raster(s.width, s.height) + scratchOf(s) < floor) causes.add('unqualified');
  if (s.rejectRead) causes.add('unqualified');
  if (s.outgoing) {
    if (s.outgoing.refuse) causes.add('outgoing-unknown');
    if (s.change !== 'none') causes.add('outgoing-changed');
    if (costs.mismatch) causes.add('size-mismatch');
  }
  if (costs.used + costs.outgoingNew + costs.final + costs.scratch > s.budget) causes.add('over-budget');
  return causes;
}

function budgetFor(s: Scenario) {
  const costs = costsOf(s);
  const need = costs.used + costs.outgoingNew + costs.final + costs.scratch;
  const random = mulberry32(s.seed * 7 + 13);
  const mode = Math.floor(random() * 8);
  let budget: number;
  if (mode <= 1) budget = need;
  else if (mode === 2) budget = need - 1;
  else if (mode === 3) budget = need + 1;
  else if (mode === 4) {
    let cumulative = costs.used;
    const upTo = Math.floor(random() * (costs.steps.length + 1));
    for (let i = 0; i < upTo; i += 1) if (!costs.steps[i]!.shared) cumulative += costs.steps[i]!.bytes;
    budget = Math.max(costs.used, cumulative) + (random() < 0.5 ? 0 : -1);
  } else if (mode === 5) budget = need + Math.floor(random() * 3000);
  else if (mode === 6) budget = need - Math.floor(random() * 3000);
  else budget = costs.used + costs.outgoingNew + costs.final - 1;
  return Math.max(costs.used, budget, 0);
}

async function runScenario(s: Scenario) {
  const ledger = new RecordingLedger(s.budget);
  const objects = new Map<number, object>();
  const objectOf = (n: number) => {
    let object = objects.get(n);
    if (!object) {
      object = { n };
      objects.set(n, object);
    }
    return object;
  };
  for (const prior of s.priorLive) {
    for (let i = 0; i < prior.holders; i += 1) ledger.adopt(objectOf(prior.id), prior.bytes);
  }
  const pending = s.priorPending.map((prior) => {
    const reservation = ledger.reserve(prior.final, prior.peak);
    if (prior.cancel) reservation.cancel();
    return reservation;
  });
  ledger.attempts.length = 0;
  ledger.adoptCalls = 0;
  installLedger(ledger);
  install(s.ratio);
  const floor = stageFloor(s.width, s.height, s.ratio);
  judged.result = {
    kind: 'qualified',
    plan: {
      finalBytes: raster(s.width, s.height),
      rgba8FloorBytes: raster(s.width, s.height),
      peakExtraBytes: scratchOf(s),
      phases: [{ phase: 'surface-stage', bytes: floor + s.stageDelta }],
    },
  };
  world.rev = 1;
  world.gen = 1;
  world.refuse = s.outgoing?.refuse ? 'pending-work' : null;
  world.holdings = (s.outgoing?.holdings ?? []).map((hold) => ({
    identity: objectOf(hold.id),
    bytes: hold.bytes,
    byteClass: hold.byteClass,
    owner: hold.owner,
  }));
  world.strings = { ...(s.outgoing?.strings ?? { photo: 0, workspace: 0 }) };
  world.display = s.outgoing?.display ?? 0;
  const before = ledger.state();
  const beforeNames = ledger.entryNames();
  const beforeTotals = ledger.snapshot();
  const change = () => {
    const held = world.holdings as Holding[];
    switch (s.change) {
      case 'add':
        world.holdings = [...held, { identity: objectOf(9999), bytes: 8, byteClass: 'cpu', owner: 'photo' }];
        break;
      case 'bytes':
        if (held.length) world.holdings = [{ ...held[0]!, bytes: held[0]!.bytes + 1 }, ...held.slice(1)];
        else world.rev += 1;
        break;
      case 'rev':
        world.rev += 1;
        break;
      case 'display':
        world.display += 4;
        break;
      case 'refuse':
        world.refuse = 'pending-work';
        break;
      case 'strings':
        world.strings = { photo: world.strings.photo + 2, workspace: world.strings.workspace };
        break;
      case 'remove':
        if (held.length) world.holdings = held.slice(1);
        else world.rev += 1;
        break;
      case 'swap':
        if (held.length > 1) world.holdings = [...held].reverse();
        else world.rev += 1;
        break;
      default:
    }
  };
  let result: SecondPhotoAdmission | undefined;
  let thrown: unknown = null;
  try {
    result = await reserveSecondPhotoOpen(
      fileOf(s.width, s.height, { duringRead: change, rejects: s.rejectRead }),
      s.outgoing ? outgoingPhoto() : undefined
    );
  } catch (error) {
    thrown = error;
  }
  return { ledger, before, beforeNames, beforeTotals, result, thrown, objectOf, pending };
}

const SCENARIOS = Math.max(1, Number(process.env.SECOND_PHOTO_ADMISSION_MODEL_SCENARIOS ?? 2400));

describe('the second-photo admission against an independent ledger model', () => {
  it('agrees on admit or refuse, on the reason, and on the exact ledger afterwards, for seeded scenarios', async () => {
    const disagreements: string[] = [];
    const seen = new Set<string>();
    for (let seed = 1; seed <= SCENARIOS; seed += 1) {
      const s = scenarioFor(seed);
      s.budget = budgetFor(s);
      const causes = expectedCauses(s);
      const costs = costsOf(s);
      const run = await runScenario(s);
      try {
        if (run.thrown) {
          disagreements.push(`seed ${seed}: threw ${String(run.thrown)}`);
          continue;
        }
        const result = run.result!;
        seen.add(result.ok ? 'ok' : result.reason);
        if (result.ok !== (causes.size === 0)) {
          disagreements.push(
            `seed ${seed}: model ${[...causes].join('+') || 'ok'} real ${result.ok ? 'ok' : result.reason}`
          );
          continue;
        }
        if (!result.ok) {
          if (!causes.has(result.reason)) {
            disagreements.push(`seed ${seed}: ${result.reason} is not one of ${[...causes].join(',')}`);
          }
          if (run.ledger.state() !== run.before) disagreements.push(`seed ${seed}: the ledger changed on a refusal`);
          continue;
        }
        const after = run.ledger.snapshot();
        if (after.liveBytes !== run.beforeTotals.liveBytes + costs.outgoingNew) {
          disagreements.push(`seed ${seed}: live ${after.liveBytes}`);
        }
        if (after.unmaterializedBytes !== run.beforeTotals.unmaterializedBytes + costs.final) {
          disagreements.push(`seed ${seed}: unmaterialized ${after.unmaterializedBytes}`);
        }
        if (after.headroomBytes !== run.beforeTotals.headroomBytes + costs.scratch) {
          disagreements.push(`seed ${seed}: headroom ${after.headroomBytes}`);
        }
        run.ledger.assertConsistent();
        const wantNew = costs.steps
          .filter((step) => !step.shared)
          .map((step) => run.ledger.label(run.objectOf(step.id)));
        const gotNames = run.ledger.entryNames().filter((name) => !name.startsWith('outgoing-'));
        if (JSON.stringify(gotNames) !== JSON.stringify([...run.beforeNames, ...wantNew])) {
          disagreements.push(`seed ${seed}: entry order ${JSON.stringify(gotNames)}`);
        }
      } finally {
        giveEverythingBack(run.ledger, run.result, run.pending);
      }
    }
    expect(disagreements.slice(0, 20)).toEqual([]);
    // the generator reaches every outcome, or the agreement above says little
    for (const outcome of [
      'ok',
      'over-budget',
      'unqualified',
      'outgoing-unknown',
      'outgoing-changed',
      'size-mismatch',
    ]) {
      if (SCENARIOS >= 300) expect(seen.has(outcome), outcome).toBe(true);
    }
  }, 120_000);
});

/* ------------------------------------------------------------------ directed cases */
const STEPS = [100, 250, 40, 7, 6, 10, 64, 24, 100];
const TOTAL = STEPS.reduce((a, b) => a + b, 0);

function fixed(budget: number, prior = 0) {
  const ledger = new RecordingLedger(budget);
  if (prior) ledger.adopt({ prior: true }, prior);
  installLedger(ledger);
  install(1);
  judged.result = {
    kind: 'qualified',
    plan: {
      finalBytes: 24,
      rgba8FloorBytes: 24,
      peakExtraBytes: 100,
      phases: [{ phase: 'surface-stage', bytes: 124 }],
    },
  };
  const sizes = [100, 0, 250, 40, 7];
  world.holdings = sizes.map((bytes, i) => ({
    identity: { n: i },
    bytes,
    byteClass: 'cpu',
    owner: i === 3 ? 'workspace' : 'photo',
  }));
  world.strings = { photo: 6, workspace: 10 };
  world.display = 64;
  ledger.attempts.length = 0;
  return { ledger, outgoing: outgoingPhoto() };
}
const small = (options?: FileOptions) => fileOf(3, 2, options);

describe('the charge steps in order, with the budget one byte short at each', () => {
  it.each([0, 13])(
    'refuses at exactly the short step, admits an exact fit, and admits one byte of slack (prior %i)',
    async (prior) => {
      for (let k = 1; k <= STEPS.length; k += 1) {
        const prefix = STEPS.slice(0, k).reduce((a, b) => a + b, 0);
        const { ledger, outgoing } = fixed(prior + prefix - 1, prior);
        const before = ledger.state();
        const result = await reserveSecondPhotoOpen(small(), outgoing);
        expect(result.ok, `step ${k}`).toBe(false);
        if (!result.ok) expect(result.reason).toBe('over-budget');
        expect(ledger.state(), `step ${k}`).toBe(before);
        // steps 1 to 7 are adoptions: the short one is the last adoption attempted; 8 and 9 are the reservations
        expect(ledger.attempts.length, `step ${k}`).toBe(k <= 7 ? k : 7);
        retire();
      }
      const exact = fixed(prior + TOTAL, prior);
      const admitted = granted(await reserveSecondPhotoOpen(small(), exact.outgoing));
      const totals = exact.ledger.snapshot();
      expect(totals.availableBytes).toBe(0);
      expect(totals.liveBytes).toBe(prior + 100 + 250 + 40 + 7 + 6 + 74);
      expect(totals.unmaterializedBytes).toBe(24);
      expect(totals.headroomBytes).toBe(100);
      exact.ledger.assertConsistent();
      giveEverythingBack(exact.ledger, admitted);
      const slack = fixed(prior + TOTAL + 1, prior);
      const roomy = granted(await reserveSecondPhotoOpen(small(), slack.outgoing));
      expect(slack.ledger.snapshot().availableBytes).toBe(1);
      giveEverythingBack(slack.ledger, roomy);
    }
  );

  it('charges the photo strings, the workspace strings and the display canvases as the last three holdings', async () => {
    const { ledger, outgoing } = fixed(10_000);
    const admitted = granted(await reserveSecondPhotoOpen(small(), outgoing));
    expect(ledger.attempts).toEqual([
      'object-0 100 ok',
      'object-1 250 ok',
      'object-2 40 ok',
      'object-3 7 ok',
      'outgoing-photo:A:1:6 6 ok',
      'outgoing-workspace:10 10 ok',
      expect.stringMatching(/^outgoing-display:[0-9a-f-]{36}:64 64 ok$/),
    ]);
    expect(admitted.outgoing?.bytes).toEqual({ photo: 100 + 250 + 7 + 6, workspace: 40 + 74 });
    giveEverythingBack(ledger, admitted);
  });
});

describe('a failure part way restores the ledger', () => {
  it.each([0, 1, 2, 3, 4, 5, 6])(
    'a non-ledger error from adopt call %i leaves the ledger as it was and propagates',
    async (at) => {
      const { ledger, outgoing } = fixed(10_000);
      const before = ledger.state();
      ledger.failAdoptAt = at;
      ledger.adoptCalls = 0;
      await expect(reserveSecondPhotoOpen(small(), outgoing)).rejects.toThrow('injected adopt failure');
      expect(ledger.state()).toBe(before);
      ledger.assertConsistent();
    }
  );

  it.each([0, 1])('a non-ledger error from reservation call %i gives the whole charge back', async (failOn) => {
    const { ledger, outgoing } = fixed(10_000);
    const before = ledger.state();
    const real = ledger.tryReserve.bind(ledger);
    let calls = 0;
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...args) => {
      if (calls++ === failOn) throw new Error('reserve defect');
      return real(...args);
    });
    await expect(reserveSecondPhotoOpen(small(), outgoing)).rejects.toThrow('reserve defect');
    expect(ledger.state()).toBe(before);
  });

  it('a header read that rejects charges nothing', async () => {
    const { ledger, outgoing } = fixed(10_000);
    const before = ledger.state();
    const result = await reserveSecondPhotoOpen(small({ rejects: true }), outgoing);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('unqualified');
    expect(ledger.state()).toBe(before);
  });

  it('a second call after a refusal sees the unchanged ledger, and succeeds once room appears', async () => {
    const tight = fixed(TOTAL - 1);
    const before = tight.ledger.state();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await reserveSecondPhotoOpen(small(), tight.outgoing)).ok).toBe(false);
      expect(tight.ledger.state()).toBe(before);
    }
    retire();
    const room = fixed(TOTAL);
    const admitted = granted(await reserveSecondPhotoOpen(small(), room.outgoing));
    giveEverythingBack(room.ledger, admitted);
  });
});

describe('when the photo is counted and when it is charged', () => {
  it('counts once before the header read, charges nothing until the read ends, and recounts once after it', async () => {
    const { ledger, outgoing } = fixed(10_000);
    let walksAtRead = -1;
    let liveAtRead = -1;
    const admitted = granted(
      await reserveSecondPhotoOpen(
        small({
          duringRead: () => {
            walksAtRead = world.takes;
            liveAtRead = ledger.snapshot().liveBytes;
          },
        }),
        outgoing
      )
    );
    expect(walksAtRead).toBe(1);
    expect(liveAtRead).toBe(0);
    expect(world.currents).toBe(1);
    giveEverythingBack(ledger, admitted);
  });

  it('refuses a photo that is not the one picked before it reads any byte of the file', async () => {
    const { ledger } = fixed(10_000);
    const reads = { count: 0 };
    const result = await reserveSecondPhotoOpen(small({ reads }), outgoingPhoto({ documentRevision: 2 }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('outgoing-changed');
    expect(reads.count).toBe(0);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('refuses a revision that moved during the read even when the census cannot see it', async () => {
    const { ledger, outgoing } = fixed(10_000);
    world.blindStamp = true;
    const result = await reserveSecondPhotoOpen(
      small({
        duringRead: () => {
          world.rev += 1;
        },
      }),
      outgoing
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('outgoing-changed');
    expect(ledger.snapshot().liveBytes).toBe(0);
    expect(ledger.snapshot().unmaterializedBytes).toBe(0);
  });

  it('refuses a generation that moved during the read even when the census cannot see it', async () => {
    const { ledger, outgoing } = fixed(10_000);
    world.blindStamp = true;
    const result = await reserveSecondPhotoOpen(
      small({
        duringRead: () => {
          world.gen += 1;
        },
      }),
      outgoing
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('outgoing-changed');
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('two admissions interleaved at the header read run their blocks one after the other and share the open photo once', async () => {
    const tight = fixed(TOTAL + 10);
    const [first, second] = await Promise.all([
      reserveSecondPhotoOpen(small(), tight.outgoing),
      reserveSecondPhotoOpen(small(), tight.outgoing),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe('over-budget');
    expect(tight.ledger.holdersOfEveryEntry().every((holders) => holders === 1)).toBe(true);
    expect(tight.ledger.snapshot().liveBytes).toBe(100 + 250 + 40 + 7 + 6 + 74);
    giveEverythingBack(tight.ledger, first);

    const wide = fixed(TOTAL + 124 + 5);
    const [a, b] = (
      await Promise.all([
        reserveSecondPhotoOpen(small(), wide.outgoing),
        reserveSecondPhotoOpen(small(), wide.outgoing),
      ])
    ).map(granted);
    const totals = wide.ledger.snapshot();
    expect(totals.liveBytes).toBe(100 + 250 + 40 + 7 + 6 + 74);
    expect(totals.unmaterializedBytes).toBe(48);
    expect(totals.headroomBytes).toBe(200);
    // both admissions hold every entry but the display one, which the workspace holds once for both
    expect(wide.ledger.holdersOfEveryEntry().slice().sort()).toEqual([1, 2, 2, 2, 2, 2, 2]);
    a!.pending.fail();
    a!.scratch?.drained();
    expect(a!.outgoing?.rollback()).toBe(true);
    expect(wide.ledger.snapshot().liveBytes).toBe(100 + 250 + 40 + 7 + 6 + 74);
    b!.pending.fail();
    b!.scratch?.drained();
    expect(b!.outgoing?.rollback()).toBe(true);
    expect(wide.ledger.snapshot().liveBytes).toBe(0);
    expect(wide.ledger.entryNames()).toEqual([]);
    giveEverythingBack(wide.ledger, undefined);
  });
});

describe('giving the outgoing photo back', () => {
  it('refuses while the second photo is unsettled, then returns the exact earlier state, and again without effect', async () => {
    world.gen = 7;
    const { ledger } = fixed(10_000, 13);
    const before = ledger.state();
    const admitted = granted(await reserveSecondPhotoOpen(small(), outgoingPhoto()));
    expect(admitted.outgoing?.rollback()).toBe(false);
    admitted.pending.cancel();
    expect(admitted.outgoing?.rollback()).toBe(false);
    admitted.pending.drain();
    expect(admitted.outgoing?.rollback()).toBe(false);
    admitted.scratch?.drained();
    expect(admitted.outgoing?.rollback()).toBe(true);
    expect(ledger.state()).toBe(before);
    expect(admitted.outgoing?.rollback()).toBe(true);
    expect(ledger.state()).toBe(before);
  });

  it.each(['pending', 'cancelled'] as const)(
    'refuses while the decode is %s even once the scratch is back, and not after it settles',
    async (stage) => {
      const { ledger } = fixed(10_000, 13);
      const before = ledger.state();
      const admitted = granted(await reserveSecondPhotoOpen(small(), outgoingPhoto()));
      if (stage === 'cancelled') admitted.pending.cancel();
      admitted.scratch?.drained();
      expect(admitted.pending.state).toBe(stage);
      expect(admitted.outgoing?.rollback()).toBe(false);
      expect(ledger.snapshot().liveBytes).toBe(13 + 100 + 250 + 40 + 7 + 6 + 74);
      if (stage === 'pending') admitted.pending.fail();
      else admitted.pending.drain();
      expect(admitted.outgoing?.rollback()).toBe(true);
      expect(ledger.state()).toBe(before);
    }
  );

  it('ties the photo part to the document it was counted from, by identity and generation', async () => {
    world.gen = 7;
    const { ledger } = fixed(10_000);
    const admitted = granted(await reserveSecondPhotoOpen(small(), outgoingPhoto()));
    expect(world.attached).toHaveLength(1);
    expect(world.attached[0]!.id).toBe('A');
    expect(world.attached[0]!.generation).toBe(7);
    // the document's disposal returns the photo's part, not the workspace's
    admitted.pending.fail();
    admitted.scratch?.drained();
    world.attached[0]!.release();
    expect(ledger.snapshot().liveBytes).toBe(40 + 74);
    admitted.outgoing?.rollback();
    expect(ledger.snapshot().liveBytes).toBe(0);
    retire();
  });
});

/* ------------------------------------------------------------------ the keys of the two unnamed holdings */
function charged(ledger: RecordingLedger) {
  const observed = observeOutgoingPhoto(outgoingPhoto());
  if (!observed.ok) throw new Error(observed.reason);
  const charge = observed.charge(ledger);
  if (!charge.ok) throw new Error(charge.reason);
  return charge;
}

describe('the keys of the photo strings, the workspace strings and the display canvases', () => {
  it('counts the strings of two open documents of the same size twice, because the key names the document', () => {
    const ledger = new RecordingLedger(10_000);
    world.holdings = [];
    world.strings = { photo: 6, workspace: 0 };
    charged(ledger);
    world.doc = 'B';
    charged(ledger);
    expect(ledger.snapshot().liveBytes).toBe(12);
    expect(ledger.entryNames().sort()).toEqual(['outgoing-photo:A:1:6', 'outgoing-photo:B:1:6']);
  });

  it('shares the workspace strings of the same size and keeps one display entry whatever its size', () => {
    const ledger = new RecordingLedger(10_000);
    world.holdings = [];
    world.strings = { photo: 0, workspace: 10 };
    world.display = 64;
    const first = charged(ledger);
    const second = charged(ledger);
    expect(ledger.snapshot().liveBytes).toBe(74);
    world.display = 68;
    const third = charged(ledger);
    expect(ledger.snapshot().liveBytes).toBe(78);
    // the others still rely on the strings and the display entry
    expect(first.rollback()).toBe(true);
    expect(second.rollback()).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(78);
    expect(third.rollback()).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('does not adopt a holding of zero bytes, and leaves out an owner with nothing to charge', () => {
    const ledger = new RecordingLedger(10_000);
    world.holdings = [{ identity: { zero: true }, bytes: 0, byteClass: 'cpu', owner: 'photo' }];
    world.strings = { photo: 0, workspace: 0 };
    world.display = 0;
    const charge = charged(ledger);
    expect(ledger.attempts).toEqual([]);
    expect(charge.bytes).toEqual({ photo: 0, workspace: 0 });
  });
});

describe('releasing a charge when one holder will not let go', () => {
  class StubbornLedger extends RecordingLedger {
    readonly stubborn = new Set<string>();
    readonly released: string[] = [];
    override adopt(identity: AllocationIdentity, bytes: number): HolderCapability {
      const cap = super.adopt(identity, bytes);
      const name = this.label(identity);
      return Object.freeze({
        release: () => {
          this.released.push(name);
          if (this.stubborn.has(name)) throw new Error(`cannot release ${name}`);
          return cap.release();
        },
      }) as unknown as HolderCapability;
    }
  }

  function threeHoldings(ledger: StubbornLedger) {
    world.holdings = [100, 250, 40].map((bytes, i) => ({
      identity: { n: i },
      bytes,
      byteClass: 'cpu',
      owner: 'photo',
    }));
    world.strings = { photo: 0, workspace: 0 };
    world.display = 0;
    ledger.stubborn.add('object-1');
    return charged(ledger);
  }

  it('rethrows the first fault only after it has tried every other holder', () => {
    const ledger = new StubbornLedger(10_000);
    const charge = threeHoldings(ledger);
    expect(() => charge.releasePhoto()).toThrow('cannot release object-1');
    expect(ledger.released).toEqual(['object-0', 'object-1', 'object-2']);
    expect(ledger.snapshot().liveBytes).toBe(250);
  });

  it('gives back what was taken so far when a later holder is refused, and reports the refusal', () => {
    const ledger = new StubbornLedger(150);
    world.holdings = [100, 250].map((bytes, i) => ({ identity: { n: i }, bytes, byteClass: 'cpu', owner: 'photo' }));
    world.strings = { photo: 0, workspace: 0 };
    world.display = 0;
    const observed = observeOutgoingPhoto(outgoingPhoto());
    if (!observed.ok) throw new Error('observe');
    const refusal = observed.charge(ledger);
    expect(refusal.ok).toBe(false);
    if (!refusal.ok) expect(refusal.reason).toBe('over-budget');
    expect(ledger.snapshot().liveBytes).toBe(0);
    expect(ledger.entryNames()).toEqual([]);
  });
});

/* ------------------------------------------------------------------ the staged-surface floor */
const STAGE_SIZES: [number, number][] = [
  [1, 1],
  [4000, 3000],
  [4001, 3001],
  [1, 4000],
];

async function admitWith(
  width: number,
  height: number,
  ratio: number,
  phases: { phase: string; bytes: number }[],
  scratch: number,
  budget = 2 ** 52
) {
  const ledger = new RecordingLedger(budget);
  installLedger(ledger);
  install(ratio);
  judged.result = {
    kind: 'qualified',
    plan: {
      finalBytes: raster(width, height),
      rgba8FloorBytes: raster(width, height),
      peakExtraBytes: scratch,
      phases,
    },
  };
  let result: SecondPhotoAdmission | undefined;
  try {
    result = await reserveSecondPhotoOpen(fileOf(width, height));
    return result;
  } finally {
    giveEverythingBack(ledger, result);
  }
}

describe('the floor for the four staged canvases at each size and display ratio', () => {
  it.each(STAGE_SIZES)(
    'at %i x %i the floor is the raster plus four canvases of the rounded axes',
    async (width, height) => {
      for (const ratio of RATIOS) {
        const canvas = Math.round(width * ratio) * Math.round(height * ratio) * 4;
        const floor = raster(width, height) + 4 * canvas;
        const label = `${width}x${height}@${ratio}`;
        const scratch = floor - raster(width, height);
        expect(
          (await admitWith(width, height, ratio, [{ phase: 'surface-stage', bytes: floor }], scratch)).ok,
          label
        ).toBe(true);
        const short = await admitWith(width, height, ratio, [{ phase: 'surface-stage', bytes: floor - 1 }], scratch);
        expect(short.ok, `${label} stage short`).toBe(false);
        if (!short.ok) {
          expect(short.reason).toBe('unqualified');
          expect(short.message).toContain('four canvases');
        }
        expect(
          (await admitWith(width, height, ratio, [{ phase: 'surface-stage', bytes: floor }], scratch - 1)).ok,
          `${label} charge short`
        ).toBe(false);
        expect(
          (await admitWith(width, height, ratio, [{ phase: 'surface-stage', bytes: floor + 1 }], scratch + 1)).ok,
          `${label} above`
        ).toBe(true);
        expect(
          (
            await admitWith(
              width,
              height,
              ratio,
              [{ phase: 'surface-stage', bytes: raster(width, height) + 3 * canvas }],
              3 * canvas
            )
          ).ok,
          `${label} three canvases`
        ).toBe(false);
        expect(
          (
            await admitWith(
              width,
              height,
              ratio,
              [{ phase: 'surface-stage', bytes: raster(width, height) + 5 * canvas }],
              5 * canvas
            )
          ).ok,
          `${label} five canvases`
        ).toBe(true);
      }
    }
  );

  it('rounds each axis on its own: flooring, ceiling or rounding the product would each give another floor somewhere here', () => {
    const differs = { floor: 0, ceil: 0, product: 0 };
    for (const [width, height] of STAGE_SIZES) {
      for (const ratio of RATIOS) {
        const axes = (round: (x: number) => number) => round(width * ratio) * round(height * ratio) * 4;
        const rounded = axes(Math.round);
        if (axes(Math.floor) !== rounded) differs.floor += 1;
        if (axes(Math.ceil) !== rounded) differs.ceil += 1;
        if (Math.round(width * height * ratio * ratio) * 4 !== rounded) differs.product += 1;
      }
    }
    expect(differs.floor).toBeGreaterThan(0);
    expect(differs.ceil).toBeGreaterThan(0);
    expect(differs.product).toBeGreaterThan(0);
  });

  it('wants every surface-stage phase to hold the floor and at least one to exist', async () => {
    const floor = raster(3, 2) + 4 * (3 * 2 * 4);
    const bytes = (...values: number[]) => values.map((value) => ({ phase: 'surface-stage', bytes: value }));
    expect((await admitWith(3, 2, 1, bytes(floor, floor - 1), 100)).ok).toBe(false);
    expect((await admitWith(3, 2, 1, [{ phase: 'decode', bytes: floor * 10 }], 1000)).ok).toBe(false);
    expect((await admitWith(3, 2, 1, [{ phase: 'decode', bytes: 1 }, ...bytes(floor)], 100)).ok).toBe(true);
  });

  it('refuses a canvas product too large to count instead of throwing', async () => {
    const result = await admitWith(
      20_000_000,
      20_000_000,
      3,
      [{ phase: 'surface-stage', bytes: Number.MAX_SAFE_INTEGER }],
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(result.ok).toBe(false);
  });
});
