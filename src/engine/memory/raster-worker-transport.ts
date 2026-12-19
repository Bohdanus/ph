/**
 * Experimental single-flight worker transport for disposable staging buffers.
 * The caller reserves all input, output and worker scratch bytes before sending. Transfer
 * detaches the input. Never send the sole copy of accepted document pixels. A settled
 * response transfers output ownership to the caller, which must keep it charged until
 * adoption or disposal. Cancellation is a request, and the slot stays busy until reply.
 */
export type WorkerResult =
  | Readonly<{ status: 'completed'; output: ArrayBuffer }>
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'drain-uncertain'; error: unknown }>;

type Request = { type: 'run'; id: number; input: ArrayBuffer; maxOutputBytes: number }
  | { type: 'cancel'; id: number };
type Reply = { type: 'settled'; id: number; status: 'completed'; output: ArrayBuffer }
  | { type: 'settled'; id: number; status: 'cancelled' }
  | { type: 'settled'; id: number; status: 'failed'; message: string }
  | { type: 'settled'; id: number; status: 'drain-uncertain' };

const validSize = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

const ownedWorkers = new WeakSet<Worker>();

export class RasterWorkerTransport {
  private nextId = 1;
  private active = false;
  private broken = false;
  private stopActive: (() => void) | null = null;
  constructor(private readonly worker: Worker, private readonly timeoutMs = 120_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new RangeError('Invalid worker settlement timeout');
    }
    if (ownedWorkers.has(worker)) throw new Error('Worker already has a transport owner');
    ownedWorkers.add(worker);
  }

  /** Termination invalidates the transport. Outstanding resources remain uncertain. */
  terminate(): void {
    this.broken = true;
    this.stopActive?.();
    this.worker.terminate();
  }

  run(input: ArrayBuffer, maxOutputBytes: number, signal?: AbortSignal): Promise<WorkerResult> {
    if (this.broken || this.active || !validSize(maxOutputBytes) || !(input instanceof ArrayBuffer)) {
      return Promise.reject(new Error('Worker transport is unavailable or request is invalid'));
    }
    if (signal?.aborted) return Promise.resolve({ status: 'cancelled' });
    if (!Number.isSafeInteger(this.nextId)) return Promise.reject(new Error('Worker request IDs exhausted'));
    const id = this.nextId++;
    this.active = true;
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => finish({
        status: 'drain-uncertain', error: new Error('Worker settlement timed out'),
      }), this.timeoutMs);
      this.stopActive = () => finish({ status: 'drain-uncertain', error: new Error('Worker terminated') });
      const finish = (result: WorkerResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.stopActive = null;
        this.worker.removeEventListener('message', onMessage);
        this.worker.removeEventListener('error', onError);
        this.worker.removeEventListener('messageerror', onError);
        signal?.removeEventListener('abort', onAbort);
        this.active = false;
        if (result.status === 'drain-uncertain') this.broken = true;
        resolve(result);
      };
      const onError = (error: Event) => finish({ status: 'drain-uncertain', error });
      const onAbort = () => {
        try { this.worker.postMessage({ type: 'cancel', id } satisfies Request); }
        catch (error) { finish({ status: 'drain-uncertain', error }); }
      };
      const onMessage = (event: MessageEvent<unknown>) => {
        const reply = event.data as Partial<Reply> | null;
        if (!reply || reply.type !== 'settled' || reply.id !== id) return;
        if (reply.status === 'completed') {
          if (!(reply.output instanceof ArrayBuffer) || reply.output.byteLength > maxOutputBytes) {
            finish({ status: 'drain-uncertain', error: new Error('Invalid worker output') });
          } else if (signal?.aborted) {
            finish({ status: 'cancelled' });
          } else {
            finish({ status: 'completed', output: reply.output });
          }
        } else if (reply.status === 'drain-uncertain') {
          finish({ status: 'drain-uncertain', error: new Error('Worker could not confirm drain') });
        } else if (reply.status === 'cancelled') finish({ status: 'cancelled' });
        else if (reply.status === 'failed' && typeof reply.message === 'string') {
          finish(signal?.aborted ? { status: 'cancelled' } : { status: 'failed', message: reply.message });
        } else finish({ status: 'drain-uncertain', error: new Error('Invalid worker reply') });
      };
      this.worker.addEventListener('message', onMessage);
      this.worker.addEventListener('error', onError);
      this.worker.addEventListener('messageerror', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.worker.postMessage({ type: 'run', id, input, maxOutputBytes } satisfies Request, [input]);
        if (signal?.aborted) onAbort();
      } catch (error) {
        finish({ status: 'drain-uncertain', error });
      }
    });
  }
}

/**
 * Install on a dedicated worker endpoint. The handler must await every GPU/worker operation
 * and drain temporary resources before settling, including on abort or failure. If it cannot
 * establish drain, it must throw WorkerDrainUncertain. No detached tasks are permitted.
 */
export class WorkerDrainUncertain extends Error {}

export interface RasterWorkerEndpoint {
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export function installRasterWorker(
  endpoint: RasterWorkerEndpoint,
  process: (input: ArrayBuffer, signal: AbortSignal, maxOutputBytes: number) => Promise<ArrayBuffer>
): void {
  let active: { id: number; controller: AbortController } | null = null;
  endpoint.addEventListener('message', (event) => {
    const message = event.data as Partial<Request> | null;
    if (!message || !Number.isSafeInteger(message.id) || (message.id as number) < 1) return;
    if (message.type === 'cancel') {
      if (active?.id === message.id) active.controller.abort();
      return;
    }
    if (message.type !== 'run' || active || !(message.input instanceof ArrayBuffer) ||
        !validSize(message.maxOutputBytes)) return;
    const id = message.id as number;
    const controller = new AbortController();
    active = { id, controller };
    const input = message.input;
    const limit = message.maxOutputBytes;
    void (async () => {
      try {
        const output = await process(input, controller.signal, limit);
        if (controller.signal.aborted) {
          endpoint.postMessage({ type: 'settled', id, status: 'cancelled' } satisfies Reply);
        } else {
          if (!(output instanceof ArrayBuffer) || output.byteLength > limit) {
            throw new WorkerDrainUncertain('Worker output exceeds its admitted bound');
          }
          endpoint.postMessage({ type: 'settled', id, status: 'completed', output } satisfies Reply, [output]);
        }
      } catch (error) {
        if (error instanceof WorkerDrainUncertain) {
          endpoint.postMessage({ type: 'settled', id, status: 'drain-uncertain' } satisfies Reply);
        } else {
          endpoint.postMessage({ type: 'settled', id, status: 'failed',
            message: error instanceof Error ? error.message : 'Worker processing failed' } satisfies Reply);
        }
      } finally {
        active = null;
      }
    })();
  });
}
