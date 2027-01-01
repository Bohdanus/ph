/**
 * Review addition for append admission (PEWORK-1443, used by PEWORK-1484 and PEWORK-1487): two edges the existing
 * tests leave open. The charge for an image element follows its natural size, not its layout size. A charge that is
 * kept after it was abandoned, or kept twice, gives no release and holds nothing.
 *
 * Goes in src/contexts/__tests__/ beside append-admission.ledger-model.test.tsx. No registration is needed: it is under
 * src/.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { admitAppendCopy, probeAppendCopy } from '../append-admission.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { pageView, type HeavyRelease } from '../open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';

function installLedger(budgetBytes: number) {
  const ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const held = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return { live: liveBytes, unmaterialized: unmaterializedBytes, headroom: headroomBytes };
};
const fakeBitmap = () =>
  ({ width: 2, height: 2, close: vi.fn() }) as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };

let owner: HeavyRelease | null = null;
const actualOwner = () => {
  owner = pageView().holdHeavy('append test command');
  if (!owner) throw new Error('test command not admitted');
  return owner;
};
afterEach(() => {
  owner?.();
  owner = null;
  expect(pageView().retryUnsettledMemory()).toBe(false);
  setExportMemoryPolicy(null);
});

describe('append admission: charge edges', () => {
  // An image element's layout size is not what the copy is made at.
  it('charges an image element at its natural size, twice while the copy is made', () => {
    const ledger = installLedger(32);
    const element = { width: 400, height: 300, naturalWidth: 2, naturalHeight: 2 };

    expect(probeAppendCopy(element as never)).toBeNull();
    const admission = admitAppendCopy(element as never, actualOwner());
    expect(admission?.ok).toBe(true);
    expect(held(ledger)).toEqual({ live: 0, unmaterialized: 16, headroom: 16 });
    if (admission?.ok) admission.charge.abandon();
    expect(held(ledger)).toEqual({ live: 0, unmaterialized: 0, headroom: 0 });

    // One byte short of twice the natural size is refused, whatever the layout size says.
    const tight = installLedger(31);
    expect(probeAppendCopy(element as never)?.code).toBe('over-memory-budget');
    expect(held(tight)).toEqual({ live: 0, unmaterialized: 0, headroom: 0 });
  });

  it('gives no release for a charge that was abandoned, and holds nothing for it', () => {
    const ledger = installLedger(64);
    const admission = admitAppendCopy({ width: 2, height: 2 }, actualOwner());
    if (!admission?.ok) throw new Error('expected an admission');
    admission.charge.abandon();
    const copy = fakeBitmap();

    expect(admission.charge.keep(copy)).toBeUndefined();
    expect(copy.close).not.toHaveBeenCalled();
    expect(held(ledger)).toEqual({ live: 0, unmaterialized: 0, headroom: 0 });
  });

  it('keeps once: a second keep gives no release, the first gives back the copy exactly once', () => {
    const ledger = installLedger(64);
    const admission = admitAppendCopy({ width: 2, height: 2 }, actualOwner());
    if (!admission?.ok) throw new Error('expected an admission');
    const copy = fakeBitmap();

    admission.charge.start();
    const release = admission.charge.keep(copy);
    expect(release).toBeTypeOf('function');
    expect(held(ledger)).toEqual({ live: 16, unmaterialized: 0, headroom: 0 });
    expect(admission.charge.keep(fakeBitmap())).toBeUndefined();
    expect(held(ledger)).toEqual({ live: 16, unmaterialized: 0, headroom: 0 });

    // Abandoning after the keep leaves the kept copy charged.
    admission.charge.abandon();
    expect(held(ledger)).toEqual({ live: 16, unmaterialized: 0, headroom: 0 });
    release?.();
    expect(copy.close).toHaveBeenCalledTimes(1);
    expect(held(ledger)).toEqual({ live: 0, unmaterialized: 0, headroom: 0 });
  });
});
