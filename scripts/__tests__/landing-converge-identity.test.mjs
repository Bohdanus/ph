import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { freezeCheckout, freezeStatus, thawCheckout } from '../lib/landing/converge.mjs';

// The fixture invokes Git to build an isolated checkout.
vi.setConfig({ testTimeout: 90_000 });

const roots = [];

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), 'ph-freeze-identity-'));
  const cwd = join(parent, 'checkout');
  roots.push({ parent, cwd });
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'tracked.txt'), 'tracked\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd });
  const gitDir = join(cwd, '.git');
  const manifestPath = join(gitDir, 'ph-freeze.json');
  freezeCheckout({ cwd, gitDir });
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const setPath = (worktreePath) => writeFileSync(manifestPath, JSON.stringify({ ...manifest, worktreePath }));
  return { parent, cwd, gitDir, setPath };
}

afterEach(() => {
  for (const { parent, cwd } of roots.splice(0)) {
    const gitDir = join(cwd, '.git');
    const manifestPath = join(gitDir, 'ph-freeze.json');
    try {
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        // A failing assertion may leave the manifest pointing at a foreign checkout.
        writeFileSync(manifestPath, JSON.stringify({ ...manifest, worktreePath: cwd }));
        thawCheckout({ cwd, gitDir });
      }
    } finally {
      if (existsSync(cwd)) chmodSync(cwd, 0o700);
      if (existsSync(join(cwd, 'tracked.txt'))) chmodSync(join(cwd, 'tracked.txt'), 0o600);
      rmSync(parent, { recursive: true, force: true });
    }
  }
});

describe('freeze manifest checkout identity', () => {
  it('accepts an existing spelling of the same checkout', () => {
    const { cwd, gitDir, setPath } = fixture();
    setPath(cwd + '/.');
    expect(freezeStatus({ cwd, gitDir })).toBe('frozen');
    expect(() => freezeCheckout({ cwd, gitDir })).not.toThrow();
    thawCheckout({ cwd, gitDir });
    expect(freezeStatus({ cwd, gitDir })).toBe('thawed');
  });

  it.skipIf(process.platform !== 'win32')('accepts a differently cased Windows checkout path', () => {
    const { cwd, gitDir, setPath } = fixture();
    const alternate = cwd.toUpperCase();
    expect(alternate).not.toBe(cwd);
    setPath(alternate);
    expect(freezeStatus({ cwd, gitDir })).toBe('frozen');
    expect(() => freezeCheckout({ cwd, gitDir })).not.toThrow();
    thawCheckout({ cwd, gitDir });
    expect(freezeStatus({ cwd, gitDir })).toBe('thawed');
  });

  it.each(['foreign', 'missing', 'file'])('refuses a %s checkout identity', (kind) => {
    const { parent, cwd, gitDir, setPath } = fixture();
    const other = join(parent, 'other');
    if (kind === 'foreign') mkdirSync(other);
    if (kind === 'file') writeFileSync(other, 'not a directory');
    setPath(other);
    expect(freezeStatus({ cwd, gitDir })).toBe('partial');
    expect(() => freezeCheckout({ cwd, gitDir })).toThrow(/belongs to another worktree/);
    expect(() => thawCheckout({ cwd, gitDir })).toThrow(/belongs to another worktree/);
    setPath(cwd);
    thawCheckout({ cwd, gitDir });
  });
});
