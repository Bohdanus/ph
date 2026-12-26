import { describe, expect, it, vi } from 'vitest';

import type { ArchiveRef } from '../session-archive.ts';
import { parkSession, type ParkingOwner } from '../session-parking.ts';
import { restoreSession, type RestoreOwner } from '../session-restore.ts';

const token = { sessionId: 'session', lifetime: 'life', revision: 1, branch: 0 };
const ref: ArchiveRef = { sessionId: 'session', generation: 'generation', bytes: 3, chunks: 1, chunkBytes: 1048576 };

function fixture() {
  let current = true;
  const release = vi.fn();
  const dispose = vi.fn();
  const installParked = vi.fn(() => true);
  const install = vi.fn(() => true);
  const candidate = { dispose };
  const owner: ParkingOwner = {
    pin: () => ({ token, serialize: async () => new Blob(['abc']), release }),
    isCurrent: () => current,
    installParked,
  };
  const archive = {
    head: async () => null,
    write: vi.fn(async () => ref),
    async *read() { yield new Blob(['abc']); },
  };
  const restorer: RestoreOwner<typeof candidate> = {
    isCurrent: () => current,
    prepare: async (stream) => {
      for await (const chunk of stream) void chunk;
      return candidate;
    },
    install,
  };
  return { owner, archive, restorer, candidate, release, dispose, installParked, install,
    stale: () => { current = false; } };
}

describe('experimental parking and restore ownership', () => {
  it('installs only after a committed archive write', async () => {
    const f = fixture();
    f.archive.write.mockImplementation(async () => {
      expect(f.installParked).not.toHaveBeenCalled();
      return ref;
    });
    await expect(parkSession(f.owner, f.archive, 'session')).resolves.toEqual({ status: 'parked', ref });
    expect(f.release).toHaveBeenCalledOnce();
  });

  it('preserves the live session on stale or failed writes', async () => {
    const f = fixture();
    f.archive.write.mockImplementation(async () => { f.stale(); return ref; });
    await expect(parkSession(f.owner, f.archive, 'session')).resolves.toEqual({ status: 'stale' });
    expect(f.installParked).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
    const g = fixture();
    g.archive.write.mockRejectedValue(new Error('quota'));
    expect((await parkSession(g.owner, g.archive, 'session')).status).toBe('failed');
    expect(g.installParked).not.toHaveBeenCalled();
  });

  it('retains the pin if parking may have installed before throwing', async () => {
    const f = fixture();
    f.installParked.mockImplementation(() => { throw new Error('unknown effect'); });
    const result = await parkSession(f.owner, f.archive, 'session');
    expect(result.status).toBe('install-uncertain');
    expect(f.release).not.toHaveBeenCalled();
    if (result.status === 'install-uncertain') expect(result.ref).toEqual(ref);
  });

  it('returns the pin for reconciliation if release throws', async () => {
    const f = fixture();
    f.release.mockImplementation(() => { throw new Error('unknown release'); });
    const result = await parkSession(f.owner, f.archive, 'session');
    expect(result.status).toBe('release-uncertain');
    if (result.status === 'release-uncertain') expect(result.pin.token).toEqual(token);
  });

  it('rejects partial restore and disposes its candidate', async () => {
    const f = fixture();
    f.restorer.prepare = async () => f.candidate;
    expect((await restoreSession(f.restorer, f.archive, token, ref)).status).toBe('failed');
    expect(f.install).not.toHaveBeenCalled();
    expect(f.dispose).toHaveBeenCalledOnce();
  });

  it('disposes stale candidates after asynchronous preparation', async () => {
    const f = fixture();
    const prepare = f.restorer.prepare;
    f.restorer.prepare = async (stream, signal) => {
      const candidate = await prepare(stream, signal);
      f.stale();
      return candidate;
    };
    expect((await restoreSession(f.restorer, f.archive, token, ref)).status).toBe('stale');
    expect(f.dispose).toHaveBeenCalledOnce();
    expect(f.install).not.toHaveBeenCalled();
  });

  it('retains a possibly installed candidate when installation throws', async () => {
    const f = fixture();
    f.restorer.install = () => { throw new Error('unknown effect'); };
    const result = await restoreSession(f.restorer, f.archive, token, ref);
    expect(result.status).toBe('install-uncertain');
    expect(f.dispose).not.toHaveBeenCalled();
  });

  it('reports failed disposal with its candidate for reconciliation', async () => {
    const f = fixture();
    f.restorer.install = () => false;
    f.dispose.mockImplementation(() => { throw new Error('drain unknown'); });
    const result = await restoreSession(f.restorer, f.archive, token, ref);
    expect(result.status).toBe('dispose-uncertain');
    if (result.status === 'dispose-uncertain') expect(result.candidate).toBe(f.candidate);
  });
});
