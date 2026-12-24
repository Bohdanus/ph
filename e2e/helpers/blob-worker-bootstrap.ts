/**
 * Owns object URLs used by E2E worker wrappers. A URL stays alive until the wrapper has executed,
 * the worker reports a startup error, or the worker is terminated. Revocation is idempotent and
 * tied to one worker's URL so a late event from an older worker cannot affect a replacement.
 */
export type BlobWorkerUrlTracker = {
  created: string[];
  revoked: string[];
};

export type BlobWorkerFactory = (url: string, options: WorkerOptions) => Worker;

export function createBlobWorkerUrlTracker(): BlobWorkerUrlTracker {
  return { created: [], revoked: [] };
}

export function createTrackedBlobModuleWorker(
  source: string,
  name: string,
  tracker: BlobWorkerUrlTracker,
  workerFactory: BlobWorkerFactory = (url, options) => new Worker(url, options)
): Worker {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  tracker.created.push(url);

  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    tracker.revoked.push(url);
    URL.revokeObjectURL(url);
  };

  let worker: Worker;
  try {
    worker = workerFactory(url, { type: 'module', name });
  } catch (error) {
    revoke();
    throw error;
  }

  const cleanup = () => {
    worker.removeEventListener('message', onMessage);
    worker.removeEventListener('error', onStartupError);
    worker.removeEventListener('messageerror', onStartupError);
    revoke();
  };
  const onMessage = (event: MessageEvent<unknown>) => {
    if (event.data !== null && typeof event.data === 'object' && (event.data as { type?: unknown }).type === 'ready') {
      cleanup();
    }
  };
  const onStartupError = () => cleanup();
  const nativeTerminate = worker.terminate.bind(worker);
  try {
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onStartupError);
    worker.addEventListener('messageerror', onStartupError);
    Object.defineProperty(worker, 'terminate', {
      configurable: true,
      writable: true,
      value: () => {
        cleanup();
        nativeTerminate();
      },
    });
  } catch (error) {
    cleanup();
    nativeTerminate();
    throw error;
  }
  return worker;
}
