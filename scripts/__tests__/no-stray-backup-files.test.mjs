import { execFileSync } from 'node:child_process';

import { describe, expect, it, vi } from 'vitest';

// One `git ls-files` over the whole tree; well under a second, but the suite-budgets guard wants a floor.
vi.setConfig({ testTimeout: 15_000 });

/**
 * Editor and tool leftovers that must never be tracked: `sed -i.bak`, a merge's `.orig`/`.rej`, an editor's
 * `~` or swap file. `content.test.ts.bak` (a one-line import difference from the real test, left behind by
 * a sed run) was tracked on main for a day before anyone saw it, and nothing in the suite looked at it.
 */
export const isStrayBackupPath = (file) => /\.(bak|orig|rej|swp|swo)$/.test(file) || file.endsWith('~');

describe('tracked files', () => {
  it('classifies leftovers by suffix and leaves real files alone', () => {
    for (const stray of ['a.ts.bak', 'dir/b.test.ts.orig', 'c.rej', 'd.swp', 'e.swo', 'notes.md~', '.x.ts.bak']) {
      expect(isStrayBackupPath(stray), stray).toBe(true);
    }
    for (const fine of ['a.ts', 'bak.ts', 'src/backup/restore.ts', 'orig/x.ts', 'a.bakery', 'a.tsx', 'docs/swp.md']) {
      expect(isStrayBackupPath(fine), fine).toBe(false);
    }
  });

  it('track no editor or tool backup files', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
    expect(tracked.length).toBeGreaterThan(1000);
    expect(tracked.filter(isStrayBackupPath)).toEqual([]);
  });
});
