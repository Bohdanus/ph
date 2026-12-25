// Tripwires for the bundled-short-flag over-match in scripts/lib/e2e-memory-config-guard.mjs: the guard consumes the next
// token after any bundle ending in c, g, G or j, Playwright only after x flags plus one value letter. When the guard is fixed
// (/^-[a-zA-Z]+[cgGj]$/ -> /^-x*[cgGj]$/) these start failing as "expected to fail": change it.fails to it, fold the cases
// into e2e-memory-routes.test.mjs and delete this file. Proven against the real Playwright CLI: `-gc -- --list` runs every
// test and starts the web server with the guard skipping the check.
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
  it.fails.each([
    ['-gc', '--', '--list'],
    ['-gc', '-G', '--list'],
    ['-gmagic', '--', '--list'],
    ['-gpainting', '--grep-invert', '--list'],
    ['-xgc', '--', '--list'],
    ['-xxgc', '-G', '--list'],
  ])('checks a run that is not a listing: %s', (...args) => {
    expect(checks(args)).toBe(true);
  });

  it.fails.each([
    ['-gfiltering', '--list'],
    ['-gmagic', '--list'],
    ['-gG', '--list'],
    ['-xgc', '--list'],
  ])('skips the check for a real listing: %s', (...args) => {
    expect(checks(args)).toBe(false);
  });
});
