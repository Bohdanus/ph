import { afterEach, describe, expect, it, vi } from 'vitest';
import { installBitmapProducerOracle, type BitmapOracleWindow } from '../bitmap-producer-oracle';

class Bitmap {
  width = 1000;
  height = 800;
  close() {
    // Controlled bitmap without native resources.
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fixture(create: (...args: unknown[]) => Promise<Bitmap>) {
  class NativeBitmap extends Bitmap {
    nativeClose?: () => void;
    close() {
      // The mock has no native resources; a case may record that it was reached.
      this.nativeClose?.();
    }
  }
  class OtherSurface {}
  for (const name of ['HTMLImageElement', 'HTMLVideoElement', 'HTMLCanvasElement', 'OffscreenCanvas', 'ImageData']) {
    vi.stubGlobal(name, OtherSurface);
  }
  vi.stubGlobal('ImageBitmap', NativeBitmap);
  const host = { createImageBitmap: create } as unknown as BitmapOracleWindow & {
    createImageBitmap: (...args: unknown[]) => Promise<Bitmap>;
  };
  vi.stubGlobal('window', host);
  installBitmapProducerOracle();
  return { host, NativeBitmap, oracle: host.__bitmapOracle };
}

afterEach(() => vi.unstubAllGlobals());

describe('native bitmap producer oracle', () => {
  it('detects an unresolved start and a second concurrent invocation before either completes', async () => {
    const first = deferred<Bitmap>();
    const second = deferred<Bitmap>();
    const create = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { host, NativeBitmap, oracle } = fixture(create);
    const source = new NativeBitmap();
    const a = host.createImageBitmap(source);
    expect(oracle.snapshot()).toMatchObject({
      pending: 1,
      peakPending: 1,
      attempts: [{ expectedOutputBytes: 3_200_000, outcome: 'pending', closed: false }],
    });
    expect(() => oracle.checkpoint()).toThrow('pending');
    const b = host.createImageBitmap(new Blob());
    expect(oracle.snapshot()).toMatchObject({
      pending: 2,
      peakPending: 2,
      attempts: [{ id: 1 }, { id: 2, expectedOutputBytes: null }],
    });
    const output = new NativeBitmap();
    first.resolve(output);
    expect(await a).toBe(output);
    expect(oracle.snapshot()).toMatchObject({ pending: 1, attempts: [{ outcome: 'resolved', closed: false }, {}] });
    output.close();
    expect(oracle.snapshot().attempts[0].closed).toBe(true);
    second.reject('cancelled');
    await expect(b).rejects.toBe('cancelled');
    expect(oracle.snapshot()).toMatchObject({ pending: 0, peakPending: 2 });
    expect(oracle.snapshot().attempts[1]).toMatchObject({ outcome: 'rejected', closed: false });
    expect(oracle.checkpoint()).toBe(2);
    expect(oracle.snapshot()).toMatchObject({ pending: 0, peakPending: 2 });
    expect(oracle.snapshot().attempts).toHaveLength(2);
  });

  it('passes every argument to the native producer and estimates no size for a crop or options', () => {
    const create = vi.fn(() => new Promise<Bitmap>(() => {}));
    const { host, NativeBitmap, oracle } = fixture(create);
    const source = new NativeBitmap();
    const options = { resizeWidth: 10 };
    void host.createImageBitmap(source, options);
    void host.createImageBitmap(source, 1, 2, 3, 4);
    expect(create.mock.calls).toEqual([
      [source, options],
      [source, 1, 2, 3, 4],
    ]);
    expect(oracle.snapshot().attempts.map(({ expectedOutputBytes }) => expectedOutputBytes)).toEqual([null, null]);
  });

  it('closes the bitmap natively and hands out records that later events do not rewrite', async () => {
    const held = deferred<Bitmap>();
    const { host, NativeBitmap, oracle } = fixture(() => held.promise);
    const nativeClose = vi.fn();
    const output = new NativeBitmap();
    // Read by the prototype method the oracle wrapped.
    output.nativeClose = nativeClose;
    const promise = host.createImageBitmap(new Blob());
    const before = oracle.snapshot();
    held.resolve(output);
    await promise;
    output.close();
    expect(nativeClose).toHaveBeenCalledTimes(1);
    expect(before.attempts[0]).toMatchObject({ outcome: 'pending', closed: false });
  });

  it('preserves a synchronous native error and records exactly one terminal attempt', () => {
    const error = new Error('native throw');
    const { host, oracle } = fixture(() => {
      throw error;
    });
    expect(() => host.createImageBitmap(new Blob())).toThrow(error);
    expect(oracle.snapshot()).toMatchObject({ pending: 0, attempts: [{ outcome: 'threw' }] });
    expect(oracle.snapshot().attempts).toHaveLength(1);
  });

  it('does not equate late completion with disposal', async () => {
    const held = deferred<Bitmap>();
    const { host, NativeBitmap, oracle } = fixture(() => held.promise);
    const promise = host.createImageBitmap(new Blob());
    // Simulate cancellation of publication, not cancellation of the native promise.
    expect(oracle.snapshot().pending).toBe(1);
    const late = new NativeBitmap();
    held.resolve(late);
    expect(await promise).toBe(late);
    expect(oracle.snapshot().attempts[0]).toMatchObject({ outcome: 'resolved', closed: false });
    expect(oracle.checkpoint()).toBe(1);
    late.close();
    late.close();
    expect(oracle.snapshot().attempts).toEqual([
      { id: 1, expectedOutputBytes: null, outcome: 'resolved', closed: true },
    ]);
  });

  it('does not make an empty checkpoint a receipt for work scheduled to start later', async () => {
    const scheduled = deferred<void>();
    const native = deferred<Bitmap>();
    const { host, NativeBitmap, oracle } = fixture(() => native.promise);
    // This promise is an explicit test-owned receipt for the scheduled producer.
    // An empty snapshot or checkpoint cannot replace it.
    const receipt = scheduled.promise.then(() => host.createImageBitmap(new Blob()));
    const checkpoint = oracle.checkpoint();
    expect(checkpoint).toBe(0);
    expect(oracle.snapshot().pending).toBe(0);
    scheduled.resolve();
    await Promise.resolve();
    expect(oracle.snapshot().pending).toBe(1);
    expect(oracle.snapshot().attempts.filter(({ id }) => id > checkpoint)).toHaveLength(1);
    expect(() => oracle.checkpoint()).toThrow('pending');

    const output = new NativeBitmap();
    native.resolve(output);
    expect(await receipt).toBe(output);
    expect(oracle.checkpoint()).toBe(1);
    expect(oracle.snapshot().attempts[0]).toMatchObject({ outcome: 'resolved', closed: false });
    output.close();
    expect(oracle.snapshot().attempts[0]).toMatchObject({ closed: true });
  });
});
