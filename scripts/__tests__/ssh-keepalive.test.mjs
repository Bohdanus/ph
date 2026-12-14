import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEEPALIVE_SSH_COMMAND, applySshKeepAlive, planSshKeepAlive } from '../lib/ssh-keepalive.mjs';

vi.setConfig({ testTimeout: 15_000 });

describe('planSshKeepAlive', () => {
  it('sets the keep-alive command only when the key is unset', () => {
    expect(planSshKeepAlive(null)).toEqual({ action: 'set', value: KEEPALIVE_SSH_COMMAND });
  });

  it('keeps a value that already has a server-alive interval, in every ssh spelling', () => {
    expect(planSshKeepAlive('ssh -o ServerAliveInterval=15').action).toBe('keep');
    expect(planSshKeepAlive('ssh -o ServerAliveInterval 30').action).toBe('keep');
    expect(planSshKeepAlive('ssh -oServerAliveInterval=30').action).toBe('keep');
    expect(planSshKeepAlive('ssh -o "serveraliveinterval = 30"').action).toBe('keep');
  });

  it('warns about, and does not change, a user value without keep-alive', () => {
    expect(planSshKeepAlive('ssh -i /keys/work')).toEqual({ action: 'warn', value: 'ssh -i /keys/work' });
  });

  it('never overwrites an explicitly empty or whitespace value', () => {
    expect(planSshKeepAlive('').action).toBe('warn');
    expect(planSshKeepAlive('   ').action).toBe('warn');
  });

  it('treats a zero server-alive interval as off, so it is not keep-alive', () => {
    expect(planSshKeepAlive('ssh -o ServerAliveInterval=0').action).toBe('warn');
    expect(planSshKeepAlive('ssh -o ServerAliveInterval=000').action).toBe('warn');
  });

  it('accepts a leading-zero positive interval as keep-alive', () => {
    expect(planSshKeepAlive('ssh -o ServerAliveInterval=030').action).toBe('keep');
  });

  it('sends probes often enough to beat an idle-connection drop during the gate', () => {
    const interval = Number(/ServerAliveInterval=(\d+)/.exec(KEEPALIVE_SSH_COMMAND)[1]);
    const maxCount = Number(/ServerAliveCountMax=(\d+)/.exec(KEEPALIVE_SSH_COMMAND)[1]);
    expect(interval).toBeGreaterThan(0);
    expect(interval).toBeLessThanOrEqual(60);
    expect(maxCount).toBeGreaterThanOrEqual(10);
  });
});

describe('applySshKeepAlive against a real repository', () => {
  let dir;

  // Isolate from the machine's global and system git config, so a user's own
  // core.sshCommand cannot change what these tests see.
  const git = (args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();

  const localValue = () => {
    try {
      return git(['config', '--local', '--get', 'core.sshCommand']);
    } catch {
      return null;
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'ssh-keepalive-'));
    execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the keep-alive command to the local config on first install', () => {
    expect(applySshKeepAlive(git).action).toBe('set');
    expect(localValue()).toBe(KEEPALIVE_SSH_COMMAND);
  });

  it('treats a git exit 1 as unset, but propagates any other failure', () => {
    const unset = () => {
      const err = new Error('exit 1');
      err.status = 1;
      throw err;
    };
    const spawnFailure = () => {
      throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    };
    expect(() => applySshKeepAlive(spawnFailure)).toThrow('ENOENT');
    expect(localValue()).toBe(null); // the failure wrote nothing
    expect(applySshKeepAlive((args) => (args[1] === '--get' ? unset() : git(args))).action).toBe('set');
    expect(localValue()).toBe(KEEPALIVE_SSH_COMMAND);
  });

  it('is idempotent: a second install keeps the same value', () => {
    applySshKeepAlive(git);
    expect(applySshKeepAlive(git).action).toBe('keep');
    expect(localValue()).toBe(KEEPALIVE_SSH_COMMAND);
  });

  it('leaves an explicitly empty local value in place', () => {
    git(['config', '--local', 'core.sshCommand', '']);
    expect(applySshKeepAlive(git).action).toBe('warn');
    expect(localValue()).toBe('');
  });

  it('never overwrites a user-configured command that lacks keep-alive', () => {
    git(['config', '--local', 'core.sshCommand', 'ssh -i /keys/work']);
    expect(applySshKeepAlive(git).action).toBe('warn');
    expect(localValue()).toBe('ssh -i /keys/work');
  });
});
