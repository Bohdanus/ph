/**
 * PEWORK-628: each condition between a qualified decode plan and a reservation. The qualification judgement itself is
 * replaced; it has its own suite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const judged = vi.hoisted(() => ({ result: null as unknown }));
vi.mock('../../engine/memory/decode-profile-qualification.ts', () => ({
  qualifyDecodePlan: () => judged.result,
}));

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { makeSyntheticPng } from '../../engine/memory/decoder-qualification-fixture.ts';
import type { QualificationRuntime } from '../../engine/memory/decode-profile-qualification.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  installSecondPhotoDecodeEvidence,
  reserveSecondPhotoOpen,
  type SecondPhotoDecodeEvidence,
} from '../second-photo-open-admission.ts';

const PHASES = ['surface-stage', 'document-publication', 'retained-workspace'];
const evidenceWith = (claimsUpperBound: boolean, requiredPhases: string[]) =>
  ({
    profile: { devicePixelRatio: 1 },
    qualification: { claimsUpperBound, requiredPhases },
    receipts: [],
  }) as unknown as SecondPhotoDecodeEvidence;
/** The qualification is replaced here, so any identified runtime will do. */
const observeRuntime = () => ({}) as QualificationRuntime;
const install = (evidence: SecondPhotoDecodeEvidence) => installSecondPhotoDecodeEvidence(evidence, observeRuntime);
/** By default the surface stage covers the 3 x 2 raster and the four 3 x 2 canvases staged for it, 120 bytes. */
const qualified = (finalBytes: number, peakExtraBytes = 100, stage = finalBytes + peakExtraBytes) => ({
  kind: 'qualified',
  plan: {
    finalBytes,
    rgba8FloorBytes: 24,
    peakExtraBytes,
    phases: [{ phase: 'surface-stage', bytes: stage }],
  },
});

/** The signature and IHDR of a 3x2 RGBA PNG: all that is read before the reservation. */
const header = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0, 157, 116, 102,
  26,
]);
const file = () =>
  ({
    name: 'b.png',
    size: header.length,
    slice: () => ({ arrayBuffer: async () => header.slice().buffer }),
  }) as unknown as File;

let ledger: WorkspaceMemoryLedger;
const policy = (target: WorkspaceMemoryLedger) => ({
  ledger: target,
  canvasCopies: 1,
  encoderCopies: 0,
  qualified: true,
});

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
  ledger = new WorkspaceMemoryLedger(1024);
  setExportMemoryPolicy(policy(ledger));
  install(evidenceWith(true, PHASES));
  judged.result = qualified(24);
});
afterEach(() => {
  installSecondPhotoDecodeEvidence(null);
  setExportMemoryPolicy(null);
  vi.unstubAllEnvs();
});

async function refusal() {
  const result = await reserveSecondPhotoOpen(file());
  expect(ledger.snapshot().availableBytes).toBe(1024);
  if (result.ok) throw new Error('expected a refusal');
  return result.message;
}

describe('second-photo admission of a qualified plan', () => {
  it('reserves the raster, and the decoder headroom as scratch that outlives the open', async () => {
    const result = await reserveSecondPhotoOpen(file());
    if (!result.ok) throw new Error(result.message);
    expect(result).toMatchObject({ width: 3, height: 2 });
    expect(ledger.snapshot().availableBytes).toBe(1024 - 124);
    result.pending.fail();
    expect(ledger.snapshot().availableBytes).toBe(1024 - 100);
    result.scratch?.drained();
    expect(ledger.snapshot().availableBytes).toBe(1024);
  });

  it('reads and reserves nothing with the feature flag off, even with evidence and a ledger', async () => {
    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'false');
    const slice = vi.fn();
    const result = await reserveSecondPhotoOpen({ name: 'b.png', size: 33, slice } as unknown as File);
    expect(result).toMatchObject({ ok: false, reason: 'unqualified' });
    expect(slice).not.toHaveBeenCalled();
    expect(ledger.snapshot().availableBytes).toBe(1024);
  });

  it('refuses a plan the evidence does not qualify', async () => {
    judged.result = { kind: 'unqualified', detail: 'no receipt' };
    expect(await refusal()).toContain('no receipt');
  });

  it('refuses a profile that claims no upper bound', async () => {
    install(evidenceWith(false, PHASES));
    expect(await refusal()).toContain('upper bound');
  });

  it.each(PHASES)('refuses a profile that did not measure %s', async (missing) => {
    install(
      evidenceWith(
        true,
        PHASES.filter((phase) => phase !== missing)
      )
    );
    expect(await refusal()).toContain('does not cover');
  });

  it('refuses a plan that retains more than the raster', async () => {
    judged.result = qualified(48);
    expect(await refusal()).toContain('RGBA8');
  });

  it.each([
    ['the flag is turned off', () => vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'false')],
    ['the evidence is replaced', () => install(evidenceWith(true, PHASES))],
    ['the ledger is replaced', () => setExportMemoryPolicy(policy(new WorkspaceMemoryLedger(1024)))],
  ])('stops being current when %s', async (_when, change) => {
    const result = await reserveSecondPhotoOpen(file());
    if (!result.ok) throw new Error(result.message);
    expect(result.isCurrent()).toBe(true);
    // A ledger can only be replaced once nothing is charged to it.
    result.pending.fail();
    result.scratch?.drained();
    change();
    expect(result.isCurrent()).toBe(false);
  });
});

