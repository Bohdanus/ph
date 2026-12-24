// Gaps in blob-worker-bootstrap.unit.test.ts that an independent review of PEWORK-1279 found by mutating
// e2e/helpers/blob-worker-bootstrap.ts: the Blob MIME type of the wrapper, the non-object message data guard, the property
// flags of the terminate override, and the native terminate staying bound to its worker. Pure call-order swaps stay unpinned
// on purpose: they are unobservable unless a cleanup step throws, which only a synthetic fault can cause.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlobWorkerUrlTracker, createTrackedBlobModuleWorker } from '../blob-worker-bootstrap';

type Listener = EventListenerOrEventListenerObject;

function makeWorker() {
  const listeners = new Map<string, Set<Listener>>();
  const receivers: unknown[] = [];
  const worker = {
    addEventListener: vi.fn((type: string, listener: Listener) => {
      const current = listeners.get(type) ?? new Set<Listener>();
      current.add(listener);
      listeners.set(type, current);
    }),
    removeEventListener: vi.fn((type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener);
    }),
    // A plain function (not vi.fn) so `this` is observable: a real Worker throws "Illegal invocation" when unbound.
    terminate(this: unknown) {
      receivers.push(this);
    },
  } as unknown as Worker;
  return {
    worker,
    receivers,
    dispatch(type: string, event: unknown = {}) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        if (typeof listener === 'function') listener(event as Event);
        else listener.handleEvent(event as Event);
      }
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

function installUrl() {
  let next = 0;
  const createObjectURL = vi.fn((_blob: unknown) => `blob:worker/${++next}`);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
  return { createObjectURL, revokeObjectURL };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tracked Blob module worker: review gaps (PEWORK-1279)', () => {
  it('wraps the source in a JavaScript Blob, which module workers require', () => {
    const constructed: { parts: unknown[]; options: unknown }[] = [];
    class RecordingBlob {
      constructor(parts: unknown[], options: unknown) {
        constructed.push({ parts, options });
      }
    }
    vi.stubGlobal('Blob', RecordingBlob);
    const urls = installUrl();

    createTrackedBlobModuleWorker('import "x";', 'render', createBlobWorkerUrlTracker(), () => makeWorker().worker);

    expect(constructed).toEqual([{ parts: ['import "x";'], options: { type: 'text/javascript' } }]);
    expect(urls.createObjectURL.mock.calls[0][0]).toBeInstanceOf(RecordingBlob);
  });

  it.each([
    ['undefined (a worker that posts undefined)', undefined],
    ['the string "ready"', 'ready'],
    ['a number', 42],
    ['an array', []],
    ['an object with another type', { type: 'readyish' }],
    ['an object without a type', {}],
    ['a ready type that is not a string', { type: ['ready'] }],
  ])('does not revoke, and does not throw, for message data that is %s', (_label, data) => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker();
    createTrackedBlobModuleWorker('source', 'render', tracker, () => fake.worker);

    expect(() => fake.dispatch('message', { data })).not.toThrow();

    expect(tracker.revoked).toEqual([]);
    expect(urls.revokeObjectURL).not.toHaveBeenCalled();
    expect(fake.listenerCount('message')).toBe(1);
  });

  it('calls the native terminate with the worker as receiver', () => {
    installUrl();
    const fake = makeWorker();
    const worker = createTrackedBlobModuleWorker('source', 'render', createBlobWorkerUrlTracker(), () => fake.worker);

    worker.terminate();

    expect(fake.receivers).toHaveLength(1);
    expect(fake.receivers[0]).toBe(fake.worker);
  });

  it('leaves the terminate override replaceable and reconfigurable, like the prototype method it shadows', () => {
    installUrl();
    const fake = makeWorker();
    const worker = createTrackedBlobModuleWorker('source', 'render', createBlobWorkerUrlTracker(), () => fake.worker);

    expect(Object.getOwnPropertyDescriptor(worker, 'terminate')).toMatchObject({ configurable: true, writable: true });
    const spy = vi.fn();
    expect(() => {
      worker.terminate = spy; // strict mode throws on a non-writable property; test doubles do this routinely
    }).not.toThrow();
    worker.terminate();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['error, terminate, terminate', ['error', 'terminate', 'terminate']],
    ['terminate, error, ready', ['terminate', 'error', 'ready']],
    ['ready, error, terminate, terminate', ['ready', 'error', 'terminate', 'terminate']],
  ])('revokes exactly once for the event order %s', (_label, steps) => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const fake = makeWorker();
    const worker = createTrackedBlobModuleWorker('source', 'render', tracker, () => fake.worker);

    for (const step of steps) {
      if (step === 'terminate') worker.terminate();
      else if (step === 'error') fake.dispatch('error');
      else fake.dispatch('message', { data: { type: 'ready' } });
    }

    expect(tracker.revoked).toEqual(['blob:worker/1']);
    expect(urls.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('keeps each worker on its own URL when the replacement is terminated first', () => {
    const urls = installUrl();
    const tracker = createBlobWorkerUrlTracker();
    const older = makeWorker();
    const replacement = makeWorker();
    createTrackedBlobModuleWorker('older', 'older', tracker, () => older.worker);
    const replacementWorker = createTrackedBlobModuleWorker(
      'replacement',
      'replacement',
      tracker,
      () => replacement.worker
    );

    replacementWorker.terminate();
    expect(tracker.revoked).toEqual(['blob:worker/2']);

    older.dispatch('error');
    expect(tracker.revoked).toEqual(['blob:worker/2', 'blob:worker/1']);
    expect(urls.revokeObjectURL.mock.calls.map((c) => c[0])).toEqual(['blob:worker/2', 'blob:worker/1']);
  });
});
