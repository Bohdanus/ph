/**
 * Render-worker message handling (PH-07, PEWORK-86), separated from the Worker global so it can
 * be unit-tested with deterministic interleavings. `render-worker.ts` wires it to `self`.
 *
 * One worker serves one identity (session, document, generation), fixed by `initialize`. It runs
 * operations one at a time from a bounded queue and checks for cancellation between row bands.
 * Rules:
 *  - Nothing but `initialize` is handled before initialization; a second `initialize` with a
 *    different identity is refused (the client starts a new worker for a new generation).
 *  - A message with another identity is answered with `wrong-identity` and otherwise ignored.
 *  - An operation ID is accepted at most once per worker, even after it finishes.
 *  - `accepted` is posted as soon as the worker holds the transferred input, before any work.
 *  - A result is posted only if the operation finished, was not cancelled or released, and
 *    every output sample is finite. The output buffer is transferred; the worker keeps nothing.
 *  - After `dispose` every message is ignored.
 */
import {
  ALGORITHM_VERSIONS,
  type ExecuteRequest,
  type MessageIdentity,
  parseWorkerRequest,
  sameIdentity,
  WORKER_PROTOCOL_VERSION,
  type WorkerErrorCode,
  type WorkerResponse,
} from '../contracts/worker-protocol';
import { runTileOperation } from '../backends/cpu/tile-ops';
import { probeCapabilities, type ProbeEnvironment } from '../backends/capabilities';

export type PostResponse = (message: WorkerResponse, transfer: Transferable[]) => void;

export type RenderWorkerCoreOptions = {
  /** Most operations waiting or running at once; further executes get `queue-full`. */
  maxQueued?: number;
  bandRows?: number;
  /** Lets queued messages (such as cancel) arrive between bands. Defaults to a macrotask. */
  yieldToEvents?: () => Promise<void>;
  /** Overrides the probe environment, for tests. */
  probeEnvironment?: () => ProbeEnvironment;
};

const defaultYield = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

export function createRenderWorkerCore(post: PostResponse, options: RenderWorkerCoreOptions = {}) {
  const maxQueued = options.maxQueued ?? 8;
  const yieldToEvents = options.yieldToEvents ?? defaultYield;
  let identity: MessageIdentity | null = null;
  let disposed = false;
  const queue: ExecuteRequest[] = [];
  const seenOperations = new Set<string>();
  /** Operations whose result must not be posted: cancelled (`true` = reply) or released. */
  const stopped = new Map<string, { reply: boolean }>();
  let running: ExecuteRequest | null = null;
  let pumping = false;

  function error(id: MessageIdentity, operationId: string | null, code: WorkerErrorCode, message: string) {
    post({ ...id, type: 'error', operationId, code, message }, []);
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (!disposed && queue.length > 0) {
        const req = queue.shift() as ExecuteRequest;
        running = req;
        const outcome = await runTileOperation(req.operation, req.input, {
          bandRows: options.bandRows,
          checkpoint: async (completedRows, totalRows) => {
            if (disposed || stopped.has(req.operationId)) return false;
            post({ ...identityOf(req), type: 'progress', operationId: req.operationId, completedRows, totalRows }, []);
            await yieldToEvents();
            return !disposed && !stopped.has(req.operationId);
          },
        });
        running = null;
        if (disposed) return;
        const stop = stopped.get(req.operationId);
        if (stop) {
          stopped.delete(req.operationId);
          if (stop.reply) post({ ...identityOf(req), type: 'cancelled', operationId: req.operationId }, []);
          continue;
        }
        if (outcome.status === 'cancelled') continue; // unreachable without a stop entry; kept for safety
        if (outcome.status === 'non-finite') {
          error(identityOf(req), req.operationId, 'non-finite-output', `non-finite sample at index ${outcome.index}`);
          continue;
        }
        post(
          {
            ...identityOf(req),
            type: 'result',
            operationId: req.operationId,
            algorithmVersion: req.algorithmVersion,
            output: outcome.output,
          },
          [outcome.output.pixels.buffer]
        );
      }
    } finally {
      pumping = false;
    }
  }

  function identityOf(m: MessageIdentity): MessageIdentity {
    return { sessionId: m.sessionId, documentId: m.documentId, generation: m.generation };
  }

  async function handle(raw: unknown): Promise<void> {
    if (disposed) return;
    let req;
    try {
      req = parseWorkerRequest(raw);
    } catch (e) {
      // Without a valid identity the client could not match a reply, so answer only once one exists.
      if (identity) error(identity, null, 'invalid-request', e instanceof Error ? e.message : String(e));
      return;
    }
    const id = identityOf(req);

    if (req.type === 'initialize') {
      if (req.protocolVersion !== WORKER_PROTOCOL_VERSION) {
        error(id, null, 'protocol-mismatch', `worker speaks protocol ${WORKER_PROTOCOL_VERSION}`);
        return;
      }
      if (identity && !sameIdentity(identity, id)) {
        error(id, null, 'wrong-identity', 'worker is already initialized for another identity');
        return;
      }
      identity = id;
      post({ ...id, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION }, []);
      return;
    }
    if (!identity) {
      error(id, req.type === 'execute' ? req.operationId : null, 'not-initialized', 'initialize first');
      return;
    }
    if (!sameIdentity(identity, id)) {
      const opId = 'operationId' in req ? req.operationId : null;
      error(id, opId, 'wrong-identity', 'message identity does not match this worker');
      return;
    }

    switch (req.type) {
      case 'execute': {
        if (seenOperations.has(req.operationId)) {
          error(id, req.operationId, 'duplicate-operation', 'operation ID already used');
          return;
        }
        if (req.algorithmVersion !== ALGORITHM_VERSIONS[req.operation.kind]) {
          error(
            id,
            req.operationId,
            'algorithm-mismatch',
            `worker runs version ${ALGORITHM_VERSIONS[req.operation.kind]}`
          );
          return;
        }
        if (queue.length + (running ? 1 : 0) >= maxQueued) {
          error(id, req.operationId, 'queue-full', `at most ${maxQueued} operations at once`);
          return;
        }
        seenOperations.add(req.operationId);
        post({ ...id, type: 'accepted', operationId: req.operationId }, []);
        queue.push(req);
        void pump();
        return;
      }
      case 'cancel':
      case 'release': {
        const reply = req.type === 'cancel';
        const index = queue.findIndex((q) => q.operationId === req.operationId);
        if (index >= 0) {
          queue.splice(index, 1);
          if (reply) post({ ...id, type: 'cancelled', operationId: req.operationId }, []);
        } else if (running?.operationId === req.operationId) {
          stopped.set(req.operationId, { reply });
        }
        // Unknown or already finished: nothing to stop. The client drops any late reply.
        return;
      }
      case 'probe-capabilities': {
        const report = await probeCapabilities(options.probeEnvironment?.());
        if (!disposed) post({ ...id, type: 'capabilities', requestId: req.requestId, report }, []);
        return;
      }
      case 'dispose': {
        disposed = true;
        queue.length = 0;
        post({ ...id, type: 'disposed' }, []);
        return;
      }
    }
  }

  return { handle };
}
