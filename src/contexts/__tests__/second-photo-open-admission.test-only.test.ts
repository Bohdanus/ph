/**
 * PEWORK-1432: the browser harness's test-only profile. It opens small PNGs through the real gate in a development
 * build, and a production build (`import.meta.env.DEV` false) refuses it whatever else is set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  TEST_ONLY_MAX_AXIS,
  TEST_ONLY_MAX_ENCODED_BYTES,
  hasSecondPhotoOpenAdmission,
  installSecondPhotoDecodeEvidence,
  installTestOnlySecondPhotoProfile,
  isSecondPhotoOpenFeatureEnabled,
  reserveSecondPhotoOpen,
  type SecondPhotoAdmission,
  type SecondPhotoDecodeEvidence,
  type TestOnlySecondPhotoProfile,
} from '../second-photo-open-admission.ts';

/** The signature and IHDR of a 3x2 RGBA PNG: all that is read before the reservation. */
const header = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0, 157, 116, 102,
  26,
]);
const file = (size = header.length, read = async () => header.slice().buffer) =>
  ({ name: 'b.png', size, slice: () => ({ arrayBuffer: read }) }) as unknown as File;

/** The 3x2 raster, 24 bytes, and the four 3x2 canvases staged for it, 96 bytes. */
const RASTER = 24;
const STAGED = 96;
const BUDGET = 1024;
const profile = (changes: Partial<TestOnlySecondPhotoProfile> = {}): TestOnlySecondPhotoProfile => ({
  kind: 'test-only',
  maxWidth: 3,
  maxHeight: 2,
  maxEncodedBytes: header.length,
  ...changes,
});

let ledger: WorkspaceMemoryLedger;
/** Given back after each test: a ledger with something held cannot be replaced. */
let held: Extract<SecondPhotoAdmission, { ok: true }>[] = [];
const release = () => {
  for (const { pending, scratch } of held) {
    pending.fail();
    scratch?.drained();
  }
  held = [];
};
const useLedger = (budget: number) => {
  ledger = new WorkspaceMemoryLedger(budget);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
};

async function grant() {
  const result = await reserveSecondPhotoOpen(file());
  if (!result.ok) throw new Error(result.message);
  held.push(result);
  return result;
}

async function refusal(of = file()) {
  const available = ledger.snapshot().availableBytes;
  const result = await reserveSecondPhotoOpen(of);
  expect(ledger.snapshot()).toMatchObject({ availableBytes: available, openReservations: 0 });
  if (result.ok) throw new Error('expected a refusal');
  return result;
}

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'false');
  vi.stubGlobal('devicePixelRatio', 1);
  useLedger(BUDGET);
});
afterEach(() => {
  release();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  installTestOnlySecondPhotoProfile(null);
  installSecondPhotoDecodeEvidence(null);
  setExportMemoryPolicy(null);
});

