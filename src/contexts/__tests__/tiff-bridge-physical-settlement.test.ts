/** Controlled real-loader qualification for PEWORK-2216: the TIFF decoding canvas goes back before the image loads. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UTIF from 'utif';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { loadTiffFile } from '../tiff-utils.ts';

type Fault = 'none' | 'size' | 'context' | 'write' | 'encode';
let fault: Fault;
type ResetFault = 'none' | 'width' | 'height' | 'both' | 'throw';
let resetFault: ResetFault;
let callback: BlobCallback | undefined;
let made: BridgeCanvas[];
let writes: { width: number; height: number; data: number[] }[];
let sourceSizes: number[][];
let imageError: boolean;
const primary = new Error('injected TIFF bridge failure');

class BridgeCanvas {
  width = 300;
  height = 150;
  constructor() {
    made.push(this);
    for (const side of ['width', 'height'] as const) {
      let value = this[side];
      Object.defineProperty(this, side, {
        configurable: true,
        get: () => value,
        set: (next: number) => {
          if (next === 0) {
            if (resetFault === 'throw') throw new Error('injected reset failure');
            if (resetFault === 'both' || resetFault === side) return;
          }
          if (fault === 'size' && side === 'height' && next !== 0) throw primary;
          value = next;
        },
      });
    }
  }
  getContext() {
    if (fault === 'context') return null;
    return {
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData: (image: ImageData) => {
        if (fault === 'write') throw primary;
        writes.push({ width: image.width, height: image.height, data: Array.from(image.data) });
      },
    };
  }
  toBlob(complete: BlobCallback) {
    if (fault === 'encode') throw primary;
    callback = complete;
  }
}

class BridgeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_url: string) {
    sourceSizes.push([made[0].width, made[0].height]);
    queueMicrotask(() => (imageError ? this.onerror?.() : this.onload?.()));
  }
}

const input = new Uint8Array([
  11, 12, 13, 255, 21, 22, 23, 128, 31, 32, 33, 255, 41, 42, 43, 64, 51, 52, 53, 255, 61, 62, 63, 128, 71, 72, 73, 255,
  81, 82, 83, 64, 91, 92, 93, 255, 101, 102, 103, 128, 111, 112, 113, 255, 121, 122, 123, 64,
]);
function fixture(orientation = 1): Blob {
  const encoded = UTIF.encodeImage(input, 4, 3, { t274: [orientation], t338: [2] });
  return new Blob([encoded], { type: 'image/tiff' });
}
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
function nextHeavyIsAdmitted(): boolean {
  const held = pageView().holdHeavy('next independent open');
  held?.();
  return held !== null;
}

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  fault = 'none';
  resetFault = 'none';
  callback = undefined;
  made = [];
  writes = [];
  sourceSizes = [];
  imageError = false;
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) =>
    tag === 'canvas'
      ? (new BridgeCanvas() as unknown as HTMLCanvasElement)
      : create(tag)) as typeof document.createElement);
  vi.stubGlobal('Image', BridgeImage);
  vi.stubGlobal('ImageData', undefined);
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:tiff'), revokeObjectURL: vi.fn() });
});
afterEach(() => {
  resetFault = 'none';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOpenPhysicalScopeForTests();
});

describe('TIFF PNG bridge exact physical settlement (PEWORK-2216)', () => {
  it.each([1, 6])(
    'decodes an actual 4x3 TIFF with orientation %s before the encoder is released',
    async (orientation) => {
      const pending = loadTiffFile(fixture(orientation));
      await flush();
      expect(callback).toBeTypeOf('function');
      const size = orientation === 1 ? [4, 3] : [3, 4];
      expect([made[0].width, made[0].height]).toEqual(size);
      expect(writes).toHaveLength(1);
      expect([writes[0].width, writes[0].height]).toEqual(size);
      const order = orientation === 1 ? [...Array(12).keys()] : [8, 4, 0, 9, 5, 1, 10, 6, 2, 11, 7, 3];
      expect(writes[0].data).toEqual(order.flatMap((index) => Array.from(input.slice(index * 4, index * 4 + 4))));
      expect(sourceSizes).toEqual([]);
      callback!(new Blob(['PNG'], { type: 'image/png' }));
      await expect(pending).resolves.toBeInstanceOf(BridgeImage);
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    }
  );

  it.each([1, 6])('retires the exact oriented %s canvas before starting image decoding', async (orientation) => {
    const pending = loadTiffFile(fixture(orientation));
    await flush();
    expect(callback).toBeTypeOf('function');
    callback!(new Blob(['PNG'], { type: 'image/png' }));
    await pending;
    expect(sourceSizes).toEqual([[0, 0]]);
    expect([made[0].width, made[0].height]).toEqual([0, 0]);
  });

  it.each(['size', 'context', 'write', 'encode'] as const)(
    'retires the private canvas without hiding the %s error',
    async (step) => {
      fault = step;
      const error = await loadTiffFile(fixture()).then(
        () => null,
        (caught: unknown) => caught
      );
      if (step === 'context') expect(error).toEqual(new Error('Unable to create a canvas for TIFF decoding'));
      else expect(error).toBe(primary);
      expect(sourceSizes).toEqual([]);
      expect([made[0].width, made[0].height]).toEqual([0, 0]);
    }
  );

  it('keeps the canvas alive until a canceled pending toBlob settles, then retires it', async () => {
    let wanted = true;
    const canceled = new Error('canceled');
    const pending = loadTiffFile(fixture(), () => {
      if (!wanted) throw canceled;
    });
    await flush();
    expect(callback).toBeTypeOf('function');
    wanted = false;
    expect([made[0].width, made[0].height]).toEqual([4, 3]);
    expect(sourceSizes).toEqual([]);
    callback!(new Blob(['PNG'], { type: 'image/png' }));
    await expect(pending).rejects.toBe(canceled);
    expect(sourceSizes).toEqual([]);
    expect([made[0].width, made[0].height]).toEqual([0, 0]);
  });

  it.each([false, true])(
    'retains existing Open custody during the pending encoder after unmount=%s',
    async (unmount) => {
      const lane = createOpenDecodeLane(
        async (file, isWanted) => {
          const image = await loadTiffFile(file, () => {
            if (!isWanted()) throw new Error('not wanted');
          });
          return { fileName: file.name, image };
        },
        { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
        openPhysicalScope()
      );
      const file = new File([await fixture().arrayBuffer()], 'fixture.tif', { type: 'image/tiff' });
      const pending = lane.enter(file, () => true);
      await flush();
      expect(callback).toBeTypeOf('function');
      if (unmount) lane.unmount();
      expect(nextHeavyIsAdmitted()).toBe(false);
      expect([made[0].width, made[0].height]).toEqual([4, 3]);
      callback!(new Blob(['PNG'], { type: 'image/png' }));
      const claim = await pending;
      if (unmount) expect(claim).toBeNull();
      else claim?.release('refused');
      lane.unmount();
      expect(nextHeavyIsAdmitted()).toBe(true);
    }
  );

  it('retires the TIFF scratch after an actual Open lane unmounts during toBlob', async () => {
    const lane = createOpenDecodeLane(
      async (file, isWanted) => {
        const image = await loadTiffFile(file, () => {
          if (!isWanted()) throw new Error('not wanted');
        });
        return { fileName: file.name, image };
      },
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
      openPhysicalScope()
    );
    const file = new File([await fixture().arrayBuffer()], 'fixture.tif', { type: 'image/tiff' });
    const pending = lane.enter(file, () => true);
    await flush();
    expect(callback).toBeTypeOf('function');
    lane.unmount();
    expect(nextHeavyIsAdmitted()).toBe(false);
    callback!(new Blob(['PNG'], { type: 'image/png' }));
    expect(await pending).toBeNull();
    expect(sourceSizes).toEqual([]);
    expect([made[0].width, made[0].height]).toEqual([0, 0]);
  });

  it('keeps exact debt after a failed TIFF scratch reset when the real Open lane ends', async () => {
    resetFault = 'both';
    const lane = createOpenDecodeLane(
      async (file, isWanted) => {
        const image = await loadTiffFile(file, () => {
          if (!isWanted()) throw new Error('not wanted');
        });
        return { fileName: file.name, image };
      },
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
      openPhysicalScope()
    );
    const file = new File([await fixture().arrayBuffer()], 'fixture.tif', { type: 'image/tiff' });
    const pending = lane.enter(file, () => true);
    await flush();
    expect(callback).toBeTypeOf('function');
    callback!(new Blob(['PNG'], { type: 'image/png' }));
    const result = await pending.then(
      (claim) => ({ claim, error: null }),
      (error: unknown) => ({ claim: null, error })
    );
    result.claim?.release('refused');
    const hasDebt = pageView().hasUnsettledMemory();
    const canStart = nextHeavyIsAdmitted();
    resetFault = 'none';
    const canStartAfterRetry = nextHeavyIsAdmitted();
    lane.unmount();
    expect(result.error).not.toBeNull();
    expect(sourceSizes).toEqual([]);
    expect(hasDebt).toBe(true);
    expect(canStart).toBe(false);
    expect(canStartAfterRetry).toBe(true);
    expect([made[0].width, made[0].height]).toEqual([0, 0]);
  });

  it('retires the canvas after a null Blob while preserving the encode failure', async () => {
    const pending = loadTiffFile(fixture());
    await flush();
    expect(callback).toBeTypeOf('function');
    callback!(null);
    await expect(pending).rejects.toThrow('Failed to encode TIFF image as PNG');
    expect(sourceSizes).toEqual([]);
    expect([made[0].width, made[0].height]).toEqual([0, 0]);
  });

  it('retires the canvas before a failing image load and revokes its URL once', async () => {
    imageError = true;
    const pending = loadTiffFile(fixture());
    await flush();
    expect(callback).toBeTypeOf('function');
    callback!(new Blob(['PNG'], { type: 'image/png' }));
    await expect(pending).rejects.toThrow('Failed to decode TIFF image');
    expect(sourceSizes).toEqual([[0, 0]]);
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  });

  it.each(['width', 'height', 'both', 'throw'] as const)(
    'registers %s reset debt and starts no image until the same canvas is retired',
    async (which) => {
      resetFault = which;
      const pending = loadTiffFile(fixture());
      await flush();
      expect(callback).toBeTypeOf('function');
      callback!(new Blob(['PNG'], { type: 'image/png' }));
      const error = await pending.then(
        () => null,
        (caught: unknown) => caught
      );
      const debt = pageView().hasUnsettledMemory();
      const admittedBeforeRetry = nextHeavyIsAdmitted();
      resetFault = 'none';
      const admittedAfterRetry = nextHeavyIsAdmitted();
      expect(error).not.toBeNull();
      expect(sourceSizes).toEqual([]);
      expect(debt).toBe(true);
      expect(admittedBeforeRetry).toBe(false);
      expect(admittedAfterRetry).toBe(true);
      expect([made[0].width, made[0].height]).toEqual([0, 0]);
    }
  );

  it.each([
    ['write', 'both'],
    ['encode', 'throw'],
    ['context', 'height'],
    ['size', 'width'],
  ] as const)('keeps the %s error and owes the canvas when its %s reset also fails', async (step, which) => {
    fault = step;
    resetFault = which;
    const error = await loadTiffFile(fixture()).then(
      () => null,
      (caught: unknown) => caught
    );
    if (step === 'context') expect(error).toEqual(new Error('Unable to create a canvas for TIFF decoding'));
    else expect(error).toBe(primary);
    expect(sourceSizes).toEqual([]);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(nextHeavyIsAdmitted()).toBe(false);
    resetFault = 'none';
    expect(nextHeavyIsAdmitted()).toBe(true);
    expect([made[0].width, made[0].height]).toEqual([0, 0]);
  });

  it('keeps the cancel reason and owes the canvas when a canceled encode cannot reset it', async () => {
    let wanted = true;
    const canceled = new Error('canceled');
    const pending = loadTiffFile(fixture(), () => {
      if (!wanted) throw canceled;
    });
    await flush();
    wanted = false;
    resetFault = 'both';
    callback!(new Blob(['PNG'], { type: 'image/png' }));
    await expect(pending).rejects.toBe(canceled);
    expect(sourceSizes).toEqual([]);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    resetFault = 'none';
    expect(nextHeavyIsAdmitted()).toBe(true);
    expect([made[0].width, made[0].height]).toEqual([0, 0]);
  });

  it.each([false, true])(
    'loads no image while another raster of the page is owed (the retry settles it: %s)',
    async (settlesOnRetry) => {
      const pending = loadTiffFile(fixture());
      const outcome = pending.then(
        () => 'loaded',
        (caught: unknown) => (caught as Error).message
      );
      await flush();
      let settles = false;
      pageView().retire({}, () => settles);
      settles = settlesOnRetry;
      callback!(new Blob(['PNG'], { type: 'image/png' }));
      expect(await outcome).toBe(settlesOnRetry ? 'loaded' : 'Physical memory retirement is unsettled');
      expect(sourceSizes).toEqual(settlesOnRetry ? [[0, 0]] : []);
      expect([made[0].width, made[0].height]).toEqual([0, 0]);
      settles = true;
      expect(nextHeavyIsAdmitted()).toBe(true);
    }
  );
});
