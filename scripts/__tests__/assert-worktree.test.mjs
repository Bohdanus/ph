import { describe, expect, it } from 'vitest';
import { checkoutAllowed } from '../assert-worktree.mjs';

describe('checkout policy', () => {
  it('allows builds in the primary checkout without allowing other guarded commands there', () => {
    const primary = { designatedMain: false, primaryCheckout: true };
    expect(checkoutAllowed(primary, 'build')).toBe(true);
    expect(checkoutAllowed(primary)).toBe(false);
    expect(checkoutAllowed(primary, 'test')).toBe(false);
  });

  it('keeps the designated main protected and permits task worktrees', () => {
    for (const purpose of [undefined, 'build']) {
      expect(checkoutAllowed({ designatedMain: true, primaryCheckout: false }, purpose)).toBe(false);
      expect(checkoutAllowed({ designatedMain: false, primaryCheckout: false }, purpose)).toBe(true);
    }
  });
});
