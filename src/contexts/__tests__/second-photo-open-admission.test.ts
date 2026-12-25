import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  hasSecondPhotoOpenAdmission,
  installSecondPhotoDecodeEvidence,
  reserveSecondPhotoOpen,
} from '../second-photo-open-admission.ts';
import type { SecondPhotoDecodeEvidence } from '../second-photo-open-admission.ts';

const evidence = {
  profile: {},
  qualification: {},
  receipts: [],
  devicePixelRatio: 1,
} as unknown as SecondPhotoDecodeEvidence;

function enableTestGate(ledger: WorkspaceMemoryLedger) {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  installSecondPhotoDecodeEvidence(evidence);
}

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'false');
});

afterEach(() => {
  installSecondPhotoDecodeEvidence(null);
  setExportMemoryPolicy(null);
  vi.unstubAllEnvs();
});

describe('second-photo admission gate', () => {
  it('stays unavailable without a reviewed profile and active ledger', async () => {
    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    const result = await reserveSecondPhotoOpen(new File(['not a png'], 'photo.png', { type: 'image/png' }));
    expect(result).toMatchObject({ ok: false, reason: 'unqualified' });
  });

  it('does not open from the feature flag alone when reviewed evidence is absent', async () => {
    const ledger = new WorkspaceMemoryLedger(1024);
    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    const slice = vi.fn(() => ({ arrayBuffer: vi.fn(async () => new ArrayBuffer(33)) }));
    const file = { name: 'photo.png', size: 33, slice } as unknown as File;

    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    await expect(reserveSecondPhotoOpen(file)).resolves.toMatchObject({ ok: false, reason: 'unqualified' });
    expect(slice).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({ availableBytes: 1024, openReservations: 0 });
  });

  it('turns a short or non-PNG header into one refusal without reserving bytes', async () => {
    const ledger = new WorkspaceMemoryLedger(1024);
    enableTestGate(ledger);
    const result = await reserveSecondPhotoOpen(new File(['not a png'], 'photo.png', { type: 'image/png' }));
    expect(result).toMatchObject({ ok: false, reason: 'unsupported-format' });
    expect(ledger.snapshot().availableBytes).toBe(1024);
  });

  it('reports a header read failure without reserving bytes', async () => {
    const ledger = new WorkspaceMemoryLedger(1024);
    enableTestGate(ledger);
    const file = {
      name: 'unreadable.png',
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error('read failed')) }),
    } as unknown as File;
    await expect(reserveSecondPhotoOpen(file)).resolves.toMatchObject({ ok: false, reason: 'unqualified' });
    expect(ledger.snapshot().availableBytes).toBe(1024);
  });

  it('refuses if the reviewed evidence changes while the bounded header read is pending', async () => {
    const ledger = new WorkspaceMemoryLedger(1024);
    enableTestGate(ledger);
    let resolve!: (buffer: ArrayBuffer) => void;
    const file = {
      name: 'photo.png',
      size: 33,
      slice: () => ({
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((done) => {
            resolve = done;
          }),
      }),
    } as unknown as File;
    const result = reserveSecondPhotoOpen(file);
    installSecondPhotoDecodeEvidence(null);
    resolve(new ArrayBuffer(33));
    await expect(result).resolves.toMatchObject({ ok: false, reason: 'unqualified' });
    expect(ledger.snapshot().availableBytes).toBe(1024);
  });
});
