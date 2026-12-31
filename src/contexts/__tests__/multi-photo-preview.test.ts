/**
 * PEWORK-2045: the opt-in preview of multi-photo mode.
 *
 * Fails if: a build without the flag installs a budget or admits a photo; the flag does not install the budget; a photo
 * inside the preview's limits is refused or charged less than its staged canvases, decoded raster and file; or one
 * outside them is admitted.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { getExportMemoryPolicy, setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  PREVIEW_MAX_AXIS,
  PREVIEW_MAX_ENCODED_BYTES,
  installMultiPhotoPreview,
  previewMemoryBudget,
} from '../multi-photo-preview.ts';
import {
  hasSecondPhotoOpenAdmission,
  isSecondPhotoOpenFeatureEnabled,
  reserveSecondPhotoOpen,
} from '../second-photo-open-admission.ts';

const GIB = 1024 ** 3;

function pngFile(width: number, height: number, size = 1000): File {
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
  return { name: 'b.png', size, slice: () => ({ arrayBuffer: async () => bytes.slice().buffer }) } as unknown as File;
}

function switchOn(deviceMemory: number | undefined = 8): void {
  vi.stubEnv('VITE_MULTI_PHOTO_PREVIEW', 'true');
  vi.stubGlobal('devicePixelRatio', 2);
  vi.stubGlobal('navigator', { deviceMemory });
  installMultiPhotoPreview();
}

afterEach(() => {
  setExportMemoryPolicy(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the multi-photo preview switch', () => {
  it('does nothing without its flag', async () => {
    installMultiPhotoPreview();

    expect(getExportMemoryPolicy()).toBeNull();
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(false);
    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    expect(await reserveSecondPhotoOpen(pngFile(4, 4))).toMatchObject({ ok: false, reason: 'unqualified' });
  });

  it('installs the budget for the memory the browser reports', () => {
    expect(previewMemoryBudget(8)).toBe(2 * GIB);
    expect(previewMemoryBudget(4)).toBe(GIB);
    expect(previewMemoryBudget(undefined)).toBe(GIB);

    switchOn();

    expect(isSecondPhotoOpenFeatureEnabled()).toBe(true);
    expect(hasSecondPhotoOpenAdmission()).toBe(true);
    expect(getExportMemoryPolicy()!.ledger.snapshot().availableBytes).toBe(2 * GIB);
  });

  it('charges a photo for its raster, the staged canvases, the decoded image and the file', async () => {
    switchOn();
    const ledger = getExportMemoryPolicy()!.ledger;

    const grant = await reserveSecondPhotoOpen(pngFile(2000, 1500, 5_000));

    if (!grant.ok) throw new Error(grant.message);
    const raster = 2000 * 1500 * 4;
    const stagedAtRatioTwo = 4000 * 3000 * 4 * 4;
    expect(2 * GIB - ledger.snapshot().availableBytes).toBe(raster + stagedAtRatioTwo + raster + 5_000);
    grant.pending.fail();
    grant.scratch?.drained();
    expect(ledger.snapshot().availableBytes).toBe(2 * GIB);
  });

  it.each([
    ['too wide', pngFile(PREVIEW_MAX_AXIS + 1, 4)],
    ['too tall', pngFile(4, PREVIEW_MAX_AXIS + 1)],
    ['too large a file', pngFile(4, 4, PREVIEW_MAX_ENCODED_BYTES + 1)],
  ])('refuses a photo that is %s, taking nothing', async (_, file) => {
    switchOn();

    const refusal = await reserveSecondPhotoOpen(file);

    expect(refusal).toMatchObject({ ok: false, reason: 'unqualified' });
    expect(getExportMemoryPolicy()!.ledger.snapshot().availableBytes).toBe(2 * GIB);
  });
});
