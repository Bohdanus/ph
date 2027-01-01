import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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

/**
 * A managed directory or hook that is another name for something else is refused: writing or `chmod` through it
 * would change that other thing. Every path here is inside this file's temporary directory.
 */
describe('installHook on an alias (PEWORK-1840)', () => {
  const HOOK = '#!/bin/sh\necho managed\n';

  /** A directory of its own holding the thing an alias points at, private so a mode change would show. */
  function scene(name, contents = HOOK) {
    const root = join(dir, name);
    const managed = join(root, 'managed');
    const outside = join(root, 'outside');
    mkdirSync(managed, { recursive: true });
    mkdirSync(outside);
    const victim = join(outside, 'pre-commit');
    writeFileSync(victim, contents);
    chmodSync(victim, 0o600);
    return { root, managed, outside, victim, mode: statSync(victim).mode, file: join(managed, 'pre-commit') };
  }

  function untouched({ outside, victim, mode }, contents = HOOK) {
    expect(readdirSync(outside)).toEqual(['pre-commit']);
    expect(readFileSync(victim, 'utf8')).toBe(contents);
    expect(statSync(victim).mode).toBe(mode);
  }

  it('repairs the mode of its own unchanged hook', () => {
    const { managed } = scene('own');
    const file = join(managed, 'pre-commit');
    writeFileSync(file, HOOK);
    chmodSync(file, 0o600);
    installHook(file, HOOK);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o755);
  });

  for (const [label, contents] of [
    ['the same', HOOK],
    ['other', 'precious\n'],
  ]) {
    it(`refuses a hook that is a symbolic link to ${label} content, and leaves the target alone`, () => {
      // Symlinks to files need privileges on Windows; the skip is a runtime return so the pinned skip census is unchanged.
      if (process.platform === 'win32') return;
      const setup = scene(`leaf-link-${label.replace(' ', '-')}`, contents);
      symlinkSync(setup.victim, setup.file);

      expect(() => installHook(setup.file, HOOK)).toThrow(/refusing to install hooks: .*symbolic link/);

      expect(lstatSync(setup.file).isSymbolicLink()).toBe(true);
      expect(readdirSync(setup.managed)).toEqual(['pre-commit']);
      untouched(setup, contents);
    });
  }

  it('refuses a dangling symbolic link and does not create its target', () => {
    if (process.platform === 'win32') return;
    const setup = scene('dangling');
    const absent = join(setup.outside, 'absent');
    symlinkSync(absent, setup.file);

    expect(() => installHook(setup.file, HOOK)).toThrow(/symbolic link/);

    expect(existsSync(absent)).toBe(false);
    expect(lstatSync(setup.file).isSymbolicLink()).toBe(true);
  });

  it('refuses a hook that is a second name for another file', () => {
    const setup = scene('hard-link');
    linkSync(setup.victim, setup.file);

    expect(() => installHook(setup.file, HOOK)).toThrow(/hard linked/);
    expect(() => installHook(setup.file, 'changed\n')).toThrow(/hard linked/);

    untouched(setup);
    expect(readFileSync(setup.file, 'utf8')).toBe(HOOK);
  });

  it('refuses a hook that is a directory', () => {
    const setup = scene('leaf-directory');
    mkdirSync(setup.file);
    expect(() => installHook(setup.file, HOOK)).toThrow(/not a regular file/);
    expect(readdirSync(setup.managed)).toEqual(['pre-commit']);
    expect(readdirSync(setup.file)).toEqual([]);
  });

  it('refuses a managed directory that is a link to another one, for an existing or a missing hook', () => {
    const setup = scene('directory-link');
    const alias = join(setup.root, 'alias');
    // A junction on Windows, which needs no privilege; the type is ignored elsewhere.
    symlinkSync(setup.outside, alias, 'junction');

    expect(() => installHook(join(alias, 'pre-commit'), HOOK)).toThrow(/symbolic link/);
    expect(() => installHook(join(alias, 'pre-push'), HOOK)).toThrow(/symbolic link/);

    untouched(setup);
  });

  it('refuses a managed directory that is a file', () => {
    const setup = scene('directory-file');
    expect(() => installHook(join(setup.victim, 'pre-commit'), HOOK)).toThrow(
      /refusing to install hooks: .* is not a directory/
    );
    untouched(setup);
  });
});

describe('the hook installer on an aliased hooks-gate (PEWORK-1840)', () => {
  /** A throwaway repository with its own copy of the installer, and no inherited Git environment or configuration. */
  function repository(name) {
    // `.native` expands a Windows 8.3 temporary directory (RUNNER~1) to the long spelling Git reports.
    const repo = join(realpathSync.native(dir), name);
    const env = { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const run = (command, args) => spawnSync(command, args, { cwd: repo, env, encoding: 'utf8' });
    mkdirSync(repo);
    cpSync(join(import.meta.dirname, '..'), join(repo, 'scripts'), {
      recursive: true,
      filter: (source) => !source.endsWith('__tests__'),
    });
    writeFileSync(join(repo, 'package.json'), '{"type":"module"}\n');
    for (const args of [
      ['init', '-b', 'main', '.'],
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'x'],
    ]) {
      const git = run('git', args);
      expect(git.status, git.stderr).toBe(0);
    }
    return {
      repo,
      gate: join(repo, '.git', 'hooks-gate'),
      install: () => run(process.execPath, [join(repo, 'scripts', 'install-git-hooks.js')]),
      hooksPath: () => run('git', ['config', '--get', 'core.hooksPath']).stdout.trim(),
    };
  }

  it('installs into a regular directory', () => {
    const { gate, install, hooksPath } = repository('regular');
    const result = install();
    expect(result.status, result.stderr).toBe(0);
    expect(lstatSync(gate).isDirectory()).toBe(true);
    expect(readdirSync(gate)).toContain('pre-commit');
    expect(realpathSync(hooksPath())).toBe(realpathSync(gate));
  });

  it('refuses a linked directory without writing into it or pointing Git at it', () => {
    const { repo, gate, install, hooksPath } = repository('linked');
    const elsewhere = join(repo, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'pre-commit'), 'precious\n');
    symlinkSync(elsewhere, gate, 'junction');

    const result = install();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/refusing to install hooks: .*hooks-gate is a symbolic link/);
    expect(readdirSync(elsewhere)).toEqual(['pre-commit']);
    expect(readFileSync(join(elsewhere, 'pre-commit'), 'utf8')).toBe('precious\n');
    expect(hooksPath()).toBe('');
  });

  it('refuses a dangling link and does not create the directory it names', () => {
    const { repo, gate, install, hooksPath } = repository('dangling-gate');
    symlinkSync(join(repo, 'absent'), gate, 'junction');

    const result = install();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/refusing to install hooks: .*hooks-gate is a symbolic link/);
    expect(existsSync(join(repo, 'absent'))).toBe(false);
    expect(hooksPath()).toBe('');
  });
});
