import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkoutAllowed } from '../assert-worktree.mjs';

describe('checkout policy', () => {
  it('uses the build allowance for both build and dist lifecycle hooks', () => {
    const source = readFileSync(resolve('package.json'), 'utf8');
    const scripts = JSON.parse(source).scripts;
    expect(source.match(/^\s*"predist"\s*:/gm)).toHaveLength(1);
    expect(scripts.prebuild).toBe('node scripts/assert-worktree.mjs --build');
    expect(scripts.predist).toBe('node scripts/assert-worktree.mjs --dist');
  });

  it('allows builds in the primary checkout without allowing other guarded commands there', () => {
    const primary = { designatedMain: false, primaryCheckout: true };
    expect(checkoutAllowed(primary, 'build')).toBe(true);
    expect(checkoutAllowed(primary, 'dist')).toBe(true);
    expect(checkoutAllowed(primary)).toBe(false);
    expect(checkoutAllowed(primary, 'test')).toBe(false);
  });

  it('keeps the designated main protected and permits task worktrees', () => {
    for (const purpose of [undefined, 'build', 'dist']) {
      expect(checkoutAllowed({ designatedMain: true, primaryCheckout: false }, purpose)).toBe(false);
      expect(checkoutAllowed({ designatedMain: false, primaryCheckout: false }, purpose)).toBe(true);
    }
  });
});
