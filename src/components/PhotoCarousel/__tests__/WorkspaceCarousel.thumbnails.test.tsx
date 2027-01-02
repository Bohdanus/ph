import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { drawLayersToCanvas } from '../../../contexts/layer-renderer.ts';
import { pageView } from '../../../contexts/open-physical-scope.ts';
import { markPaintedDocument, paintedDocument } from '../../../contexts/painted-document.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { createMockCanvasContext } from '../../../test/setup.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { REFRESH_DEBOUNCE_MS, THUMBNAIL_MAX_EDGE } from '../photoThumbnail.ts';
import { Derivatives, thumbnailKey } from '../useWorkspaceThumbnails.ts';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';

// Leaving the shell stages display canvases through their React owners, which this harness does not have.
vi.mock('../../../util/document-surfaces.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../util/document-surfaces.ts')>()),
  prepareDocumentSurfaces: () => ({ cancel: () => undefined }),
}));

/**
 * PEWORK-1453: each tile shows its own photo. jsdom draws nothing, so a canvas here holds a word naming its pixels:
 * `drawImage` carries the word from source to target, `clearRect` drops it, and an encoded thumbnail records the word
 * and the size of the canvas it was encoded from. The store, workspace, renderer and cache are the real ones.
 */
const pixels = new WeakMap<object, string>();
/** What each object URL was made from, and which are still alive. */
let encoded: Map<Blob, string>;
let urls: Map<string, string>;
let revoked: string[];
/** Encodes waiting for the test while `holding`. */
let held: (() => void)[];
let holding = false;
let encodes = 0;
/** How many of the next encodes produce nothing, as a browser out of memory does. */
let failing = 0;
/** How the next copies of the document canvas fail; `null` while they work. */
let copyFault: 'createElement' | 'height' | 'getContext throws' | 'no context' | 'drawImage' | null = null;
/** The canvases those failed copies were being made on. */
let faulted: (HTMLCanvasElement | null)[];
/** Every draw of one canvas onto another, as `source size > target size`. */
let draws: string[];
/** Gives back the memory a test took, also when it failed part way. */
let returnMemory = () => {};

const SIZE = { width: 1000, height: 500 };

function picture(word: string): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE.width;
  canvas.height = SIZE.height;
  pixels.set(canvas, word);
  return canvas;
}

function baseLayer(word: string) {
  return {
    base: createMockLayer({
      id: 'base',
      order: 0,
      isBedrock: true,
      pos: { x: 0, y: 0, ...SIZE },
      bitmap: picture(word) as unknown as ImageBitmap,
    }),
  };
}

function payload(
  documentId: string,
  word: string,
  name: string
): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = baseLayer(word);
  const frame = documentFrameFromSize(SIZE);
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    updates: { layers, totalSize: SIZE, documentFrame: frame, fileName: name, hasImage: true },
  };
}

const handle = {} as {
  owner: EditorWorkspace;
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  draw: () => void;
};
/** False leaves the canvas as it is across a commit, as a deferred or refused repaint does. */
let repaint = true;

/** The canvas area's part: paint the live document in a layout effect. */
function Harness() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const { drawAllLayers } = useLayers();
  const { canvasRef } = store;
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch, draw: drawAllLayers });
    if (repaint && store.hasImage) drawAllLayers();
  }, [owner, store, dispatch, drawAllLayers]);
  return (
    <>
      <canvas ref={canvasRef} />
      <CurrentToolProvider>
        <WorkspaceCarousel />
      </CurrentToolProvider>
    </>
  );
}

