// Regression cases for the bundled-short-flag handling in scripts/lib/e2e-memory-config-guard.mjs. A bundle hands the next
// token to its first value-taking letter, so only boolean letters (`-x`) may precede it. Proven against the real Playwright
// CLI: `-gc -- --list` runs every test and starts the web server with the guard skipping the check. These were open defects
// while the guard used /^-[a-zA-Z]+[cgGj]$/; the exhaustive comparison lives in e2e-memory-routes.playwright-parse.test.mjs.
import { describe, expect, it, vi } from 'vitest';
import { guardPlaywrightExecution } from '../lib/e2e-memory-config-guard.mjs';
import { verifyE2eMemoryCap } from '../lib/e2e-memory-cap.mjs';

vi.mock('../lib/e2e-memory-cap.mjs', () => ({ verifyE2eMemoryCap: vi.fn() }));

const checks = (args) => {
  vi.mocked(verifyE2eMemoryCap).mockClear();
  guardPlaywrightExecution(['node', 'cli', 'test', ...args]);
  return vi.mocked(verifyE2eMemoryCap).mock.calls.length > 0;
};

describe('bundled short flags whose value letter owns the rest of the token', () => {
  it.each([
    ['-gc', '--', '--list'],
    ['-gc', '-G', '--list'],
    ['-gmagic', '--', '--list'],
    ['-gpainting', '--grep-invert', '--list'],
    ['-xgc', '--', '--list'],
    ['-xxgc', '-G', '--list'],
  ])('checks a run that is not a listing: %s', (...args) => {
    expect(checks(args)).toBe(true);
  });

  it.each([
    ['-gfiltering', '--list'],
    ['-gmagic', '--list'],
    ['-gG', '--list'],
    ['-xgc', '--list'],
  ])('skips the check for a real listing: %s', (...args) => {
    expect(checks(args)).toBe(false);
  });
});
