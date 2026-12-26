/**
 * A hand-written IndexedDB double for the keyed recovery storage tests (the repository carries no fake-indexeddb).
 *
 * Event loop: every request execution, request event, commit, abort event and complete event is one queued task; the
 * tasks run in creation order and the promise queue is flushed between two tasks, as a browser does. Nothing here
 * uses a timer, so a run is the same on every machine. A call that is still pending once the queue is empty has no
 * event left to settle it: that is what `settled` reports as a hang.
 *
 * Model: transactions on one database run one at a time in creation order; writes go to a working copy that is applied
 * only on commit; an abort throws the copy away, cancels the pending requests with an AbortError each and then fires
 * `abort`; a request error that nobody cancels aborts the transaction with that error. A request may only be placed
 * while the transaction is active (in its creation turn or inside one of its own request callbacks).
 * What it cannot show: real storage, structured-clone cost, quota arithmetic, cross-process ordering, browser event
 * quirks beyond the ones the fault plans below spell out, or two real connections (callers share one queue).
 */

export type FakeOp = 'get' | 'put' | 'add' | 'delete';
export type LateEvent = 'abort' | 'complete' | 'both' | 'error';

export type FakePlan = {
  /** `db.transaction()` throws this. */
  transactionThrows?: DOMException;
  /** `tx.objectStore()` throws this. */
  objectStoreThrows?: DOMException;
  /** The store method throws this synchronously (a quota injected at admission, a clone error). */
  throwAt?: { op: FakeOp; error: DOMException };
  /**
   * The request fails with `error`. `abort` (default): no handler cancels it, so the transaction aborts with that error.
   * `prevented`: a database level handler cancels it and the transaction goes on. `force-closed`: the error event and
   * nothing after it, as a connection the browser closes can do; connection and every queued transaction are stuck.
   */
  failAt?: { op: FakeOp; error: DOMException; mode?: 'abort' | 'prevented' | 'force-closed' };
  /** `tx.error` while a force-closed error event is delivered. */
  forceTxError?: DOMException | null;
  /** An explicit `tx.abort()` right after this request succeeded. */
  abortAfter?: FakeOp;
  /** The commit fails: the transaction aborts with this as its error (a quota that bites at commit). */
  commitError?: DOMException;
  /** Extra terminal events delivered after a force-closed transaction was left hanging. */
  late?: LateEvent;
  /** Extra terminal events delivered after a normal complete or abort. */
  dup?: LateEvent;
};

type FakeEvent = {
  type: string;
  target: unknown;
  defaultPrevented: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
};
type Handler = ((event: FakeEvent) => void) | null;
type FakeRequest = {
  op: FakeOp;
  key: unknown;
  value: unknown;
  result: unknown;
  error: DOMException | null;
  readyState: 'pending' | 'done';
  onsuccess: Handler;
  onerror: Handler;
  addEventListener: (type: 'success' | 'error', listener: (event: FakeEvent) => void) => void;
  listeners: Record<'success' | 'error', ((event: FakeEvent) => void)[]>;
};
export type FakeTx = {
  id: number;
  mode: IDBTransactionMode;
  plan: FakePlan;
  pending: FakeRequest[];
  started: boolean;
  finished: boolean;
  hung: boolean;
  active: boolean;
  error: DOMException | null;
  outcome: 'open' | 'complete' | 'abort' | 'hung';
  working: Map<string, unknown> | null;
  onerror: Handler;
  onabort: Handler;
  oncomplete: Handler;
  abort: () => void;
  objectStore: (name: string) => unknown;
};

const dom = (name: string, message = name) => new DOMException(message, name);

/** Structured clone for the plain rows of these tests; detached buffers and functions fail like the browser's. */
export function cloneRow<T>(value: T): T {
  if (value instanceof ArrayBuffer) {
    if ((value as ArrayBuffer & { detached?: boolean }).detached)
      throw dom('DataCloneError', 'ArrayBuffer is detached');
    return value.slice(0) as T;
  }
  if (typeof value === 'function') throw dom('DataCloneError', 'A function could not be cloned');
  if (Array.isArray(value)) return value.map(cloneRow) as T;
  if (value && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) copy[key] = cloneRow(entry);
    return copy as T;
  }
  return value;
}

