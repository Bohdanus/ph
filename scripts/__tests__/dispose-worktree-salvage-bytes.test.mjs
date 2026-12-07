import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { salvage } from '../dispose-worktree.mjs';

vi.setConfig({ testTimeout: 15_000 });

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });

let root;
const LATIN1_BASE = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x6c, 0x69, 0x6e, 0x65, 0x32, 0x0a]);
const LATIN1_EDIT = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x6c, 0x69, 0x6e, 0x65, 0x32, 0x20, 0xfb, 0x0a]);
const BINARY_BASE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
const BINARY_EDIT = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xfd, 0x00]);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ph-salvage-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'latin1.txt'), LATIN1_BASE);
  writeFileSync(join(root, 'image.png'), BINARY_BASE);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  writeFileSync(join(root, 'latin1.txt'), LATIN1_EDIT);
  writeFileSync(join(root, 'image.png'), BINARY_EDIT);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('salvage() of tracked edits', () => {
  it('writes a patch that reproduces non-UTF-8 text and binary edits byte for byte', () => {
    const state = { commonDir: join(root, '.git'), absolutePath: root, name: 'salvage-bytes' };
    const saved = salvage(root, state);

    expect(saved.failed).toEqual([]);
    expect(saved.written).toContain('tracked.patch');
    const patch = join(saved.dir, 'tracked.patch');

    // The patch must describe the live tree exactly: this is the check dispose() runs before it
    // discards the edits.
    expect(() => git(root, 'apply', '--check', '--reverse', patch)).not.toThrow();
    expect(readFileSync(patch).includes(Buffer.from([0xef, 0xbf, 0xbd])), 'no U+FFFD replacement bytes').toBe(false);

    // And it must bring the edits back after they are gone.
    git(root, 'reset', '--hard', 'HEAD');
    expect(readFileSync(join(root, 'latin1.txt')).equals(LATIN1_BASE)).toBe(true);
    git(root, 'apply', patch);
    expect(readFileSync(join(root, 'latin1.txt')).equals(LATIN1_EDIT)).toBe(true);
    expect(readFileSync(join(root, 'image.png')).equals(BINARY_EDIT)).toBe(true);
  });
});
