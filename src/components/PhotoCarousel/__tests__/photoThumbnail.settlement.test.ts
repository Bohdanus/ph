/**
 * PEWORK-2381: the encoder's own surface and decoded bitmap stay owed to the page until they are confirmed gone.
 *
 * Fails if: a refused reset or close is forgotten; it changes the Blob or the error the encoder reports; the page admits
 * more work while it is owed; or a deferred encode is recorded as a failed one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { renderInBrowser, ThumbnailCache } from '../photoThumbnail.ts';

type Side = 'width' | 'height';
type Fault = 'ignored' | 'thrown' | 'effective then thrown';

const encoded = new Blob(['thumb'], { type: 'image/webp' });
const source = { width: 256, height: 128 } as unknown as HTMLCanvasElement;

/** What each case refused, undone afterwards: owed memory outlives a test unless it is given back. */
const heals: (() => void)[] = [];

/** The encoder's canvas: `jammed.sides` refuse a write of zero until the set is emptied. */
function stubBrowser(fault: Fault = 'ignored') {
  const jammed = new Set<Side>();
  heals.push(() => jammed.clear());
  const size = { width: 0, height: 0 };
  const context = { drawImage: vi.fn(), imageSmoothingEnabled: false, imageSmoothingQuality: 'low' };
  const canvas = {
    getContext: vi.fn((): typeof context | null => context),
    toBlob: vi.fn((done: (blob: Blob | null) => void) => done(encoded)),
  };
  for (const side of ['width', 'height'] as const) {
    Object.defineProperty(canvas, side, {
      configurable: true,
      get: () => size[side],
      set(next: number) {
        if (next === 0 && jammed.has(side)) {
          if (fault === 'effective then thrown') size[side] = 0;
          if (fault !== 'ignored') throw new Error('reset refused');
          return;
        }
        size[side] = next;
      },
    });
  }
  const bitmap = { close: vi.fn() };
  const decode = vi.fn(async () => bitmap);
  vi.stubGlobal('createImageBitmap', decode);
  const create = vi.spyOn(document, 'createElement').mockImplementation((() => canvas) as never);
  return { canvas, context, bitmap, decode, create, jammed, size };
}

const drained = () => !pageView().retryUnsettledMemory();
const later = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