export function createFakeIdb(options: { storeName?: string; rows?: Record<string, unknown>[] } = {}) {
  const storeName = options.storeName ?? 'documents';
  const data = new Map<string, unknown>();
  for (const row of options.rows ?? []) data.set(String((row as { key: unknown }).key), cloneRow(row));
  const tasks: (() => void)[] = [];
  const queue: FakeTx[] = [];
  const state = {
    data,
    closed: false,
    forceClosed: false,
    nextPlan: null as FakePlan | null,
    transactions: [] as FakeTx[],
    log: [] as string[],
    /** Called for every request error event after the transaction's own handler; may cancel the abort. */
    errorHook: null as ((event: FakeEvent) => void) | null,
  };
  const task = (fn: () => void) => void tasks.push(fn);

  const makeEvent = (type: string, target: unknown): FakeEvent => ({
    type,
    target,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  });
  const makeRequest = (op: FakeOp, key: unknown, value?: unknown): FakeRequest => {
    const request: FakeRequest = {
      op,
      key,
      value,
      result: undefined,
      error: null,
      readyState: 'pending',
      onsuccess: null,
      onerror: null,
      listeners: { success: [], error: [] },
      addEventListener(type, listener) {
        request.listeners[type].push(listener);
      },
    };
    return request;
  };

  function advance() {
    if (state.forceClosed) return;
    const next = queue[0];
    if (next && !next.started) start(next);
  }
  function start(tx: FakeTx) {
    tx.started = true;
    tx.working = new Map([...data].map(([key, row]) => [key, cloneRow(row)]));
    scheduleNext(tx);
  }
  function scheduleNext(tx: FakeTx) {
    task(() => {
      if (tx.finished || tx.hung) return;
      const request = tx.pending.shift();
      if (request) execute(tx, request);
      else commit(tx);
    });
  }
  function leave(tx: FakeTx) {
    const at = queue.indexOf(tx);
    if (at >= 0) queue.splice(at, 1);
    advance();
  }
  function dispatchRequest(tx: FakeTx, request: FakeRequest, type: 'success' | 'error') {
    const event = makeEvent(type, request);
    tx.active = true;
    let thrown: unknown;
    try {
      (type === 'success' ? request.onsuccess : request.onerror)?.(event);
      for (const listener of request.listeners[type]) listener(event);
      if (type === 'error') {
        tx.onerror?.(event);
        state.errorHook?.(event);
      }
    } catch (cause) {
      thrown = cause;
    }
    tx.active = false;
    if (thrown !== undefined) {
      state.log.push('handler-threw');
      if (!tx.finished && !tx.hung) abortTx(tx, dom('AbortError', 'A handler threw'));
    }
    return event;
  }
  function execute(tx: FakeTx, request: FakeRequest) {
    const plan = tx.plan;
    const fail = plan.failAt && plan.failAt.op === request.op ? plan.failAt : null;
    let natural: DOMException | null = null;
    if (!fail && request.op === 'add' && tx.working?.has(String(request.key)))
      natural = dom('ConstraintError', 'Key already exists');
    if (fail || natural) {
      request.readyState = 'done';
      request.error = (fail?.error ?? natural) as DOMException;
      const mode = fail?.mode ?? 'abort';
      if (mode === 'force-closed') {
        tx.error = plan.forceTxError ?? null;
        forceClose(tx, request);
        return;
      }
      if (mode === 'prevented') state.errorHook = (event) => event.preventDefault();
      const event = dispatchRequest(tx, request, 'error');
      if (mode === 'prevented') state.errorHook = null;
      if (tx.finished || tx.hung) return;
      if (event.defaultPrevented) scheduleNext(tx);
      else abortTx(tx, request.error);
      return;
    }
    try {
      const working = tx.working as Map<string, unknown>;
      if (request.op === 'get')
        request.result = working.has(String(request.key)) ? cloneRow(working.get(String(request.key))) : undefined;
      else if (request.op === 'delete') working.delete(String(request.key));
      else {
        working.set(String(request.key), cloneRow(request.value));
        request.result = request.key;
      }
    } catch (cause) {
      request.readyState = 'done';
      request.error = cause as DOMException;
      const event = dispatchRequest(tx, request, 'error');
      if (!event.defaultPrevented && !tx.finished) abortTx(tx, cause as DOMException);
      return;
    }
    request.readyState = 'done';
    dispatchRequest(tx, request, 'success');
    if (tx.finished || tx.hung) return;
    if (plan.abortAfter === request.op) {
      abortTx(tx, null);
      return;
    }
    scheduleNext(tx);
  }
  function commit(tx: FakeTx) {
    if (tx.finished || tx.hung) return;
    if (tx.plan.commitError) {
      abortTx(tx, tx.plan.commitError);
      return;
    }
    if (tx.mode === 'readwrite') {
      data.clear();
      for (const [key, row] of tx.working as Map<string, unknown>) data.set(key, row);
    }
    tx.finished = true;
    tx.outcome = 'complete';
    task(() => {
      tx.oncomplete?.(makeEvent('complete', tx));
      if (tx.plan.dup) lateEvents(tx, tx.plan.dup);
      leave(tx);
    });
  }
  function abortTx(tx: FakeTx, error: DOMException | null) {
    if (tx.finished) throw dom('InvalidStateError', 'The transaction has finished.');
    tx.finished = true;
    tx.outcome = 'abort';
    tx.error = error;
    for (const request of tx.pending.splice(0)) {
      task(() => {
        request.readyState = 'done';
        request.error = dom('AbortError', 'Request aborted');
        dispatchRequest(tx, request, 'error');
      });
    }
    task(() => {
      tx.onabort?.(makeEvent('abort', tx));
      if (tx.plan.dup) lateEvents(tx, tx.plan.dup);
      leave(tx);
    });
  }
  function forceClose(tx: FakeTx, request: FakeRequest) {
    state.forceClosed = true;
    state.closed = true;
    tx.hung = true;
    tx.outcome = 'hung';
    dispatchRequest(tx, request, 'error');
    if (tx.plan.late) lateEvents(tx, tx.plan.late);
    for (const queued of queue.slice()) {
      if (queued === tx || queued.hung || queued.finished) continue;
      queued.hung = true;
      queued.outcome = 'hung';
      const pending = queued.pending[0] ?? makeRequest('get', 'x');
      pending.error = dom('AbortError', 'Connection is closing');
      task(() => {
        queued.started = true;
        dispatchRequest(queued, pending, 'error');
        if (queued.plan.late) lateEvents(queued, queued.plan.late);
      });
    }
  }
  function lateEvents(tx: FakeTx, late: LateEvent) {
    for (const kind of late === 'both' ? (['abort', 'complete'] as const) : [late]) {
      task(() => {
        if (kind === 'abort') tx.onabort?.(makeEvent('abort', tx));
        else if (kind === 'complete') tx.oncomplete?.(makeEvent('complete', tx));
        else {
          const request = makeRequest('get', 'x');
          request.error = dom('AbortError', 'A late request error');
          tx.onerror?.(makeEvent('error', request));
        }
        state.log.push('late-' + kind);
      });
    }
  }

  const database = {
    transaction(name: string, mode: IDBTransactionMode = 'readonly'): FakeTx {
      const plan = state.nextPlan ?? {};
      state.nextPlan = null;
      if (state.closed) throw dom('InvalidStateError', 'The database connection is closing.');
      if (plan.transactionThrows) throw plan.transactionThrows;
      if (name !== storeName) throw dom('NotFoundError', 'No such object store');
      const tx: FakeTx = {
        id: state.transactions.length + 1,
        mode,
        plan,
        pending: [],
        started: false,
        finished: false,
        hung: false,
        active: true,
        error: null,
        outcome: 'open',
        working: null,
        onerror: null,
        onabort: null,
        oncomplete: null,
        abort() {
          abortTx(tx, null);
        },
        objectStore(requested: string) {
          if (plan.objectStoreThrows) throw plan.objectStoreThrows;
          if (requested !== storeName) throw dom('NotFoundError', 'No such object store');
          const place = (op: FakeOp, key: unknown, value?: unknown) => {
            if (!tx.active || tx.finished || tx.hung)
              throw dom('TransactionInactiveError', 'The transaction is not active.');
            if (op !== 'get' && mode === 'readonly') throw dom('ReadOnlyError', 'The transaction is read only.');
            if (plan.throwAt && plan.throwAt.op === op) throw plan.throwAt.error;
            const request = makeRequest(op, key, value);
            tx.pending.push(request);
            return request;
          };
          return {
            get: (key: unknown) => place('get', key),
            delete: (key: unknown) => place('delete', key),
            add: (value: { key: unknown }) => {
              const copy = cloneRow(value);
              return place('add', copy.key, copy);
            },
            put: (value: { key: unknown }) => {
              const copy = cloneRow(value);
              return place('put', copy.key, copy);
            },
          };
        },
      };
      state.transactions.push(tx);
      queue.push(tx);
      task(() => {
        tx.active = false;
      });
      advance();
      return tx;
    },
    close() {
      state.closed = true;
    },
  };

  const flush = async () => {
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
  };
  /** Runs the queued tasks to exhaustion; promise continuations run between two tasks. */
  async function drain() {
    await flush();
    while (tasks.length) {
      (tasks.shift() as () => void)();
      await flush();
    }
  }
  /** The call's value once every event has been delivered, or 'hang' when nothing is left to settle it. */
  async function settled<T>(promise: Promise<T>): Promise<T | 'hang'> {
    let done = false;
    let value: T | undefined;
    let rejection: unknown;
    let rejected = false;
    promise.then(
      (result) => {
        done = true;
        value = result;
      },
      (cause) => {
        rejected = true;
        rejection = cause;
      }
    );
    await drain();
    if (rejected) throw rejection;
    return done ? (value as T) : 'hang';
  }

  return { db: database as unknown as IDBDatabase, state, data, drain, settled };
}
