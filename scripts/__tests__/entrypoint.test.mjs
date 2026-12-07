import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { isEntryPoint } from '../lib/entrypoint.mjs';

vi.setConfig({ testTimeout: 15_000 });

const SCRIPTS = join(import.meta.dirname, '..');
let scratch;
let linkedScripts = null;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'ph-entrypoint-'));
  try {
    symlinkSync(SCRIPTS, join(scratch, 'scripts-link'), 'dir');
    linkedScripts = join(scratch, 'scripts-link');
  } catch (error) {
    // Windows without the symlink privilege cannot create the fixture; the real-path
    // assertions below still run.
    if (error?.code !== 'EPERM') throw error;
  }
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('isEntryPoint', () => {
  it('is false when there is no argv entry', () => {
    expect(isEntryPoint(import.meta.url, undefined)).toBe(false);
  });

  it('is false for a different file and for a path that does not exist', () => {
    const other = join(scratch, 'other.mjs');
    writeFileSync(other, '');
    expect(isEntryPoint(import.meta.url, other)).toBe(false);
    expect(isEntryPoint(import.meta.url, join(scratch, 'missing.mjs'))).toBe(false);
  });

  it('is true for the file itself and for the same file reached through a symlinked directory', () => {
    const real = join(SCRIPTS, 'lib', 'entrypoint.mjs');
    expect(isEntryPoint(pathToFileURL(real).href, real)).toBe(true);
    if (!linkedScripts) return;
    expect(isEntryPoint(pathToFileURL(real).href, join(linkedScripts, 'lib', 'entrypoint.mjs'))).toBe(true);
  });
});

describe('a gate script reached through a symlink', () => {
  it('still runs the command and propagates its exit code instead of exiting 0 having done nothing', () => {
    if (!linkedScripts) return;
    const result = spawnSync(
      process.execPath,
      [
        join(linkedScripts, 'quiet-command.mjs'),
        process.execPath,
        '-e',
        "process.stderr.write('boom'); process.exit(7)",
      ],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(7);
    expect(result.stderr).toContain('boom');
  });
});
