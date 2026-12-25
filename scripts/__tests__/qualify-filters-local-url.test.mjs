import { afterEach, describe, expect, it, vi } from 'vitest';

import { local } from '../qualify-filters.mjs';

/**
 * PEWORK-1469: `qualify-filters local` forwards its environment to the qualification run, and the shared Playwright
 * configuration navigates to PLAYWRIGHT_BASE_URL when it is set while its web server starts this checkout's app. A
 * clean tree could therefore carry a hardware receipt for tests that ran against another app. These tests drive
 * the real command with an injected runner: the refusal must come before the worktree is read, the runner is
 * started, or anything is written, which a root that does not exist would expose (reading its git state throws).
 */

const LABEL_ENV = 'PH_QUALIFY_MACHINE_LABEL';
const MISSING_ROOT = '/nonexistent/qualify-filters-local-url-root';

function refusal(env) {
  const errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const runQualification = vi.fn(() => ({ status: 0 }));
  const status = local({ root: MISSING_ROOT, env: { [LABEL_ENV]: 'test-box', ...env }, runQualification });
  return { status, errors, runQualification };
}

describe('qualify-filters local binds the run to the app it starts (PEWORK-1469)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['an external https site', { PLAYWRIGHT_BASE_URL: 'https://staging.example.com', PLAYWRIGHT_PORT: '5173' }],
    ['another loopback port', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5174', PLAYWRIGHT_PORT: '5173' }],
    ['localhost', { PLAYWRIGHT_BASE_URL: 'http://localhost:5173', PLAYWRIGHT_PORT: '5173' }],
    ['a base URL with no port to bind it to', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173' }],
    [
      'a remote base URL the end-to-end runner would allow',
      { PLAYWRIGHT_BASE_URL: 'https://x.example', E2E_ALLOW_REMOTE: '1' },
    ],
  ])('refuses %s before the worktree is read or the runner starts', (_label, env) => {
    const { status, errors, runQualification } = refusal(env);

    expect(status).toBe(2);
    expect(runQualification).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/refused: PLAYWRIGHT_BASE_URL/);
  });

  it.each([
    ['no override', {}],
    [
      'a base URL that is the started server',
      { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:41999/', PLAYWRIGHT_PORT: '41999' },
    ],
  ])('does not refuse %s: the command goes on to read the worktree', (_label, env) => {
    const errors = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const runQualification = vi.fn(() => ({ status: 0 }));

    // The root does not exist, so passing the check shows as the git read that follows it failing, not as a refusal.
    expect(() => local({ root: MISSING_ROOT, env: { [LABEL_ENV]: 'test-box', ...env }, runQualification })).toThrow();
    expect(errors.join('\n')).not.toMatch(/refused: PLAYWRIGHT_BASE_URL/);
    expect(runQualification).not.toHaveBeenCalled();
  });

  it('does not echo the refused value, which may carry credentials', () => {
    const { errors } = refusal({
      PLAYWRIGHT_BASE_URL: 'https://user:secret@elsewhere.example',
      PLAYWRIGHT_PORT: '5173',
    });

    expect(errors.join('\n')).not.toMatch(/secret|elsewhere/);
  });
});