const settle = (ms = 20) =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  });
const pastDebounce = () => settle(REFRESH_DEBOUNCE_MS + 100);

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'true');
  encoded = new Map();
  urls = new Map();
  revoked = [];
  held = [];
  holding = false;
  repaint = true;
  encodes = 0;
  failing = 0;
  draws = [];
  copyFault = null;
  faulted = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext(this: HTMLCanvasElement) {
    return {
      ...createMockCanvasContext(this),
      drawImage: (source: object) => {
        // Only the copy draws a wide canvas onto a small one; the renderer's own draws go on working.
        const copying =
          source instanceof HTMLCanvasElement && source.width > THUMBNAIL_MAX_EDGE && this.width <= THUMBNAIL_MAX_EDGE;
        if (copying && copyFault === 'drawImage') {
          faulted.push(this);
          throw new Error('cannot allocate the copy');
        }
        if (source instanceof HTMLCanvasElement)
          draws.push(`${source.width}x${source.height} > ${this.width}x${this.height}`);
        const word = pixels.get(source);
        if (word !== undefined) pixels.set(this, word);
      },
      clearRect: () => pixels.delete(this),
    } as unknown as CanvasRenderingContext2D;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function toBlob(
    this: HTMLCanvasElement,
    callback: BlobCallback
  ) {
    encodes += 1;
    if (failing > 0) {
      failing -= 1;
      callback(null);
      return;
    }
    const made = `${pixels.get(this) ?? 'blank'} ${this.width}x${this.height}`;
    const finish = () => {
      const blob = new Blob([made]);
      encoded.set(blob, made);
      callback(blob);
    };
    if (holding) held.push(finish);
    else finish();
  });
  let next = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    const url = `blob:thumb-${++next}`;
    urls.set(url, encoded.get(blob as Blob) ?? 'unknown');
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    revoked.push(url);
    urls.delete(url);
  });
});

