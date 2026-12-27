/**
 * An in-memory Web Locks manager with the semantics the recovery slot depends on (PEWORK-1651): exclusive per name, FIFO,
 * a blocking request waits for the holder, `ifAvailable` answers `null` at once, an abort signal removes a queued request
 * with an `AbortError`, and a grant is delivered asynchronously. `crash` is the platform's release of a holder whose page
 * is gone: the lock is freed and the holder's callback promise is never settled.
 *
 * One manager is one browser profile: two providers that share it are two tabs of one origin, two managers are two
 * profiles.
 */

type LockCallback = (lock: { name: string; mode: 'exclusive' } | null) => unknown;

interface RequestOptions {
  mode?: 'exclusive' | 'shared';
  ifAvailable?: boolean;
  signal?: AbortSignal;
}

interface Entry {
  name: string;
  callback: LockCallback;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onAbort?: () => void;
}

export class StrictWebLocks {
  private readonly holders = new Map<string, Entry>();
  private readonly queues = new Map<string, Entry[]>();
  /** Every grant, in order, by lock name. */
  readonly grants: string[] = [];

  request(
    name: string,
    optionsOrCallback: RequestOptions | LockCallback,
    maybeCallback?: LockCallback
  ): Promise<unknown> {
    const options: RequestOptions = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    if (!callback) return Promise.reject(new TypeError('A lock callback is required'));
    if (options.signal?.aborted) return Promise.reject(new DOMException('The request was aborted', 'AbortError'));
    return new Promise<unknown>((resolve, reject) => {
      const entry: Entry = { name, callback, signal: options.signal, resolve, reject };
      if (options.ifAvailable && this.holders.has(name)) {
        queueMicrotask(() => {
          Promise.resolve()
            .then(() => callback(null))
            .then(resolve, reject);
        });
        return;
      }
      if (options.signal) {
        entry.onAbort = () => {
          const queue = this.queues.get(name) ?? [];
          const index = queue.indexOf(entry);
          if (index < 0) return;
          queue.splice(index, 1);
          reject(new DOMException('The request was aborted', 'AbortError'));
        };
        options.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      const queue = this.queues.get(name) ?? [];
      queue.push(entry);
      this.queues.set(name, queue);
      this.pump(name);
    });
  }

  query(): Promise<{ held: Array<{ name: string }>; pending: Array<{ name: string }> }> {
    return Promise.resolve({
      held: [...this.holders.keys()].map((name) => ({ name })),
      pending: [...this.queues.entries()].flatMap(([name, queue]) => queue.map(() => ({ name }))),
    });
  }

  /** Whether some page holds the lock. */
  isHeld(name: string): boolean {
    return this.holders.has(name);
  }

  /** How many requests wait for the lock. */
  waiting(name: string): number {
    return (this.queues.get(name) ?? []).length;
  }

  /** The holder's page is gone (a crash, a killed tab): the lock is freed and nobody is told. */
  crash(name: string): void {
    const holder = this.holders.get(name);
    if (!holder) return;
    this.holders.delete(name);
    this.pump(name);
  }

  private pump(name: string): void {
    if (this.holders.has(name)) return;
    const queue = this.queues.get(name) ?? [];
    const next = queue.shift();
    if (!next) return;
    if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
    this.holders.set(name, next);
    this.grants.push(name);
    queueMicrotask(() => {
      // Crashed between the grant and its delivery: the page never saw it.
      if (this.holders.get(name) !== next) return;
      let outcome: Promise<unknown>;
      try {
        outcome = Promise.resolve(next.callback({ name, mode: 'exclusive' }));
      } catch (error) {
        outcome = Promise.reject(error);
      }
      const free = () => {
        // A crash already freed it; a settled callback of a crashed holder frees nothing.
        if (this.holders.get(name) !== next) return false;
        this.holders.delete(name);
        return true;
      };
      outcome.then(
        (value) => {
          if (free()) {
            next.resolve(value);
            this.pump(name);
          }
        },
        (reason) => {
          if (free()) {
            next.reject(reason);
            this.pump(name);
          }
        }
      );
    });
  }
}

/** Installs a manager as `navigator.locks` (or removes it with `undefined`) and returns the way to put things back. */
export function installWebLocks(manager: StrictWebLocks | { request: unknown } | undefined): () => void {
  const original = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: manager });
  return () => {
    if (original) Object.defineProperty(navigator, 'locks', original);
    else Reflect.deleteProperty(navigator, 'locks');
  };
}
