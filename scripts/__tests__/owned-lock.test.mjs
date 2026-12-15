import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { acquireOwnedLock, processIsAlive } from '../lib/owned-lock.mjs';

let dir;
let file;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'owned-lock-'));
  file = path.join(dir, 'sub', 'l.lock');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('acquireOwnedLock', () => {
  it('is exclusive: the second request sees the holder and creates nothing', async () => {
    const first = await acquireOwnedLock(file, { meta: { candidate: 'abc' } });
    expect(first.ok).toBe(true);
    const second = await acquireOwnedLock(file);
    expect(second).toMatchObject({ ok: false, holder: { candidate: 'abc', pid: process.pid } });
  });

  it('release removes only the lock this holder still owns', async () => {
    const first = await acquireOwnedLock(file);
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'someone-else' }));
    await first.release();
    expect(JSON.parse(readFileSync(file, 'utf8')).token).toBe('someone-else');
    writeFileSync(file, JSON.stringify({ pid: 1, at: 0, token: first.token }));
    await first.release();
    expect(existsSync(file)).toBe(false);
  });

  it('an empty lock is held during the grace period; an old empty one is junk', async () => {
    await acquireOwnedLock(file).then((l) => l.release());
    writeFileSync(file, '');
    expect(await acquireOwnedLock(file)).toMatchObject({ ok: false, holder: null });
    // "Old" by the clock the lock reads, not by a negative grace: on Windows a file's mtime can read a few ms AHEAD of
    // Date.now(), so `graceMs: -1` left a just-written empty file held (CI run 49386006944, the empty-lock grace test).
    const later = { graceMs: 10_000, now: () => Date.now() + 60_000 };
    expect((await acquireOwnedLock(file, later)).ok).toBe(true);
  });

  it('an old lock held by a live process is never displaced; a dead one is', async () => {
    const target = path.join(dir, 'x.lock');
    writeFileSync(target, JSON.stringify({ pid: 4242, at: 0, token: 't' }));
    expect(await acquireOwnedLock(target, { maxAgeMs: 1, isAlive: () => true })).toMatchObject({ ok: false });
    expect((await acquireOwnedLock(target, { maxAgeMs: 1, isAlive: () => false })).ok).toBe(true);
  });

  it('a young lock whose process is dead is still held until it is old (no early break)', async () => {
    const target = path.join(dir, 'y.lock');
    writeFileSync(target, JSON.stringify({ pid: 4242, at: Date.now(), token: 't' }));
    expect((await acquireOwnedLock(target, { isAlive: () => false })).ok).toBe(false);
  });

  it('processIsAlive: this process yes, nonsense no', () => {
    expect(processIsAlive(process.pid)).toBe(true);
    expect(processIsAlive(0)).toBe(false);
    expect(processIsAlive(-5)).toBe(false);
    expect(processIsAlive(1.5)).toBe(false);
  });
});