describe('the test-only second-photo profile in a development build', () => {
  it('opens the route without the feature flag and charges the raster and the staged canvases', async () => {
    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    expect(installTestOnlySecondPhotoProfile(profile())).toBe(true);
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(true);
    expect(hasSecondPhotoOpenAdmission()).toBe(true);

    const granted = await grant();
    expect(granted.scratch?.bytes).toBe(STAGED);
    expect(ledger.snapshot().availableBytes).toBe(BUDGET - RASTER - STAGED);
    expect(granted.isCurrent()).toBe(true);

    release();
    expect(ledger.snapshot()).toMatchObject({ availableBytes: BUDGET, openReservations: 0 });
  });

  it('charges the staged canvases at the display ratio, and stops being current when the ratio changes', async () => {
    vi.stubGlobal('devicePixelRatio', 2);
    installTestOnlySecondPhotoProfile(profile());

    const granted = await grant();

    expect(granted.scratch?.bytes).toBe(STAGED * 4);
    vi.stubGlobal('devicePixelRatio', 1);
    expect(granted.isCurrent()).toBe(false);
  });

  it.each([
    // Each axis is rounded on its own: 3 x 2 at 1.1 stays 3 x 2, and at 1.25 becomes 4 x 3.
    [1.1, STAGED],
    [1.25, 4 * 4 * 3 * 4],
  ])('rounds each staged axis at a display ratio of %s', async (ratio, scratch) => {
    vi.stubGlobal('devicePixelRatio', ratio);
    installTestOnlySecondPhotoProfile(profile());

    expect((await grant()).scratch?.bytes).toBe(scratch);
  });

  it.each([
    ['removed', null],
    ['replaced by an equal one', profile()],
  ])('stops a grant being current once the profile is %s', async (_, next) => {
    installTestOnlySecondPhotoProfile(profile());
    const granted = await grant();

    installTestOnlySecondPhotoProfile(next);

    expect(granted.isCurrent()).toBe(false);
  });

  it('covers a decoded size by both of its axes, so a quarter turn outside the bounds is not covered', async () => {
    installTestOnlySecondPhotoProfile(profile());

    const granted = await grant();

    expect(granted.qualifiesDecoded(3, 2)).toBe(true);
    expect(granted.qualifiesDecoded(2, 3)).toBe(false);
  });

  it.each([
    ['a wider file', profile({ maxWidth: 2 })],
    ['a taller file', profile({ maxHeight: 1 })],
    ['a longer file', profile({ maxEncodedBytes: header.length - 1 })],
  ])('refuses %s than the profile states, holding nothing', async (_, narrow) => {
    installTestOnlySecondPhotoProfile(narrow);

    await expect(refusal()).resolves.toMatchObject({
      reason: 'unqualified',
      message: 'Second-photo opening is disabled: the test-only profile does not cover this file.',
    });
  });

  it('is refused by the shared ledger when the raster and canvases do not fit', async () => {
    useLedger(RASTER + STAGED - 1);
    installTestOnlySecondPhotoProfile(profile());

    await expect(refusal()).resolves.toMatchObject({ reason: 'over-budget' });
  });

  it.each([
    ['nothing', null],
    ['another kind', { ...profile(), kind: 'reviewed' }],
    ['no width', profile({ maxWidth: 0 })],
    ['a fraction of a pixel', profile({ maxHeight: 1.5 })],
    ['too wide an axis', profile({ maxWidth: TEST_ONLY_MAX_AXIS + 1 })],
    ['too tall an axis', profile({ maxHeight: TEST_ONLY_MAX_AXIS + 1 })],
    ['too long a file', profile({ maxEncodedBytes: TEST_ONLY_MAX_ENCODED_BYTES + 1 })],
  ])('does not install a profile that states %s, and removes the one before it', (_, bad) => {
    installTestOnlySecondPhotoProfile(profile());

    expect(installTestOnlySecondPhotoProfile(bad as TestOnlySecondPhotoProfile | null)).toBe(false);
    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    expect(isSecondPhotoOpenFeatureEnabled()).toBe(false);
  });

  it('installs a profile stating the largest bounds', () => {
    const largest = profile({
      maxWidth: TEST_ONLY_MAX_AXIS,
      maxHeight: TEST_ONLY_MAX_AXIS,
      maxEncodedBytes: TEST_ONLY_MAX_ENCODED_BYTES,
    });

    expect(installTestOnlySecondPhotoProfile(largest)).toBe(true);
  });

  it('yields to reviewed evidence when the flag is on, and serves alone when it is off', async () => {
    installSecondPhotoDecodeEvidence({ profile: { devicePixelRatio: 1 } } as unknown as SecondPhotoDecodeEvidence);
    installTestOnlySecondPhotoProfile(profile());
    await grant();
    release();

    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
    useLedger(BUDGET);

    // The reviewed path has no runtime observer here, so it refuses; the harness profile is not a way round it.
    await expect(refusal()).resolves.toMatchObject({ message: expect.stringContaining('browser runtime is unknown') });
  });

  it('refuses a request whose profile was removed while the header was read', async () => {
    installTestOnlySecondPhotoProfile(profile());
    const read = async () => {
      installTestOnlySecondPhotoProfile(null);
      return header.slice().buffer;
    };

    await expect(refusal(file(header.length, read))).resolves.toMatchObject({ reason: 'unqualified' });
  });
});

describe('the test-only second-photo profile in a production build', () => {
  it('cannot be installed, with the feature flag on', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');

    expect(installTestOnlySecondPhotoProfile(profile())).toBe(false);

    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    await expect(refusal()).resolves.toMatchObject({ reason: 'unqualified' });
  });

  it('ignores a profile installed before the build stopped being a development one', async () => {
    installTestOnlySecondPhotoProfile(profile());
    vi.stubEnv('DEV', false);

    expect(isSecondPhotoOpenFeatureEnabled()).toBe(false);
    expect(hasSecondPhotoOpenAdmission()).toBe(false);
    await expect(refusal()).resolves.toMatchObject({ reason: 'unqualified' });
  });
});