/**
 * The floor under the charge: the decoded raster plus four canvases whose axes are rounded one by one. The canvas sizes
 * are written out by hand, not computed the way the gate computes them.
 */
describe('second-photo admission floor for the staged canvases', () => {
  const ROWS = [
    { width: 3, height: 3, ratio: 1, canvas: [3, 3] },
    { width: 3, height: 3, ratio: 1.5, canvas: [5, 5] },
    { width: 5, height: 7, ratio: 1.25, canvas: [6, 9] },
    { width: 3, height: 3, ratio: 2.5, canvas: [8, 8] },
    { width: 7, height: 5, ratio: 1.75, canvas: [12, 9] },
    { width: 1, height: 1, ratio: 1.5, canvas: [2, 2] },
    { width: 101, height: 33, ratio: 1.1, canvas: [111, 36] },
  ] as const;

  /** Gives back what the previous grant holds: a ledger that is charged cannot be replaced. */
  let giveBack = () => undefined as void;

  async function open(width: number, height: number, ratio: number, budget = 1_000_000) {
    giveBack();
    giveBack = () => undefined;
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: ratio });
    ledger = new WorkspaceMemoryLedger(budget);
    setExportMemoryPolicy(null);
    setExportMemoryPolicy(policy(ledger));
    install({
      profile: { devicePixelRatio: ratio },
      qualification: { claimsUpperBound: true, requiredPhases: PHASES },
      receipts: [],
    } as unknown as SecondPhotoDecodeEvidence);
    const png = makeSyntheticPng({ width, height, pattern: 'flat' }).bytes;
    const result = await reserveSecondPhotoOpen({
      name: 'b.png',
      size: png.length,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => png.slice(start, end).buffer }),
    } as unknown as File);
    if (result.ok) {
      giveBack = () => {
        result.pending.fail();
        result.scratch?.drained();
      };
    }
    return result;
  }

  afterEach(() => {
    giveBack();
    giveBack = () => undefined;
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: 1 });
  });

  it.each(ROWS)('at $ratio, $width x $height', async ({ width, height, ratio, canvas }) => {
    const retained = width * height * 4;
    const floor = canvas[0] * canvas[1] * 4 * 4;

    const sized = (...args: Parameters<typeof qualified>) => {
      const sound = qualified(...args);
      return { ...sound, plan: { ...sound.plan, rgba8FloorBytes: retained } };
    };

    judged.result = sized(retained, floor);
    const exact = await open(width, height, ratio, retained + floor);
    expect(exact).toMatchObject({ ok: true });
    expect(ledger.snapshot().availableBytes).toBe(0);

    // One byte less of budget, of measured stage, or of charged scratch.
    const over = await open(width, height, ratio, retained + floor - 1);
    expect(over).toMatchObject({ ok: false, reason: 'over-budget' });
    expect(ledger.snapshot().availableBytes).toBe(retained + floor - 1);
    for (const plan of [
      sized(retained, floor - 1),
      sized(retained, floor, retained + floor - 1),
      sized(retained, floor - 1, retained + floor),
    ]) {
      judged.result = plan;
      const refused = await open(width, height, ratio);
      expect(refused).toMatchObject({ ok: false, reason: 'unqualified' });
      expect(ledger.snapshot().availableBytes).toBe(1_000_000);
    }
  });

  it.each([
    ['has no surface stage', { phases: [{ phase: 'decode', bytes: 1000 }] }],
    ['has one surface stage too small', { phases: [124, 119].map((bytes) => ({ phase: 'surface-stage', bytes })) }],
    ['states a stage that is not a number', { phases: [{ phase: 'surface-stage', bytes: Number.NaN }] }],
    ['states scratch that is not a number', { peakExtraBytes: Number.NaN }],
    ['states a charge past the safe integers', { peakExtraBytes: Number.MAX_SAFE_INTEGER }],
  ])('refuses a plan that %s', async (_label, broken) => {
    const sound = qualified(24, 100);
    judged.result = { ...sound, plan: { ...sound.plan, ...broken } };

    expect(await refusal()).toContain('four canvases');
  });

  it('refuses a ratio at which the canvases cannot be counted', async () => {
    judged.result = qualified(24, 100);

    const result = await open(3, 2, 1e300);

    expect(result).toMatchObject({ ok: false, reason: 'unqualified' });
    expect(ledger.snapshot().availableBytes).toBe(1_000_000);
  });
});