afterEach(async () => {
  cleanup();
  returnMemory();
  returnMemory = () => {};
  await settle();
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mount(strict = false) {
  const tree = (
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

const open = async (documentId: string, word: string, name = 'photo.png') => {
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(documentId, word, name) }));
  await settle();
};
const add = async (documentId: string, word: string, name = 'photo.png') => {
  act(() => {
    handle.owner.addPhoto({ label: name, payload: payload(documentId, word, name) });
  });
  await settle();
};
const sessionAt = (index: number) => handle.owner.workspace.getSnapshot().sessions[index]!.id;
const switchTo = async (index: number) => {
  await act(async () => {
    await handle.owner.workspace.switchTo(sessionAt(index));
  });
  await settle();
};
/** What each tile's picture was encoded from, in order; `none` is the placeholder. */
const tiles = () =>
  screen.getAllByRole('tab').map((tab) => urls.get(tab.querySelector('img')?.getAttribute('src') ?? '') ?? 'none');
const release = async () => {
  // One encode runs at a time, so each release lets the next one start.
  while (held.length > 0) {
    held.shift()!();
    await settle();
  }
};

/** A new committed picture for the live photo. */
async function edit(word: string) {
  await act(async () => {
    handle.dispatch({ type: 'SET_LAYERS', payload: baseLayer(word) });
  });
  await settle();
}

describe('workspace carousel thumbnails', () => {
  it.each([
    ['a plain mount', false],
    ['a StrictMode mount', true],
  ])('shows each photo its own bounded picture through switches and edits (%s)', async (_name, strict) => {
    mount(strict);
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    const small = `${THUMBNAIL_MAX_EDGE}x${THUMBNAIL_MAX_EDGE / 2}`;
    expect(tiles()).toEqual([`red ${small}`, `blue ${small}`]);
    // Besides the full-size composite: one bounded copy of the document canvas, and that copy onto its encode surface.
    const full = `${SIZE.width}x${SIZE.height}`;
    expect(new Set(draws)).toEqual(new Set([`${full} > ${full}`, `${full} > ${small}`, `${small} > ${small}`]));

    await switchTo(0);
    await pastDebounce();
    expect(tiles()).toEqual([`red ${small}`, `blue ${small}`]);

    await edit('green');
    expect(tiles()[0]).toBe(`red ${small}`);
    await pastDebounce();
    expect(tiles()).toEqual([`green ${small}`, `blue ${small}`]);

    await switchTo(1);
    await pastDebounce();
    expect(tiles()).toEqual([`green ${small}`, `blue ${small}`]);
    expect(urls.size).toBe(2);
  });

  it('never takes a photo from a canvas that still shows the one switched away from', async () => {
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    repaint = false;
    await switchTo(0);
    await pastDebounce();
    expect(pixels.get(handle.store.canvasRef.current!)).toBe('blue');
    expect(tiles()).toEqual(['red 256x128', 'blue 256x128']);
  });

  it('never takes a picture that includes an uncommitted preview', async () => {
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    const layer = handle.store.getCurrentState().layers.base!;
    handle.store.previewLayers.current = {
      base: { layer: { ...layer, bitmap: picture('provisional') as unknown as ImageBitmap }, toolArgs: undefined },
    };
    act(() => {
      handle.draw();
    });
    await edit('blue');
    await pastDebounce();
    expect(pixels.get(handle.store.canvasRef.current!)).toBe('provisional');
    expect(tiles()).toEqual(['red 256x128', 'blue 256x128']);
  });

  it('draws the photo a queued render was asked for, after switches made while it waited', async () => {
    holding = true;
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    await switchTo(0);
    await edit('green');
    await switchTo(1);
    expect(tiles()).toEqual(['none', 'none']);
    await release();
    await pastDebounce();
    await release();
    expect(tiles()).toEqual(['green 256x128', 'blue 256x128']);
  });

  it('publishes nothing for a photo closed during its encode, and a reopened name gets its own picture', async () => {
    holding = true;
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    await add('doc-c', 'cyan');
    await act(async () => {
      await handle.owner.closePhoto(sessionAt(0), async () => 'discard');
    });
    await add('doc-a2', 'yellow');
    await release();
    expect(tiles()).toEqual(['blue 256x128', 'cyan 256x128', 'yellow 256x128']);
    expect([...urls.values()].sort()).toEqual(['blue 256x128', 'cyan 256x128', 'yellow 256x128']);
    expect(revoked).toHaveLength(1);
  });

  it('starts nothing in the shell left by closing without a neighbour, and resumes when a photo is shown', async () => {
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(1e9),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
    holding = true;
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    await add('doc-c', 'cyan');
    expect(encodes).toBe(1);
    draws = [];
    await act(async () => {
      expect(handle.owner.closeActiveWithoutNeighbor(sessionAt(2)).ok).toBe(true);
    });
    await release();
    expect(encodes).toBe(1);
    expect(draws.filter((draw) => !draw.endsWith(`> ${SIZE.width}x${SIZE.height}`))).toEqual([]);
    expect(tiles()).toEqual(['red 256x128', 'none']);

    await act(async () => {
      expect((await handle.owner.activateFromShell(sessionAt(1))).ok).toBe(true);
    });
    await settle();
    await release();
    expect(tiles()).toEqual(['red 256x128', 'blue 256x128']);
  });

  it('drops the old picture when the live document is replaced under the same session', async () => {
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    const session = sessionAt(1);
    await open('doc-b2', 'pink');
    expect(sessionAt(1)).toBe(session);
    expect(tiles()).toEqual(['red 256x128', 'pink 256x128']);
    expect(urls.size).toBe(2);
  });

  it.each([true, false])('keeps the original paint only if restoration succeeds (%s)', async (restored) => {
    mount();
    await open('doc-a', 'red');
    const canvas = handle.store.canvasRef.current!;
    const original = paintedDocument(canvas);
    vi.stubGlobal('OffscreenCanvas', undefined);
    expect(original?.documentId).toBe('doc-a');
    const getContext = vi.mocked(HTMLCanvasElement.prototype.getContext);
    const originalContext = getContext.getMockImplementation()!;
    getContext.mockImplementation(function (this: HTMLCanvasElement, ...args: Parameters<typeof originalContext>) {
      const context = originalContext.apply(this, args);
      if (this !== canvas || !context || !('drawImage' in context)) return context;
      const drawImage = context.drawImage.bind(context) as (source: object) => void;
      context.drawImage = ((source: object) => {
        if (pixels.get(source) === 'blue' || !restored) throw new Error('injected canvas write failure');
        drawImage(source);
      }) as typeof context.drawImage;
      return context;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(drawLayersToCanvas(canvas, Object.values(baseLayer('blue')), documentFrameFromSize(SIZE))).toBe(false);
    expect(paintedDocument(canvas)).toBe(restored ? original : null);
    if (restored) expect(pixels.get(canvas)).toBe('red');
  });

  it.each([true, false])(
    'keeps the original paint only if restoration succeeds when the target loses its context (%s)',
    async (restored) => {
      mount();
      await open('doc-a', 'red');
      const canvas = handle.store.canvasRef.current!;
      const original = paintedDocument(canvas);
      vi.stubGlobal('OffscreenCanvas', undefined);
      expect(original?.documentId).toBe('doc-a');
      const getContext = vi.mocked(HTMLCanvasElement.prototype.getContext);
      const originalContext = getContext.getMockImplementation()!;
      let missed = 0;
      getContext.mockImplementation(function (this: HTMLCanvasElement, ...args: Parameters<typeof originalContext>) {
        // The renderer forgets the mark just before it resizes the target, so an unmarked target is one it has begun to
        // rewrite. The resize looks the context up first and tolerates its absence; the renderer's own lookup is the second,
        // and the rollback's is the third, which has to find one if the original paint is to come back.
        if (this === canvas && paintedDocument(canvas) === null) {
          const lookup = missed++;
          if (!restored || lookup === 1) return null;
        }
        return originalContext.apply(this, args);
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(drawLayersToCanvas(canvas, Object.values(baseLayer('blue')), documentFrameFromSize(SIZE))).toBe(false);
      expect(paintedDocument(canvas)).toBe(restored ? original : null);
      if (restored) expect(pixels.get(canvas)).toBe('red');
    }
  );

  it('leaves a canvas unclaimed once another route has painted it', async () => {
    mount();
    await open('doc-a', 'red');
    const canvas = handle.store.canvasRef.current!;
    expect(paintedDocument(canvas)?.documentId).toBe('doc-a');
    // History replay paints through the renderer alone, for whichever document it was composed from.
    drawLayersToCanvas(canvas, Object.values(baseLayer('blue')), documentFrameFromSize(SIZE));
    expect(pixels.get(canvas)).toBe('blue');
    expect(paintedDocument(canvas)).toBeNull();
  });

  it('takes no copy and starts no encode while a refused close offers to close without a neighbour', async () => {
    const ledger = new WorkspaceMemoryLedger(1e9);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    const taken = ledger.tryReserve(0, ledger.snapshot().availableBytes);
    if (!taken.ok) throw new Error('the ledger could not be exhausted');
    returnMemory = () => taken.reservation.fail();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Close photo\.png \(2\)/ }));
    });
    await settle();
    expect(screen.getByRole('button', { name: /without opening another photo/ })).toBeTruthy();

    draws = [];
    const encodesBefore = encodes;
    await edit('green');
    await pastDebounce();
    expect(pixels.get(handle.store.canvasRef.current!)).toBe('green');
    expect(draws.filter((draw) => !draw.endsWith(`> ${SIZE.width}x${SIZE.height}`))).toEqual([]);
    expect(encodes).toBe(encodesBefore);
    expect(tiles()).toEqual(['red 256x128', 'blue 256x128']);
  });

  it('frees the copies it holds when the carousel goes', async () => {
    const create = document.createElement.bind(document);
    const made: HTMLCanvasElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const element = create(tag);
      if (tag === 'canvas') made.push(element as HTMLCanvasElement);
      return element;
    }) as typeof document.createElement);
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    await pastDebounce();
    const held = () => made.filter((canvas) => canvas.width === THUMBNAIL_MAX_EDGE);
    expect(held()).toHaveLength(2);

    cleanup();
    await act(async () => {});

    expect(held()).toEqual([]);
  });

  it('drops the copy of a photo that is no longer open', () => {
    const derivatives = new Derivatives();
    const a = { id: 'session-a', data: { documentId: 'doc-a' } };
    const b = { id: 'session-b', data: { documentId: 'doc-b' } };
    const canvas = picture('red');
    markPaintedDocument(canvas, 'doc-a');
    derivatives.update([a, b], a, canvas, 'doc-a');
    markPaintedDocument(canvas, 'doc-b');
    derivatives.update([a, b], b, canvas, 'doc-b');
    expect([...derivatives.getSnapshot().keys()]).toEqual([thumbnailKey(a), thumbnailKey(b)]);

    // What the cache is given to keep is a bounded copy of its own, never the canvas it was taken from.
    for (const { source } of derivatives.getSnapshot().values()) {
      expect(source).not.toBe(canvas);
      const { width, height } = source as HTMLCanvasElement;
      expect([width, height]).toEqual([THUMBNAIL_MAX_EDGE, THUMBNAIL_MAX_EDGE / 2]);
    }

    derivatives.update([b], b, canvas, 'doc-b');
    expect([...derivatives.getSnapshot().keys()]).toEqual([thumbnailKey(b)]);
  });

  it('keeps the editor and the last thumbnail when the copy fails, and copies the next paint', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    await pastDebounce();

    copyFault = 'drawImage';
    await edit('green');
    await pastDebounce();
    expect(tiles()).toEqual(['red 256x128', 'blue 256x128']);
    expect(faulted.map((canvas) => [canvas!.width, canvas!.height])).toEqual([[0, 0]]);
    expect(logged).toHaveBeenCalledOnce();

    copyFault = null;
    await edit('cyan');
    await pastDebounce();
    expect(tiles()).toEqual(['red 256x128', 'cyan 256x128']);
  });

  /** Makes every copy fail in the way `copyFault` names, on a canvas recorded in `faulted`. */
  function breakCopies(fault: NonNullable<typeof copyFault>) {
    copyFault = fault;
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (copyFault === 'createElement') {
        faulted.push(null);
        throw new Error('cannot allocate the copy');
      }
      const canvas = create(tag) as HTMLCanvasElement;
      if (copyFault === 'height') {
        faulted.push(canvas);
        let height = canvas.height;
        Object.defineProperty(canvas, 'height', {
          get: () => height,
          set: (value: number) => {
            if (value > 0) throw new Error('cannot allocate the copy');
            height = value;
          },
        });
      }
      if (copyFault === 'no context' || copyFault === 'getContext throws') {
        faulted.push(canvas);
        canvas.getContext = (() => {
          if (copyFault === 'getContext throws') throw new Error('cannot allocate the copy');
          return null;
        }) as typeof canvas.getContext;
      }
      return canvas;
    }) as typeof document.createElement);
  }

  it.each(['createElement', 'height', 'getContext throws', 'no context', 'drawImage'] as const)(
    'releases a copy that fails (%s), tries that paint once, and keeps the accepted one',
    (fault) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const derivatives = new Derivatives();
      const a = { id: 'session-a', data: { documentId: 'doc-a' } };
      const canvas = picture('red');
      markPaintedDocument(canvas, 'doc-a');
      derivatives.update([a], a, canvas, 'doc-a');
      const accepted = derivatives.getSnapshot().get(thumbnailKey(a))!;

      markPaintedDocument(canvas, 'doc-a');
      breakCopies(fault);
      derivatives.update([a], a, canvas, 'doc-a');
      derivatives.update([a], a, canvas, 'doc-a');
      expect(faulted).toHaveLength(1);
      expect(faulted[0] ? [faulted[0].width, faulted[0].height] : [0, 0]).toEqual([0, 0]);
      expect(derivatives.getSnapshot().get(thumbnailKey(a))).toBe(accepted);
      const { width, height } = accepted.source as HTMLCanvasElement;
      expect([width, height]).toEqual([THUMBNAIL_MAX_EDGE, THUMBNAIL_MAX_EDGE / 2]);

      copyFault = null;
      markPaintedDocument(canvas, 'doc-a');
      derivatives.update([a], a, canvas, 'doc-a');
      expect(derivatives.getSnapshot().get(thumbnailKey(a))!.version).not.toBe(accepted.version);
    }
  );

  it('forgets the failed paint of a photo that is no longer open', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const derivatives = new Derivatives();
    const a = { id: 'session-a', data: { documentId: 'doc-a' } };
    const canvas = picture('red');
    markPaintedDocument(canvas, 'doc-a');
    copyFault = 'drawImage';
    derivatives.update([a], a, canvas, 'doc-a');
    derivatives.update([], undefined, canvas, 'doc-a');

    // The same key and paint again: only a record left behind would stop the copy.
    copyFault = null;
    derivatives.update([a], a, canvas, 'doc-a');
    expect([...derivatives.getSnapshot().keys()]).toEqual([thumbnailKey(a)]);
  });

  it('takes no copy while the active session and the live document name different photos', () => {
    const derivatives = new Derivatives();
    const a = { id: 'session-a', data: { documentId: 'doc-a' } };
    const b = { id: 'session-b', data: { documentId: 'doc-b' } };
    const canvas = picture('blue');
    markPaintedDocument(canvas, 'doc-b');

    // The store already shows B while the workspace snapshot still names A as active.
    derivatives.update([a, b], a, canvas, 'doc-b');
    expect(derivatives.getSnapshot().size).toBe(0);

    derivatives.update([a, b], b, canvas, 'doc-b');
    expect([...derivatives.getSnapshot().keys()]).toEqual([thumbnailKey(b)]);
  });

  it('keeps one cache from two photos to one and back', async () => {
    holding = true;
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    await act(async () => {
      await handle.owner.closePhoto(sessionAt(1), async () => 'discard');
    });
    await settle();
    expect(screen.queryByRole('tablist', { name: 'Open photos' })).toBeNull();
    await add('doc-c', 'cyan');
    // The encode started before the close is still held: a second cache would have started another beside it.
    expect(encodes).toBe(1);
    await release();
    expect(tiles()).toEqual(['red 256x128', 'cyan 256x128']);
  });

  it.each([
    [
      'its next paint',
      async () => {
        await edit('green');
        await add('doc-b', 'blue');
      },
      'green 256x128',
    ],
    [
      'its next activation',
      async () => {
        await add('doc-b', 'blue');
        await switchTo(0);
      },
      'red 256x128',
    ],
  ])('tries a failed encode again at %s, and not before', async (_name, repaintA, expected) => {
    failing = 1;
    mount();
    await open('doc-a', 'red');
    await pastDebounce();
    expect(encodes).toBe(1);
    expect(urls.size).toBe(0);
    await repaintA();
    await pastDebounce();
    expect(tiles()).toEqual([expected, 'blue 256x128']);
  });

  it('frees the copy of a photo closed back to one while a second cannot be opened', async () => {
    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'false');
    const create = document.createElement.bind(document);
    const made: HTMLCanvasElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const element = create(tag);
      if (tag === 'canvas') made.push(element as HTMLCanvasElement);
      return element;
    }) as typeof document.createElement);
    const held = () => made.filter((canvas) => canvas.width === THUMBNAIL_MAX_EDGE);
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    await pastDebounce();
    const [closed] = held();
    expect(pixels.get(closed!)).toBe('blue');

    await act(async () => {
      await handle.owner.closePhoto(sessionAt(1), async () => 'discard');
    });
    await settle();

    expect([closed!.width, closed!.height]).toEqual([0, 0]);
  });

  it('copies and encodes nothing for one photo while a second cannot be opened', async () => {
    vi.stubEnv('VITE_ENABLE_SECOND_PHOTO_OPEN', 'false');
    mount();
    await open('doc-a', 'red');
    await edit('green');
    await pastDebounce();
    expect(encodes).toBe(0);
    expect(urls.size).toBe(0);
  });

  it('waits while the page is held, and shows the newest paint once it lets go', async () => {
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    const before = encodes;
    const letGo = pageView().holdHeavy('export')!;
    await edit('green');
    await edit('cyan');
    await pastDebounce();
    expect(encodes).toBe(before);
    expect(tiles()).toEqual(['red 256x128', 'blue 256x128']);

    await act(async () => letGo());
    await pastDebounce();

    expect(tiles()).toEqual(['red 256x128', 'cyan 256x128']);
    expect(encodes).toBe(before + 1);
  });

  it('keeps each picture through quick A, B, A clicks', async () => {
    mount();
    await open('doc-a', 'red');
    await add('doc-b', 'blue');
    fireEvent.click(screen.getAllByRole('tab')[0]!);
    await settle();
    fireEvent.click(screen.getAllByRole('tab')[1]!);
    await settle();
    fireEvent.click(screen.getAllByRole('tab')[0]!);
    await pastDebounce();
    expect(tiles()).toEqual(['red 256x128', 'blue 256x128']);
  });
});
