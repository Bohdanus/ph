import { describe, expect, it } from 'vitest';

import { decideIsolation, SINGLE_THREADED_DEFAULTS, THREADED_POOL_BOUNDS, threadedPoolSize } from '../isolation.ts';
import { makeSnapshot } from './fixtures.ts';

describe('decideIsolation', () => {
  it('is threaded only when the page is cross-origin isolated AND has SharedArrayBuffer', () => {
    const decision = decideIsolation(
      makeSnapshot({ crossOriginIsolated: true, sharedArrayBufferAvailable: true, hardwareConcurrency: 8 })
    );
    expect(decision).toEqual({
      mode: 'threaded',
      workerPoolSize: 4,
      wasmThreads: 4,
      reason: 'cross-origin-isolated-with-shared-array-buffer',
    });
  });

  const singleThreaded: {
    name: string;
    isolated: boolean | null;
    shared: boolean | null;
    reason: string;
  }[] = [
    {
      name: 'a plain localhost server: not isolated',
      isolated: false,
      shared: false,
      reason: 'not-cross-origin-isolated',
    },
    {
      name: 'SharedArrayBuffer exists but the page is not isolated',
      isolated: false,
      shared: true,
      reason: 'not-cross-origin-isolated',
    },
    { name: 'isolated but no SharedArrayBuffer', isolated: true, shared: false, reason: 'no-shared-array-buffer' },
    {
      name: 'isolated and SharedArrayBuffer unchecked',
      isolated: true,
      shared: null,
      reason: 'shared-array-buffer-unknown',
    },
    {
      name: 'isolation unknown, SharedArrayBuffer present',
      isolated: null,
      shared: true,
      reason: 'cross-origin-isolation-unknown',
    },
    { name: 'nothing known', isolated: null, shared: null, reason: 'cross-origin-isolation-unknown' },
  ];

  for (const c of singleThreaded) {
    it(`is single-threaded for ${c.name}`, () => {
      expect(
        decideIsolation(makeSnapshot({ crossOriginIsolated: c.isolated, sharedArrayBufferAvailable: c.shared }))
      ).toEqual({ mode: 'single-threaded', workerPoolSize: 1, wasmThreads: 1, reason: c.reason });
    });
  }

  it('is single-threaded for a missing snapshot', () => {
    for (const none of [null, undefined]) {
      expect(decideIsolation(none)).toEqual({
        mode: 'single-threaded',
        workerPoolSize: 1,
        wasmThreads: 1,
        reason: 'cross-origin-isolation-unknown',
      });
    }
  });

  it('states the single-threaded default explicitly: one worker and one wasm thread', () => {
    expect(SINGLE_THREADED_DEFAULTS).toEqual({ workerPoolSize: 1, wasmThreads: 1 });
    expect(Object.isFrozen(SINGLE_THREADED_DEFAULTS)).toBe(true);
  });

  it('does not treat truthy non-booleans as true', () => {
    const snapshot = { ...makeSnapshot(), crossOriginIsolated: 'true', sharedArrayBufferAvailable: 1 } as never;
    expect(decideIsolation(snapshot).mode).toBe('single-threaded');
    const oneOff = { ...makeSnapshot({ crossOriginIsolated: true }), sharedArrayBufferAvailable: 1 } as never;
    expect(decideIsolation(oneOff).mode).toBe('single-threaded');
  });

  it('is deterministic', () => {
    const snapshot = makeSnapshot({ crossOriginIsolated: true, sharedArrayBufferAvailable: true });
    const first = JSON.stringify(decideIsolation(snapshot));
    for (let i = 0; i < 50; i++) expect(JSON.stringify(decideIsolation(snapshot))).toBe(first);
  });

  it('returns a fresh object each time', () => {
    const snapshot = makeSnapshot();
    const a = decideIsolation(snapshot);
    a.workerPoolSize = 99;
    expect(decideIsolation(snapshot).workerPoolSize).toBe(1);
  });
});

describe('threadedPoolSize', () => {
  const table: [number | null, number][] = [
    [null, 2],
    [1, 2],
    [2, 2],
    [3, 2],
    [4, 3],
    // A fractional core count rounds DOWN before the one core kept for the main thread is taken off.
    [4.9, 3],
    [5, 4],
    [6, 4],
    [8, 4],
    [16, 4],
    [128, 4],
  ];
  for (const [cores, pool] of table) {
    it(`gives ${pool} workers for ${cores} cores`, () => expect(threadedPoolSize(cores)).toBe(pool));
  }

  it('gives the minimum for a value that is not a finite number', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '8' as never, undefined as never]) {
      expect(threadedPoolSize(bad)).toBe(2);
    }
  });

  it('states its bounds', () => {
    expect(THREADED_POOL_BOUNDS).toEqual({ min: 2, max: 4 });
  });

  it('sizes the threaded decision from the snapshot core count', () => {
    const decide = (cores: number | null) =>
      decideIsolation(
        makeSnapshot({ crossOriginIsolated: true, sharedArrayBufferAvailable: true, hardwareConcurrency: cores })
      );
    expect(decide(4).workerPoolSize).toBe(3);
    expect(decide(4).wasmThreads).toBe(3);
    expect(decide(null).workerPoolSize).toBe(2);
  });
});
