import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { copyRectToClipboard } from '../clipboard.ts';

/**
 * PEWORK-365: the platform calls `copyRectToClipboard` makes between the crop and the clipboard write (drawImage
 * and toBlob) can throw in a real browser (a source canvas in a bad state, a tainted canvas). The function's
 * contract is a boolean ("did it copy"), so those are `false` like a refused write; they used to reject the returned
 * promise instead. Stubs only: no real canvas encoding and no real clipboard.
 */

const IMAGE = { width: 100, height: 100 };
const RECT = { x1: 5, y1: 8, x2: 25, y2: 48 }; // trims to x 5, y 8, 20 x 40

type Spies = {
  drawImage: ReturnType<typeof vi.fn>;
  toBlob: ReturnType<typeof vi.spyOn>;
  write: ReturnType<typeof vi.fn>;
  ClipboardItemCtor: ReturnType<typeof vi.fn>;
};

const blobOf = () => new Blob(['png'], { type: 'image/png' });

/** A fresh set of stubs per test; `toBlob` calls back with `blob` unless the test replaces it. */
const install = (blob: Blob | null = blobOf()): Spies => {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
    return { drawImage } as unknown as CanvasRenderingContext2D;
  });
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (cb: BlobCallback) {
    cb(blob);
  });
  const write = vi.fn().mockResolvedValue(undefined);
  const ClipboardItemCtor = vi.fn().mockImplementation(function (this: unknown, items: unknown) {
    return { items };
  });
  return { drawImage, toBlob, write, ClipboardItemCtor };
};

const copy = (spies: Spies, overrides: Partial<Parameters<typeof copyRectToClipboard>[0]> = {}) =>
  copyRectToClipboard({
    sourceCanvas: document.createElement('canvas'),
    rect: RECT,
    imageSize: IMAGE,
    clipboard: { write: spies.write as unknown as Clipboard['write'] },
    ClipboardItemCtor: spies.ClipboardItemCtor as unknown as typeof ClipboardItem,
    ...overrides,
  });

describe('copyRectToClipboard failure path (PEWORK-365)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drawImage throwing resolves false, writes nothing and never builds a clipboard item', async () => {
    const spies = install();
    spies.drawImage.mockImplementation(() => {
      throw new DOMException('The source is in a bad state', 'InvalidStateError');
    });
    await expect(copy(spies)).resolves.toBe(false);
    expect(spies.drawImage).toHaveBeenCalledTimes(1);
    expect(spies.toBlob).not.toHaveBeenCalled(); // it stops at the failed draw
    expect(spies.ClipboardItemCtor).not.toHaveBeenCalled();
    expect(spies.write).not.toHaveBeenCalled();
  });

  it('a synchronous toBlob exception (a tainted canvas) resolves false and writes nothing', async () => {
    const spies = install();
    spies.toBlob.mockImplementation(() => {
      throw new DOMException('Tainted canvases may not be exported', 'SecurityError');
    });
    await expect(copy(spies)).resolves.toBe(false);
    expect(spies.drawImage).toHaveBeenCalledTimes(1);
    expect(spies.toBlob).toHaveBeenCalledTimes(1);
    expect(spies.ClipboardItemCtor).not.toHaveBeenCalled();
    expect(spies.write).not.toHaveBeenCalled();
  });

  it('a thrown value that is not an Error from either call is the same false, and the promise settles once', async () => {
    for (const thrown of ['boom', 42, null, undefined, { code: 1 }]) {
      const draw = install();
      draw.drawImage.mockImplementation(() => {
        throw thrown;
      });
      await expect(copy(draw), `drawImage threw ${String(thrown)}`).resolves.toBe(false);
      vi.restoreAllMocks();
      const encode = install();
      encode.toBlob.mockImplementation(() => {
        throw thrown;
      });
      await expect(copy(encode), `toBlob threw ${String(thrown)}`).resolves.toBe(false);
      vi.restoreAllMocks();
    }
  });

  it('the failure leaves nothing behind: the next valid copy on the same stubs succeeds', async () => {
    const spies = install();
    spies.drawImage.mockImplementationOnce(() => {
      throw new DOMException('bad state', 'InvalidStateError');
    });
    await expect(copy(spies)).resolves.toBe(false);
    await expect(copy(spies)).resolves.toBe(true);
    expect(spies.write).toHaveBeenCalledTimes(1);
  });

  it('control: no blob (toBlob calls back with null) is false with no write, as before', async () => {
    const spies = install(null);
    await expect(copy(spies)).resolves.toBe(false);
    expect(spies.drawImage).toHaveBeenCalledTimes(1);
    expect(spies.toBlob).toHaveBeenCalledTimes(1);
    expect(spies.ClipboardItemCtor).not.toHaveBeenCalled();
    expect(spies.write).not.toHaveBeenCalled();
  });

  it('control: a rejected clipboard write stays false, a ClipboardItem constructor that throws too, and a refusal to write is not a throw', async () => {
    const rejected = install();
    rejected.write.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    await expect(copy(rejected)).resolves.toBe(false);
    expect(rejected.write).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();

    const ctorThrows = install();
    ctorThrows.ClipboardItemCtor.mockImplementation(() => {
      throw new TypeError('unsupported type');
    });
    await expect(copy(ctorThrows)).resolves.toBe(false);
    expect(ctorThrows.write).not.toHaveBeenCalled();
  });

  it('control: a valid crop keeps its exact arguments, one PNG encode, one clipboard item and one write', async () => {
    const blob = blobOf();
    const spies = install(blob);
    const source = document.createElement('canvas');
    await expect(copy(spies, { sourceCanvas: source })).resolves.toBe(true);
    expect(spies.drawImage).toHaveBeenCalledExactlyOnceWith(source, 5, 8, 20, 40, 0, 0, 20, 40);
    expect(spies.toBlob).toHaveBeenCalledTimes(1);
    expect(spies.toBlob.mock.calls[0]![1]).toBe('image/png');
    expect(spies.ClipboardItemCtor).toHaveBeenCalledExactlyOnceWith({ 'image/png': blob });
    expect(spies.write).toHaveBeenCalledTimes(1);
    expect(spies.write.mock.calls[0]![0]).toEqual([{ items: { 'image/png': blob } }]);
  });

  it('control: the guards before any platform call still return false without touching the canvas or the clipboard', async () => {
    const spies = install();
    await expect(copy(spies, { sourceCanvas: null })).resolves.toBe(false);
    await expect(copy(spies, { rect: null })).resolves.toBe(false);
    await expect(copy(spies, { clipboard: null })).resolves.toBe(false);
    await expect(copy(spies, { ClipboardItemCtor: null })).resolves.toBe(false);
    await expect(copy(spies, { rect: { x1: 30, y1: 30, x2: 30, y2: 30 } })).resolves.toBe(false);
    expect(spies.drawImage).not.toHaveBeenCalled();
    expect(spies.toBlob).not.toHaveBeenCalled();
    expect(spies.write).not.toHaveBeenCalled();
  });

  it('control: a context that cannot be created is false, as before', async () => {
    const spies = install();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    await expect(copy(spies)).resolves.toBe(false);
    expect(spies.write).not.toHaveBeenCalled();
  });

  it('programmer errors are NOT hidden: a malformed argument still rejects, only the two platform calls are guarded', async () => {
    const spies = install();
    await expect(copy(spies, { imageSize: null as never })).rejects.toBeInstanceOf(TypeError);
    expect(spies.write).not.toHaveBeenCalled();
  });
});
