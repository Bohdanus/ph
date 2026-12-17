import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { heartbeat, superviseWatcher } from '../main-landing.mjs';
import { processStartToken } from '../lib/process-identity.mjs';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LEASE = '11111111-2222-4333-8444-555555555555';

function fixture(ownerExtra = {}, { writeOwner = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'watcher-supervision-'));
  dirs.push(dir);
  const lockDir = join(dir, 'main-landing-occupancy');
  mkdirSync(lockDir);
  const owner = {
    version: 1,
    leaseId: LEASE,
    mode: 'landing',
    occupiedSince: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    step: 'x',
    owner: { branch: 'b', chatId: 'c', pid: process.pid, childPid: null },
    ...ownerExtra,
  };
  if (writeOwner) writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(owner));
  const read = () => JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'));
  return { paths: { lockDir }, owner, read, lockDir };
}

const deps = (overrides = {}) => {
  const notes = [];
  return {
    notes,
    options: {
      postNote: (_paths, message) => notes.push(message),
      tokenOf: () => 'new-token',
      killImpl: vi.fn(),
      ...overrides,
    },
  };
};

describe('landing watcher supervision', () => {
  it('does nothing without a lease, or for a lease that is not a landing', async () => {
    const none = fixture({}, { writeOwner: false });
    expect((await superviseWatcher(none.paths, deps().options)).state).toBe('none');
    const recovery = fixture({ mode: 'recovery', watcher: { pid: 999999, startToken: 't' } });
    const starter = vi.fn();
    expect((await superviseWatcher(recovery.paths, deps({ watcherStarter: starter }).options)).state).toBe('none');
    expect(starter).not.toHaveBeenCalled();
  });

  it('leaves a lease with no recorded watcher alone', async () => {
    const f = fixture();
    const starter = vi.fn();
    expect((await superviseWatcher(f.paths, deps({ watcherStarter: starter }).options)).state).toBe('unrecorded');
    expect(starter).not.toHaveBeenCalled();
  });

  it('treats a malformed watcher record as unrecorded', async () => {
    const f = fixture({ watcher: { pid: 'not-a-pid', startToken: 't' } });
    const starter = vi.fn();
    expect((await superviseWatcher(f.paths, deps({ watcherStarter: starter }).options)).state).toBe('unrecorded');
    expect(starter).not.toHaveBeenCalled();
  });

  it('does not restart a live watcher or one whose liveness is unknown', async () => {
    const f = fixture({ watcher: { pid: 4242, startToken: 't' } });
    const starter = vi.fn();
    const live = await superviseWatcher(f.paths, deps({ watcherStarter: starter, aliveImpl: () => true }).options);
    const unknown = await superviseWatcher(f.paths, deps({ watcherStarter: starter, aliveImpl: () => null }).options);
    expect([live.state, unknown.state]).toEqual(['alive', 'unknown']);
    expect(starter).not.toHaveBeenCalled();
  });

  it('restarts a dead watcher, records the new one and posts a note', async () => {
    const f = fixture({ watcher: { pid: 4242, startToken: 't' } });
    const starter = vi.fn(async () => 5151);
    const { options, notes } = deps({ watcherStarter: starter, aliveImpl: () => false });

    const result = await superviseWatcher(f.paths, options);

    expect(result).toEqual({ state: 'restarted', pid: 5151 });
    expect(starter).toHaveBeenCalledWith(f.paths, LEASE);
    expect(f.read().watcher).toMatchObject({ pid: 5151, startToken: 'new-token' });
    expect(f.read().watcherRestarts).toBe(1);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('restarted it as pid 5151');
    expect(existsSync(join(f.lockDir, 'owner-control.lock'))).toBe(false);
  });

  it('treats a reused pid (same pid, different start token) as a dead watcher', async () => {
    const f = fixture({ watcher: { pid: process.pid, startToken: 'not-this-process' } });
    expect(processStartToken(process.pid)).not.toBe('not-this-process');
    const starter = vi.fn(async () => 777);
    const result = await superviseWatcher(f.paths, deps({ watcherStarter: starter }).options);
    expect(result.state).toBe('restarted');
  });

  it('stops restarting after the bound and says so once', async () => {
    const f = fixture({ watcher: { pid: 4242, startToken: 't' }, watcherRestarts: 5 });
    const starter = vi.fn();
    const { options, notes } = deps({ watcherStarter: starter, aliveImpl: () => false });

    expect((await superviseWatcher(f.paths, options)).state).toBe('gave-up');
    expect((await superviseWatcher(f.paths, options)).state).toBe('gave-up');

    expect(starter).not.toHaveBeenCalled();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('supervision stopped restarting');
  });

  it('reports a failed restart without throwing and keeps the old record', async () => {
    const f = fixture({ watcher: { pid: 4242, startToken: 't' } });
    const starter = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const { options, notes } = deps({ watcherStarter: starter, aliveImpl: () => false });

    expect((await superviseWatcher(f.paths, options)).state).toBe('failed');
    expect(f.read().watcher.pid).toBe(4242);
    expect(notes[0]).toContain('could not be restarted');
  });

  it('keeps the other supervisor’s watcher and stops its own when it loses the race', async () => {
    const f = fixture({ watcher: { pid: 4242, startToken: 't' } });
    const starter = vi.fn(async () => {
      // Another supervisor restarts it while ours is starting.
      writeFileSync(
        join(f.lockDir, 'owner.json'),
        JSON.stringify({ ...f.read(), watcher: { pid: 9999, startToken: 'o' } })
      );
      return 5151;
    });
    const { options } = deps({ watcherStarter: starter, aliveImpl: () => false });

    expect((await superviseWatcher(f.paths, options)).state).toBe('raced');
    expect(options.killImpl).toHaveBeenCalledWith(5151);
    expect(f.read().watcher.pid).toBe(9999);
  });

  it('never throws on an unreadable owner record', async () => {
    const f = fixture({}, { writeOwner: false });
    writeFileSync(join(f.lockDir, 'owner.json'), '{not json');
    expect((await superviseWatcher(f.paths, deps().options)).state).toBe('unreadable');
  });

  it('the landing process heartbeat does not erase the recorded watcher', () => {
    const f = fixture({ watcher: { pid: 4242, startToken: 't' }, watcherRestarts: 2 });
    // The landing process's own copy predates the watcher record, like the real heartbeat timer's.
    const stale = { ...f.owner };
    delete stale.watcher;
    heartbeat(f.paths, stale);
    expect(f.read().watcher).toEqual({ pid: 4242, startToken: 't' });
    expect(f.read().watcherRestarts).toBe(2);
  });
});
