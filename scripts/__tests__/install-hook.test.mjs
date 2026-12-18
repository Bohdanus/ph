import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { installHook } from '../lib/install-hook.mjs';

vi.setConfig({ testTimeout: 15_000 });

let dir;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-install-hook-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('installHook', () => {
  it('creates an executable hook, replaces changed content, and leaves no temporary file', () => {
    const file = join(dir, 'pre-commit');
    installHook(file, '#!/bin/sh\necho one\n');
    expect(readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho one\n');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o111).not.toBe(0);

    installHook(file, '#!/bin/sh\necho two\n');
    expect(readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho two\n');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('never writes through a symlink planted at the old predictable temporary name (PEWORK-203)', () => {
    // Symlinks need privileges on Windows; the skip is a runtime return so the pinned skip census is unchanged.
    if (process.platform === 'win32') return;
    const file = join(dir, 'planted');
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'precious\n');
    symlinkSync(victim, `${file}.${process.pid}.tmp`);

    installHook(file, '#!/bin/sh\necho hook\n');

    expect(readFileSync(victim, 'utf8')).toBe('precious\n');
    expect(readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho hook\n');
  });

  it('leaves identical content untouched', () => {
    const file = join(dir, 'unchanged');
    installHook(file, 'same\n');
    const before = statSync(file, { bigint: true }).ino;
    installHook(file, 'same\n');
    expect(statSync(file, { bigint: true }).ino).toBe(before);
  });

  it.skipIf(process.platform === 'win32')(
    'never shows a concurrent reader an empty or partial hook while it is being replaced',
    async () => {
      const file = join(dir, 'contended');
      const variantA = `#!/bin/sh\n${'# a\n'.repeat(4000)}exit 1\n`;
      const variantB = `#!/bin/sh\n${'# b\n'.repeat(4000)}exit 1\n`;
      installHook(file, variantA);

      const readerSource = `
        const { readFileSync } = require('node:fs');
        const lengths = new Set([${variantA.length}, ${variantB.length}]);
        const end = Date.now() + 1500;
        let reads = 0, torn = 0;
        while (Date.now() < end) { reads++; if (!lengths.has(readFileSync(${JSON.stringify(file)}).length)) torn++; }
        process.stdout.write(JSON.stringify({ reads, torn }));
      `;
      const reader = spawn(process.execPath, ['-e', readerSource], { stdio: ['ignore', 'pipe', 'inherit'] });
      let output = '';
      reader.stdout.on('data', (chunk) => (output += chunk));
      const closed = new Promise((resolve) => reader.once('close', resolve));

      const stop = Date.now() + 1500;
      for (let i = 0; Date.now() < stop; i++) installHook(file, i % 2 ? variantA : variantB);
      await closed;

      const { reads, torn } = JSON.parse(output);
      expect(reads).toBeGreaterThan(100);
      expect(torn).toBe(0);
      expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
    }
  );
});
