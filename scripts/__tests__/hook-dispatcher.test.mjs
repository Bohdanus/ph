import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { dispatcher } from '../lib/hook-dispatcher.mjs';

vi.setConfig({ testTimeout: 15_000 });

const HOOK_NAMES = ['pre-commit', 'commit-msg', 'pre-push', 'pre-merge-commit', 'post-merge', 'reference-transaction'];

let repo;
let dispatcherPath;

const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });

function writeTrackedHook(body) {
  const file = join(repo, '.husky', 'pre-commit');
  writeFileSync(file, `#!/usr/bin/env sh\n${body}\n`);
  chmodSync(file, 0o755);
}

function runDispatcher(env = {}, prefix = '') {
  return spawnSync('sh', ['-c', `${prefix}"$0"`, dispatcherPath], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, HUSKY: undefined, ...env },
  });
}

describe('the installed hook dispatcher', () => {
  it('has no environment switch that turns the gates off, in any hook', () => {
    for (const name of HOOK_NAMES) {
      expect(dispatcher(name), name).not.toMatch(/HUSKY/);
    }
  });
});

describe.skipIf(process.platform === 'win32')('the dispatcher run against a real repository', () => {
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'ph-dispatcher-'));
    git('init', '-q', '-b', 'main');
    mkdirSync(join(repo, '.husky'));
    dispatcherPath = join(repo, 'dispatcher.sh');
    writeFileSync(dispatcherPath, dispatcher('pre-commit'));
    chmodSync(dispatcherPath, 0o755);
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('runs the tracked hook and passes its result through', () => {
    writeTrackedHook('exit 0');
    expect(runDispatcher().status).toBe(0);
    writeTrackedHook('exit 3');
    expect(runDispatcher().status).toBe(3);
  });

  it('is not skipped by HUSKY=0 or by any other value of it', () => {
    writeTrackedHook('exit 1');
    expect(runDispatcher().status).toBe(1);
    expect(runDispatcher({ HUSKY: '0' }).status).toBe(1);
    expect(runDispatcher({ HUSKY: '1' }).status).toBe(1);
  });

  it('does not leak its private umask into the hook it runs', () => {
    writeTrackedHook('umask');
    const result = runDispatcher({}, 'umask 022; ');
    expect(result.stdout.trim()).toBe('0022');
  });

  it('blocks a worktree that has no hook without suggesting how to remove the gate', () => {
    rmSync(join(repo, '.husky', 'pre-commit'), { force: true });
    const result = runDispatcher();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("run 'npm install' here");
    expect(result.stderr).not.toMatch(/unset|hooksPath/);
  });
});
