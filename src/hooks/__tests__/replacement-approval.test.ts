import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReplacementApproval } from '../../contexts/UnsavedChangesContext.tsx';
import { applyApprovedReplacement } from '../replacement-approval.ts';

// PEWORK-1650: the point of no return of a replacement the user agreed to before a dialog. The approval is the real shape
// (`isCurrent` synchronous, `renew` asks again) with a controllable content; the import revision is the module's own.
const revision = vi.hoisted(() => ({ current: 0 }));
vi.mock('../useApp.ts', () => ({ documentImportRevision: () => revision.current }));

function approval(script: { current: boolean[]; renew: boolean[] }): ReplacementApproval & {
  isCurrent: ReturnType<typeof vi.fn>;
  renew: ReturnType<typeof vi.fn>;
} {
  return {
    isCurrent: vi.fn(() => script.current.shift() ?? true),
    renew: vi.fn(async () => script.renew.shift() ?? true),
  };
}

beforeEach(() => {
  revision.current = 4;
});

describe('applyApprovedReplacement', () => {
  it('applies at once, asking nothing, when the approval still holds', async () => {
    const yes = approval({ current: [true], renew: [] });
    const apply = vi.fn();

    await expect(applyApprovedReplacement(yes, 4, apply)).resolves.toBe(true);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(yes.renew).not.toHaveBeenCalled();
  });

  it('asks again when the content changed, and applies only after it is answered yes and holds', async () => {
    const yes = approval({ current: [false, true], renew: [true] });
    const apply = vi.fn();

    await expect(applyApprovedReplacement(yes, 4, apply)).resolves.toBe(true);

    expect(yes.renew).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('asks again as long as the content keeps changing', async () => {
    const yes = approval({ current: [false, false, true], renew: [true, true] });
    const apply = vi.fn();

    await expect(applyApprovedReplacement(yes, 4, apply)).resolves.toBe(true);

    expect(yes.renew).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('applies nothing when the user declines the second question', async () => {
    const yes = approval({ current: [false], renew: [false] });
    const apply = vi.fn();

    await expect(applyApprovedReplacement(yes, 4, apply)).resolves.toBe(false);

    expect(apply).not.toHaveBeenCalled();
  });

  it('drops a replacement that began before it was asked, with nothing asked', async () => {
    const yes = approval({ current: [true], renew: [] });
    const apply = vi.fn();
    revision.current = 5;

    await expect(applyApprovedReplacement(yes, 4, apply)).resolves.toBe(false);

    expect(apply).not.toHaveBeenCalled();
    expect(yes.isCurrent).not.toHaveBeenCalled();
    expect(yes.renew).not.toHaveBeenCalled();
  });

  it('drops a replacement that began while the second question was up', async () => {
    const yes = approval({ current: [false, true], renew: [true] });
    yes.renew.mockImplementation(async () => {
      revision.current = 5;
      return true;
    });
    const apply = vi.fn();

    await expect(applyApprovedReplacement(yes, 4, apply)).resolves.toBe(false);

    expect(yes.renew).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });

  describe("the caller's own authority to go on (PEWORK-1672)", () => {
    it('applies as before while the caller is live', async () => {
      const yes = approval({ current: [true], renew: [] });
      const apply = vi.fn();

      await expect(applyApprovedReplacement(yes, 4, apply, () => true)).resolves.toBe(true);

      expect(apply).toHaveBeenCalledTimes(1);
    });

    it('applies nothing, and reads and asks nothing of the approval, when the caller is already gone', async () => {
      const yes = approval({ current: [true], renew: [] });
      const apply = vi.fn();

      await expect(applyApprovedReplacement(yes, 4, apply, () => false)).resolves.toBe(false);

      expect(apply).not.toHaveBeenCalled();
      expect(yes.isCurrent).not.toHaveBeenCalled();
      expect(yes.renew).not.toHaveBeenCalled();
    });

    it('drops a caller that was retired while the second question was up, even though the answer was yes', async () => {
      const yes = approval({ current: [false, true], renew: [true] });
      let live = true;
      yes.renew.mockImplementation(async () => {
        live = false;
        return true;
      });
      const apply = vi.fn();

      await expect(applyApprovedReplacement(yes, 4, apply, () => live)).resolves.toBe(false);

      expect(yes.renew).toHaveBeenCalledTimes(1);
      expect(apply).not.toHaveBeenCalled();
    });
  });
});
