import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlobWorkerUrlTracker, createTrackedBlobModuleWorker } from '../blob-worker-bootstrap';

type WorkerListener = EventListenerOrEventListenerObject;

function makeWorker(options: { failOnAdd?: string; lockTerminate?: boolean } = {}) {
  const listeners = new Map<string, Set<WorkerListener>>();
  const nativeTerminate = vi.fn();
  const addEventListener = vi.fn((type: string, listener: WorkerListener) => {
    if (type === options.failOnAdd) throw new Error(`could not add ${type}`);
    const current = listeners.get(type) ?? new Set<WorkerListener>();
    current.add(listener);
    listeners.set(type, current);
  });
  const removeEventListener = vi.fn((type: string, listener: WorkerListener) => {
    listeners.get(type)?.delete(listener);
  });
  const worker = {
    addEventListener,
    removeEventListener,
    terminate: nativeTerminate,
  } as unknown as Worker;

  if (options.lockTerminate) {
    Object.defineProperty(worker, 'terminate', {
      configurable: false,
      writable: false,
      value: nativeTerminate,
    });
  }

  return {
    worker,
    addEventListener,
    removeEventListener,
    nativeTerminate,
    dispatch(type: string, event: unknown = {}) {
      for (const listener of listeners.get(type) ?? []) {
        if (typeof listener === 'function') listener(event as Event);
        else listener.handleEvent(event as Event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function installUrl() {
  let nextUrl = 0;
  const createObjectURL = vi.fn(() => {
    nextUrl += 1;
    return `blob:worker/${nextUrl}`;
  });
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
  return { createObjectURL, revokeObjectURL };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tracked Blob module worker URL lifecycle', () => {
  it('keeps the URL until ready, then revokes once while preserving native termination', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker();
    const workerFactory = vi.fn(() => fake.worker);

    const worker = createTrackedBlobModuleWorker(
      'self.postMessage({ type: "ready" })',
      'render',
      tracker,
      workerFactory
    );

    expect(urls.createObjectURL).toHaveBeenCalledOnce();
    expect(workerFactory).toHaveBeenCalledWith('blob:worker/1', { type: 'module', name: 'render' });
    expect(tracker.created).toEqual(['blob:worker/1']);
    expect(tracker.revoked).toEqual([]);
    expect(fake.listenerCount('message')).toBe(1);

    fake.dispatch('message', { data: { type: 'progress' } });
    fake.dispatch('message', { data: null });
    expect(urls.revokeObjectURL).not.toHaveBeenCalled();

    fake.dispatch('message', { data: { type: 'ready' } });
    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
    expect(fake.listenerCount('message')).toBe(0);
    expect(fake.listenerCount('error')).toBe(0);
    expect(fake.listenerCount('messageerror')).toBe(0);
    expect(fake.nativeTerminate).not.toHaveBeenCalled();

    worker.terminate();
    expect(fake.nativeTerminate).toHaveBeenCalledOnce();
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('revokes on termination before the ready message', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker();

    const worker = createTrackedBlobModuleWorker('source', 'render', tracker, () => fake.worker);
    worker.terminate();

    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
    expect(fake.nativeTerminate).toHaveBeenCalledOnce();
    expect(fake.listenerCount('message')).toBe(0);
    expect(fake.listenerCount('error')).toBe(0);
    expect(fake.listenerCount('messageerror')).toBe(0);
  });

  it.each(['error', 'messageerror'])('revokes on the startup %s event', (type) => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker();

    createTrackedBlobModuleWorker('source', 'render', tracker, () => fake.worker);
    fake.dispatch(type);

    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
    expect(fake.listenerCount('message')).toBe(0);
    expect(fake.listenerCount('error')).toBe(0);
    expect(fake.listenerCount('messageerror')).toBe(0);
  });

  it('revokes and rethrows when worker creation fails', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const failure = new Error('worker constructor failed');

    expect(() =>
      createTrackedBlobModuleWorker('source', 'render', tracker, () => {
        throw failure;
      })
    ).toThrow(failure);

    expect(tracker.created).toEqual(['blob:worker/1']);
    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('removes all partially registered listeners when setup fails', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker({ failOnAdd: 'messageerror' });

    expect(() => createTrackedBlobModuleWorker('source', 'render', tracker, () => fake.worker)).toThrow(
      'could not add messageerror'
    );

    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
    expect(fake.nativeTerminate).toHaveBeenCalledOnce();
    expect(fake.listenerCount('message')).toBe(0);
    expect(fake.listenerCount('error')).toBe(0);
    expect(fake.listenerCount('messageerror')).toBe(0);
  });

  it('cleans up when the terminate override cannot be installed', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker({ lockTerminate: true });

    expect(() => createTrackedBlobModuleWorker('source', 'render', tracker, () => fake.worker)).toThrow();

    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
    expect(fake.nativeTerminate).toHaveBeenCalledOnce();
    expect(fake.listenerCount('message')).toBe(0);
    expect(fake.listenerCount('error')).toBe(0);
    expect(fake.listenerCount('messageerror')).toBe(0);
  });

  it('keeps a replacement worker URL alive when the older worker finishes late', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const older = makeWorker();
    const replacement = makeWorker();

    createTrackedBlobModuleWorker('older source', 'older', tracker, () => older.worker);
    createTrackedBlobModuleWorker('replacement source', 'replacement', tracker, () => replacement.worker);

    older.dispatch('message', { data: { type: 'ready' } });

    expect(tracker.created).toEqual(['blob:worker/1', 'blob:worker/2']);
    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
    expect(urls.revokeObjectURL).toHaveBeenCalledWith('blob:worker/1');
    expect(replacement.listenerCount('message')).toBe(1);

    replacement.dispatch('message', { data: { type: 'ready' } });
    expect(tracker.revoked).toEqual(['blob:worker/1', 'blob:worker/2']);
    expect(urls.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('uses the browser Worker constructor when no factory is provided', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker();
    const WorkerConstructor = vi.fn(function WorkerConstructor() {
      return fake.worker;
    });
    vi.stubGlobal('Worker', WorkerConstructor);

    const worker = createTrackedBlobModuleWorker('source', 'render', tracker);

    expect(WorkerConstructor).toHaveBeenCalledWith('blob:worker/1', { type: 'module', name: 'render' });
    expect(worker).toBe(fake.worker);
    expect(urls.revokeObjectURL).not.toHaveBeenCalled();
    worker.terminate();
    expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
  });
});
