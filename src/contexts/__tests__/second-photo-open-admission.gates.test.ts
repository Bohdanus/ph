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
    profile: {},
    qualification: { claimsUpperBound, requiredPhases },
    receipts: [],
    devicePixelRatio: 1,
  }) as unknown as SecondPhotoDecodeEvidence;
/** The qualification is replaced here, so any identified runtime will do. */
const observeRuntime = () => ({}) as QualificationRuntime;
const install = (evidence: SecondPhotoDecodeEvidence) => installSecondPhotoDecodeEvidence(evidence, observeRuntime);
const qualified = (finalBytes: number) => ({
  kind: 'qualified',
  plan: { finalBytes, rgba8FloorBytes: 24, peakExtraBytes: 100 },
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
