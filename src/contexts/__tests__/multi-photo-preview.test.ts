/**
 * PEWORK-2045: the opt-in preview of multi-photo mode.
 *
 * Fails if: a build without the flag, or a production build with it, installs a budget or admits a photo; the preview's
 * policy passes for a measured one; a second install replaces the ledger or any policy already in force; a small or
 * unreported memory gets a budget on its own; or a photo, opened or new, past the preview's limits is admitted or charged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { exportMemoryCoverage, getExportMemoryPolicy, setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  PREVIEW_MAX_AXIS,
  PREVIEW_MAX_ENCODED_BYTES,
  installMultiPhotoPreview,
  isMultiPhotoPreview,
  multiPhotoPreviewNotice,
  previewMemoryBudget,
} from '../multi-photo-preview.ts';
import {
  hasSecondPhotoOpenAdmission,
  isSecondPhotoOpenFeatureEnabled,
  reserveBlankPhoto,
  reserveSecondPhotoOpen,
} from '../second-photo-open-admission.ts';
import type { OutgoingPhoto } from '../outgoing-photo-admission.ts';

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

/** Reading anything of it fails the test: a refusal of the size alone never looks at the open photo. */
const untouchedPhoto = new Proxy({} as OutgoingPhoto, {
  get: (_, key) => {
    throw new Error(`the open photo was read (${String(key)}) for a size that is refused outright`);
  },
});

const reviewedPolicy = () => ({
  ledger: new WorkspaceMemoryLedger(GIB),
  canvasCopies: 2,
  encoderCopies: 1,
  qualified: true,
});

describe('the multi-photo preview switch', () => {
  it('does nothing without its flag', async () => {
    installMultiPhotoPreview();

    expect(getExportMemoryPolicy()).toBeNull();
    expect(multiPhotoPreviewNotice()).toBeNull();
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(false);
    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    expect(await reserveSecondPhotoOpen(pngFile(4, 4))).toMatchObject({ ok: false, reason: 'unqualified' });
  });

  it('does nothing in a production build, whatever the flag says', () => {
    vi.stubEnv('DEV', false);

    switchOn();

    expect(getExportMemoryPolicy()).toBeNull();
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(false);
    expect(hasSecondPhotoOpenAdmission()).toBe(false);
  });

  it('installs estimates that never pass for a measured profile', () => {
    switchOn();

    const policy = getExportMemoryPolicy()!;
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(true);
    expect(hasSecondPhotoOpenAdmission()).toBe(true);
    expect(policy.ledger.snapshot().availableBytes).toBe(2 * GIB);
    expect(policy.estimatedPreview).toBe(true);
    expect(policy.qualified).toBeUndefined();
    expect(exportMemoryCoverage(policy)).toMatchObject({ active: true, estimated: true });
    expect(multiPhotoPreviewNotice()).toMatch(/estimates.*no recovery copy/);
    expect(() => setExportMemoryPolicy({ ...policy, qualified: true })).toThrow('not a qualified profile');
  });

  it('keeps the same ledger and what is charged to it when installed again', async () => {
    switchOn();
    const policy = getExportMemoryPolicy()!;
    const grant = await reserveSecondPhotoOpen(pngFile(100, 100));
    if (!grant.ok) throw new Error(grant.message);
    const available = policy.ledger.snapshot().availableBytes;

    installMultiPhotoPreview();

    expect(getExportMemoryPolicy()).toBe(policy);
    expect(policy.ledger.snapshot().availableBytes).toBe(available);
    grant.pending.fail();
    grant.scratch?.drained();
  });

  it('leaves a reviewed policy in force and stays off beside it', () => {
    setExportMemoryPolicy(reviewedPolicy());
    const reviewed = getExportMemoryPolicy();

    switchOn();

    expect(getExportMemoryPolicy()).toBe(reviewed);
    expect(isMultiPhotoPreview()).toBe(false);
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(false);
    expect(exportMemoryCoverage(reviewed)).not.toHaveProperty('estimated');
  });

  it('takes a budget only where the memory is known to be enough, or the developer sets one', () => {
    expect(previewMemoryBudget(8)).toEqual({ bytes: 2 * GIB });
    expect(previewMemoryBudget(4)).toEqual({ bytes: GIB });
    for (const small of [0.25, 0.5, 1, 2]) {
      expect(previewMemoryBudget(small).bytes).toBeNull();
      expect(previewMemoryBudget(small, '1024').bytes).toBeNull();
    }
    expect(previewMemoryBudget(undefined).bytes).toBeNull();
    expect(previewMemoryBudget(undefined, '1024')).toEqual({ bytes: GIB });
    for (const bad of ['255', '4097', '1.5', 'plenty']) expect(previewMemoryBudget(8, bad).bytes).toBeNull();
  });

  it.each([1, undefined])('stays off, and says so, on a browser that reports %s GB of memory', (memory) => {
    vi.stubEnv('VITE_MULTI_PHOTO_PREVIEW', 'true');
    vi.stubGlobal('navigator', { deviceMemory: memory });

    installMultiPhotoPreview();

    expect(getExportMemoryPolicy()).toBeNull();
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(false);
    expect(multiPhotoPreviewNotice()).toMatch(/^Multi-photo preview is off: /);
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
    ['over 25 megapixels', pngFile(6000, 4500)],
    ['too large a file', pngFile(4, 4, PREVIEW_MAX_ENCODED_BYTES + 1)],
  ])('refuses a photo that is %s, taking nothing', async (_, file) => {
    switchOn();

    const refusal = await reserveSecondPhotoOpen(file);

    expect(refusal).toMatchObject({ ok: false, reason: 'unqualified' });
    expect(getExportMemoryPolicy()!.ledger.snapshot().availableBytes).toBe(2 * GIB);
  });

  it.each([
    [PREVIEW_MAX_AXIS + 1, 4],
    [4, PREVIEW_MAX_AXIS + 1],
    [6000, 4500],
    [0, 4],
    [4.5, 4],
    [Number.POSITIVE_INFINITY, 4],
  ])('refuses a new %s by %s image before the open photo is counted', (width, height) => {
    switchOn();

    const refusal = reserveBlankPhoto({ width, height }, untouchedPhoto);

    expect(refusal).toMatchObject({ ok: false, reason: 'unqualified', message: expect.stringContaining('preview') });
    expect(getExportMemoryPolicy()!.ledger.snapshot().availableBytes).toBe(2 * GIB);
  });
});
