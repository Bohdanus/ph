/**
 * Render-worker entry (PH-07, PEWORK-86). Loaded only by `render-client.ts` through
 * `new Worker(new URL('./render-worker.ts', import.meta.url), { type: 'module' })`, the form
 * Vite bundles as a separate worker chunk. Nothing in the application imports the client yet;
 * the prototype is reachable only from its tests and harness.
 */
import { createRenderWorkerCore } from './render-worker-core';

const scope = self as unknown as {
  postMessage: (message: unknown, transfer: Transferable[]) => void;
  onmessage: ((event: MessageEvent) => void) | null;
};

const core = createRenderWorkerCore((message, transfer) => scope.postMessage(message, transfer));

scope.onmessage = (event: MessageEvent) => {
  void core.handle(event.data);
};
