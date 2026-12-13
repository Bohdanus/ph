/**
 * Test-only stand-in for a Worker: runs `createRenderWorkerCore` in the same thread but passes
 * every message through `structuredClone` with its transfer list, so buffers detach exactly as
 * they would across a real postMessage. Delivery is held in two queues the test drains by hand,
 * which makes interleavings deterministic. An attached canvas is passed as the same object.
 */
import { createRenderWorkerCore, type RenderWorkerCoreOptions } from '../render-worker-core';
import type { WorkerLike } from '../render-client';
import type { WorkerRequest, WorkerResponse } from '../../contracts/worker-protocol';

export type Loopback = WorkerLike & {
  /** Messages posted by the client, not yet handled by the worker core. */
  toWorker: unknown[];
  /** Messages posted by the core, not yet delivered to the client. */
  toClient: unknown[];
  terminated: boolean;
  /** Hands every queued client message to the core, waiting for each to be handled. */
  deliverToWorker(): Promise<void>;
  /** Delivers queued core messages to the client, oldest first. */
  deliverToClient(count?: number): void;
  /** Runs both directions until nothing is left, yielding to timers between rounds. */
  settle(): Promise<void>;
  /** What the core's tile store holds now. */
  tileStoreStats(): { entries: number; bytes: number; evictions: number };
};

export function createLoopback(options: RenderWorkerCoreOptions = {}): Loopback {
  const lb: Loopback = {
    toWorker: [],
    toClient: [],
    terminated: false,
    onmessage: null,
    onerror: null,
    postMessage(message: WorkerRequest, transfer: Transferable[]) {
      if (lb.terminated) return;
      if (message.type === 'attach-canvas') {
        // Test canvases are fakes that cannot be cloned; a transfer hands over the same object.
        const { canvas, ...rest } = message;
        lb.toWorker.push({ ...structuredClone(rest), canvas });
        return;
      }
      lb.toWorker.push(structuredClone(message, { transfer }));
    },
    terminate() {
      lb.terminated = true;
    },
    async deliverToWorker() {
      while (lb.toWorker.length > 0 && !lb.terminated) {
        await core.handle(lb.toWorker.shift());
      }
    },
    deliverToClient(count = Infinity) {
      for (let i = 0; i < count && lb.toClient.length > 0; i++) {
        const data = lb.toClient.shift();
        lb.onmessage?.({ data });
      }
    },
    async settle() {
      for (let round = 0; round < 1000; round++) {
        await lb.deliverToWorker();
        lb.deliverToClient();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
        if (lb.toWorker.length === 0 && lb.toClient.length === 0) return;
      }
      throw new Error('loopback did not settle');
    },
    tileStoreStats: () => core.tileStoreStats(),
  };
  const core = createRenderWorkerCore((message: WorkerResponse, transfer: Transferable[]) => {
    if (lb.terminated) return;
    lb.toClient.push(structuredClone(message, { transfer }));
  }, options);
  return lb;
}