afterEach(() => {
  heals.splice(0).forEach((heal) => heal());
  expect(drained()).toBe(true);
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SIDES: readonly (readonly Side[])[] = [['width'], ['height'], ['width', 'height']];
const refusals = SIDES.flatMap((sides) => (['ignored', 'thrown'] as const).map((fault) => [sides, fault] as const));

describe('the encoder surface (PEWORK-2381)', () => {
  it.each(refusals)('is owed when %s reset is %s, and the Blob is still returned', async (sides, fault) => {
    const { jammed, size } = stubBrowser(fault);
    sides.forEach((side) => jammed.add(side));

    await expect(renderInBrowser(source, 192, 96)).resolves.toBe(encoded);

    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('next')).toBeNull();
    jammed.clear();
    expect(drained()).toBe(true);
    expect(size).toEqual({ width: 0, height: 0 });
  });

  it('owes nothing when a reset takes effect and then throws', async () => {
    const { jammed } = stubBrowser('effective then thrown');
    jammed.add('width').add('height');

    await renderInBrowser(source, 192, 96);

    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.each(['no context', 'draw', 'toBlob throws', 'toBlob gives nothing'])(
    'is owed after %s, with the error of the encoder',
    async (failure) => {
      const { canvas, context, jammed } = stubBrowser();
      jammed.add('width').add('height');
      const thrown = new Error('encoder refused');
      const refuse = () => {
        throw thrown;
      };
      if (failure === 'no context') canvas.getContext.mockReturnValue(null);
      if (failure === 'draw') context.drawImage.mockImplementation(refuse);
      if (failure === 'toBlob throws') canvas.toBlob.mockImplementation(refuse);
      if (failure === 'toBlob gives nothing') canvas.toBlob.mockImplementation((done) => done(null));

      const rendering = renderInBrowser(source, 192, 96);

      if (failure === 'draw' || failure === 'toBlob throws') await expect(rendering).rejects.toBe(thrown);
      else await expect(rendering).rejects.toThrow(/2D context|encoding failed/);
      expect(pageView().hasUnsettledMemory()).toBe(true);
    }
  );

  it.each(['width', 'height'] as const)('is not encoded when its %s did not take', async (side) => {
    const { canvas, context } = stubBrowser();
    Object.defineProperty(canvas, side, { get: () => 150, set: () => {} });

    await expect(renderInBrowser(source, 192, 96)).rejects.toThrow('wrong size');

    expect(context.drawImage).not.toHaveBeenCalled();
    expect(pageView().hasUnsettledMemory()).toBe(true);
    Object.defineProperty(canvas, side, { get: () => 0, set: () => {} });
  });

  it('is not touched before the encoder answers', async () => {
    const { canvas, size } = stubBrowser();
    canvas.toBlob.mockImplementation(() => {});

    const rendering = renderInBrowser(source, 192, 96);

    expect(size).toEqual({ width: 192, height: 96 });
    canvas.toBlob.mock.calls[0][0](encoded);
    await rendering;
    expect(size).toEqual({ width: 0, height: 0 });
  });
});

describe('the decoded bitmap (PEWORK-2381)', () => {
  it('is closed once and owes nothing', async () => {
    const { bitmap } = stubBrowser();

    await renderInBrowser(new Blob(['png']), 192, 96);

    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('stays owed while its close throws', async () => {
    const { bitmap } = stubBrowser();
    let refuses = true;
    heals.push(() => void (refuses = false));
    bitmap.close.mockImplementation(() => {
      if (refuses) throw new Error('close refused');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(renderInBrowser(new Blob(['png']), 192, 96)).resolves.toBe(encoded);

    expect(drained()).toBe(false);
    refuses = false;
    expect(drained()).toBe(true);
  });

  it('gets no canvas when memory became owed during the decode', async () => {
    const { bitmap, create } = stubBrowser();
    let owed = true;
    heals.push(() => void (owed = false));
    pageView().retire({}, () => !owed);

    await expect(renderInBrowser(new Blob(['png']), 192, 96)).rejects.toThrow('deferred');

    expect(create).not.toHaveBeenCalled();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });
});

describe('a Blob decoded while the page was taken (PEWORK-2381)', () => {
  /** Each takes the page as the editor does, and returns how it lets go. */
  const takers: [string, () => () => void][] = [
    [
      'a topology command',
      () => {
        const owner = {};
        expect(openPhysicalScope().beginTopology(owner)).toBe(true);
        return () => openPhysicalScope().endTopology(owner);
      },
    ],
    [
      'a reserved file command',
      () => {
        const token = Symbol('open');
        expect(openPhysicalScope().hold(token)).toBe(true);
        return () => openPhysicalScope().release(token);
      },
    ],
    [
      'a decoding file command',
      () => {
        const token = Symbol('open');
        expect(openPhysicalScope().hold(token) && openPhysicalScope().startDecoding(token, 'photo.png')).toBe(true);
        return () => openPhysicalScope().release(token);
      },
    ],
    ['other heavy work', () => openPhysicalScope().holdHeavy('export')!],
  ];

  it.each(takers)('makes no canvas during %s, and does once it ends', async (_name, take) => {
    const { bitmap, create, decode } = stubBrowser();
    let lift = () => {};
    decode.mockImplementationOnce(async () => {
      lift = take();
      return bitmap;
    });

    await expect(renderInBrowser(new Blob(['png']), 192, 96)).rejects.toThrow('deferred');

    expect(create).not.toHaveBeenCalled();
    expect(bitmap.close).toHaveBeenCalledOnce();
    lift();
    await expect(renderInBrowser(new Blob(['png']), 192, 96)).resolves.toBe(encoded);
  });

  it('holds the page only until the encoder has started', async () => {
    const { canvas } = stubBrowser();
    canvas.toBlob.mockImplementation(() => {});

    const rendering = renderInBrowser(new Blob(['png']), 192, 96);
    await later();

    expect(pageView().heavyHeld()).toBe(false);
    canvas.toBlob.mock.calls[0][0](encoded);
    await rendering;
  });
});

describe('the cache while encoder memory is owed (PEWORK-2381)', () => {
  const made: ThumbnailCache[] = [];
  const cacheOf = () => {
    let urls = 0;
    const cache = new ThumbnailCache(
      { render: renderInBrowser, createObjectURL: () => `blob:${++urls}`, revokeObjectURL: () => {} },
      0
    );
    made.push(cache);
    return cache;
  };
  const wish = (id: string, from: Blob | HTMLCanvasElement) => ({
    id,
    source: from,
    width: 256,
    height: 128,
    version: 1,
  });

  afterEach(() => made.splice(0).forEach((cache) => cache.dispose()));

  it('starts the next encode only once the surface is given back', async () => {
    const { jammed, create } = stubBrowser();
    jammed.add('width');
    const cache = cacheOf();

    cache.sync([wish('one', source), wish('two', source)]);
    await later();

    expect([...cache.getSnapshot().keys()]).toEqual(['one']);
    expect(create).toHaveBeenCalledTimes(1);
    jammed.clear();
    expect(drained()).toBe(true);
    await later();
    expect([...cache.getSnapshot().keys()]).toEqual(['one', 'two']);
  });

  it('keeps a deferred Blob due and encodes it afterwards', async () => {
    const { decode } = stubBrowser();
    let owed = true;
    heals.push(() => void (owed = false));
    decode.mockImplementationOnce(async () => {
      pageView().retire({}, () => !owed);
      return { close: vi.fn() };
    });
    const cache = cacheOf();

    cache.sync([wish('one', new Blob(['png']))]);
    await later();
    expect(cache.getSnapshot().size).toBe(0);

    owed = false;
    expect(drained()).toBe(true);
    await later();
    expect(cache.getSnapshot().get('one')).toBe('blob:1');
  });
});
