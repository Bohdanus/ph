/**
 * PROPOSED (independent review of PEWORK-945). Goes to scripts/__tests__/chat-search.tmpdir-allowlist.review.test.mjs.
 * Passes at HEAD 77b23dff8. It reloads scripts/lib/chat-search.mjs with TMPDIR pointing at a symlink, at a missing directory and at
 * nothing special, so the allowlist is proved on any host (a Linux host whose os.tmpdir() is /tmp cannot tell the mutants apart
 * with the shipped tests; a macOS host with the default /var/folders can). Kills, in scripts/lib/chat-search.mjs: dropping the
 * raw tmpdir, dropping its realpath, failing open ('/') when the temp directory is missing, and dropping the '/tmp' root.
 * Hermetic: one unique directory and one symlink under the OS temp directory, removed after each test. POSIX only (skipped on win32).
 * Needs NO sandbox runner (HOME and the lock roots are not touched).
 * Registration: test-write-boundaries REVIEWED entry
 *   'chat-search.tmpdir-allowlist.review.test.mjs': { scope: 'One unique OS temporary directory per test holding one real directory and one symlink to it, removed after each test; chat-search is reloaded with TMPDIR stubbed; no process is spawned and no network is reached.', patterns: 'filesystem-write:mkdtempSync=1 filesystem-write:mkdirSync=1 filesystem-write:rmSync=1 filesystem-write:symlinkSync=1' }
 * suite-budgets: none (it sets no testTimeout).
 * e2e-timeout-contract.test.mjs: its Windows-excluded skip map is exact, so add `'scripts/__tests__/chat-search.tmpdir-allowlist.review.test.mjs': 1,`
 *   after the 'chat-search-zstd-ranking.test.mjs': 5 line (this file has one describe.skipIf(win32)); verified: without it that contract fails with this file present.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

async function freshChatSearch() {
  vi.resetModules();
  return import('../lib/chat-search.mjs');
}

describe.skipIf(process.platform === 'win32')('the default prompt-file allowlist follows TMPDIR', () => {
  let outer;
  beforeEach(() => {
    outer = mkdtempSync(join(tmpdir(), 'allowlist-review-'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(outer, { recursive: true, force: true });
  });

  it('a TMPDIR that is a symlink admits files named through the link and through its real path, and nothing beside it', async () => {
    const real = join(outer, 'real');
    const link = join(outer, 'link');
    mkdirSync(real);
    symlinkSync(real, link);
    vi.stubEnv('TMPDIR', link);
    const { PROMPT_FILE_ALLOWLIST, validatePath } = await freshChatSearch();

    const realResolved = realpathSync(real);
    // Only the two temp-directory entries, so the working directory, HOME and /tmp cannot vouch for the files below.
    const roots = PROMPT_FILE_ALLOWLIST.filter((root) => root === link || root === realResolved);
    expect(roots).toHaveLength(2);
    expect(validatePath(join(link, 'rollout-1.jsonl'), roots)).toBe(true);
    expect(validatePath(join(realResolved, 'rollout-1.jsonl'), roots)).toBe(true);
    expect(validatePath(join(outer, 'elsewhere', 'rollout-1.jsonl'), roots)).toBe(false);
    expect(validatePath('/etc/hosts', roots)).toBe(false);
  });

  it('a TMPDIR that does not exist adds nothing, in particular not the file system root', async () => {
    const missing = join(outer, 'does-not-exist');
    vi.stubEnv('TMPDIR', missing);
    const { PROMPT_FILE_ALLOWLIST, validatePath } = await freshChatSearch();

    expect(PROMPT_FILE_ALLOWLIST).not.toContain('/');
    expect(PROMPT_FILE_ALLOWLIST).not.toContain(missing);
    expect(validatePath('/etc/hosts')).toBe(false);
  });

  it('keeps /tmp as an allowed root whatever TMPDIR says', async () => {
    vi.stubEnv('TMPDIR', outer);
    const { PROMPT_FILE_ALLOWLIST, validatePath } = await freshChatSearch();

    expect(PROMPT_FILE_ALLOWLIST).toContain('/tmp');
    expect(validatePath('/tmp/rollout-1.jsonl')).toBe(true);
  });
});
