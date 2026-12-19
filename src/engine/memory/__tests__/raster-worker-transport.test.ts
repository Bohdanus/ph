import { describe, expect, it } from 'vitest';
import { installRasterWorker, RasterWorkerTransport, WorkerDrainUncertain } from '../raster-worker-transport.ts';

function pair(process: Parameters<typeof installRasterWorker>[1]) {
  const client = new EventTarget();
  const server = new EventTarget();
  const deliver = (target: EventTarget, message: unknown, transfer: Transferable[] = []) => {
    const data = structuredClone(message, { transfer });
    queueMicrotask(() => target.dispatchEvent(new MessageEvent('message', { data })));
  };
  const worker = Object.assign(client, {
    postMessage: (message: unknown, transfer: Transferable[] = []) => deliver(server, message, transfer),
    terminate: () => {},
  });
  installRasterWorker({
    addEventListener: (_type, listener) => server.addEventListener('message', listener as EventListener),
    postMessage: (message, transfer) => deliver(client, message, transfer),
  }, process);
  return new RasterWorkerTransport(worker as unknown as Worker, 5000);
}

describe('bounded worker transport', () => {
  it('transfers staging ownership and returns the output', async () => {
    const transport = pair(async (input) => input);
    const input = new Uint8Array([1, 2, 3]).buffer;
    const pending = transport.run(input, 3);
    expect(input.byteLength).toBe(0);
    const result = await pending;
    expect(result.status).toBe('completed');
    if (result.status === 'completed') expect(Array.from(new Uint8Array(result.output))).toEqual([1, 2, 3]);
    transport.terminate();
  });

  it('keeps the slot busy after abort until the worker acknowledges', async () => {
    let finish!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const transport = pair(async (input) => { entered(); await gate; return input; });
    const controller = new AbortController();
    const pending = transport.run(new ArrayBuffer(4), 4, controller.signal);
    await ready;
    controller.abort();
    await expect(transport.run(new ArrayBuffer(1), 1)).rejects.toThrow();
    finish();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    transport.terminate();
  });

  it('marks unknown drain as uncertain and prevents reuse', async () => {
    const transport = pair(async () => { throw new WorkerDrainUncertain(); });
    expect((await transport.run(new ArrayBuffer(1), 1)).status).toBe('drain-uncertain');
    await expect(transport.run(new ArrayBuffer(1), 1)).rejects.toThrow();
    transport.terminate();
  });

  it('rejects a second transport for the same worker', () => {
    const worker = {} as Worker;
    new RasterWorkerTransport(worker);
    expect(() => new RasterWorkerTransport(worker)).toThrow(/owner/);
  });

  it('quarantines output exceeding its admitted size', async () => {
    const transport = pair(async () => new ArrayBuffer(2));
    expect((await transport.run(new ArrayBuffer(1), 1)).status).toBe('drain-uncertain');
    transport.terminate();
  });
});
