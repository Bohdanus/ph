/**
 * PEWORK-2446: what the carousel and layer row thumbnails hold, which `outgoing-photo-census.ts` leaves out.
 *
 * Surfaces are counted by canvas identity and dimensions (RGBA, 4 bytes a pixel). jsdom has no encoder and no memory of
 * its own, so the size of the encoded WebP, codec scratch and resident memory are not measured, and nothing here is a
 * native reading. The store, workspace, renderer, carousel, cache and layer row are the real ones; the harness is the
 * one `WorkspaceCarousel.thumbnails.test.tsx` uses.
 *
 * Encoded size, measured apart from this suite on 2 January 2027 in Chrome 156 with `toBlob('image/webp', 0.82)` on a
 * 256x256 canvas: a two colour gradient 1,250 bytes, opaque random noise 47,566, random noise and alpha 113,896.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { createMockCanvasContext } from '../../../test/setup.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { REFRESH_DEBOUNCE_MS, THUMBNAIL_MAX_EDGE } from '../photoThumbnail.ts';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';
import LayerThumbnail from '../../SidebarRight/LayerThumbnail.tsx';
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

/** Square, so that a thumbnail copy is the largest the carousel makes: 256x256. */
const SIZE = { width: 1000, height: 1000 };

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
  setShown: (shown: boolean) => void;
  setRows: (rows: number) => void;
};
/** False leaves the canvas as it is across a commit, as a deferred or refused repaint does. */
let repaint = true;

/** The canvas area's part: paint the live document in a layout effect. */
function Harness() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const { drawAllLayers } = useLayers();
  const { canvasRef } = store;
  const [shown, setShown] = useState(true);
  const [rows, setRows] = useState(0);
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch, draw: drawAllLayers, setShown, setRows });
    if (repaint && store.hasImage) drawAllLayers();
  }, [owner, store, dispatch, drawAllLayers]);
  return (
    <>
      <canvas ref={canvasRef} />
      <CurrentToolProvider>{shown ? <WorkspaceCarousel /> : null}</CurrentToolProvider>
      {Array.from({ length: rows }, (_, row) => (
        <LayerThumbnail key={row} layer={rowLayer} touchReorderEnabled={false} />
      ))}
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
    sample();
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

function mount() {
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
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

const rowLayer = createMockLayer({ id: 'row', order: 0, pos: { x: 0, y: 0, ...SIZE } });

/** RGBA bytes of one surface, as its dimensions give them. Not a measurement of memory a browser holds. */
const bytes = (canvas: HTMLCanvasElement) => canvas.width * canvas.height * 4;
const COPY = THUMBNAIL_MAX_EDGE * THUMBNAIL_MAX_EDGE * 4;
const ROW = 48 * 32 * 4;

/** Every canvas any code built, by identity. */
let built: HTMLCanvasElement[];
/** The most thumbnail bytes seen alive at once. Sampled wherever a thumbnail surface is read or encoded. */
let peak: number;

const alive = () =>
  built.filter((canvas) => canvas.width > 0 && canvas.width <= THUMBNAIL_MAX_EDGE && bytes(canvas) > 0);
const heldBytes = () => alive().reduce((sum, canvas) => sum + bytes(canvas), 0);
const sample = () => {
  peak = Math.max(peak, heldBytes());
};

beforeEach(() => {
  built = [];
  peak = 0;
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const element = create(tag, options);
    if (tag === 'canvas') built.push(element as HTMLCanvasElement);
    return element;
  }) as typeof document.createElement);
});

async function twoPhotos() {
  mount();
  await open('doc-a', 'red');
  await add('doc-b', 'blue');
  await pastDebounce();
}
const show = async (shown: boolean) => {
  act(() => handle.setShown(shown));
  await settle();
};

describe('thumbnail surfaces held for two open square photos', () => {
  it('settles to one copy per photo, with every encode surface emptied and one URL each', async () => {
    await twoPhotos();
    for (const index of [0, 1, 0]) await switchTo(index);
    await pastDebounce();

    expect(heldBytes()).toBe(2 * COPY);
    expect(alive()).toHaveLength(2);
    expect(urls.size).toBe(2);
    // The peak while nothing is stalled: two copies and the one encode surface.
    expect(peak).toBe(3 * COPY);
  });

  it('holds at most one replaced copy however often the photo is redrawn during a stalled encode', async () => {
    await twoPhotos();
    holding = true;
    await edit('green');
    await pastDebounce();
    for (const word of ['one', 'two', 'three', 'four']) {
      await edit(word);
      sample();
      // The other photo's copy, the newest copy, the replaced copy the encoder reads, and its encode surface.
      expect(heldBytes()).toBe(4 * COPY);
    }
    expect(peak).toBe(4 * COPY);

    holding = false;
    await release();
    await pastDebounce();

    expect(heldBytes()).toBe(2 * COPY);
    expect(urls.size).toBe(2);
    expect(tiles()[1]).toBe('four 256x256');
  });

  it('keeps the copy of a closed photo only until the encode reading it settles', async () => {
    await twoPhotos();
    holding = true;
    await edit('green');
    await pastDebounce();
    await act(async () => {
      await handle.owner.closePhoto(sessionAt(1), async () => 'discard');
    });
    await settle();
    const during = heldBytes();

    holding = false;
    await release();
    await pastDebounce();

    expect(during).toBe(3 * COPY);
    expect(heldBytes()).toBe(COPY);
    expect(urls.size).toBe(1);
  });

  it('frees every surface the carousel made once it is gone and the stalled encode settles', async () => {
    await twoPhotos();
    holding = true;
    await edit('green');
    await pastDebounce();

    await show(false);
    // The copy being read and the encode surface; the idle copy went at once.
    const during = heldBytes();
    holding = false;
    await release();

    expect(during).toBe(2 * COPY);
    expect(heldBytes()).toBe(0);
    expect(urls.size).toBe(0);
  });

  it('adds an encode surface and a copy for every carousel remounted over a stalled encode', async () => {
    await twoPhotos();
    holding = true;
    await edit('green');
    await pastDebounce();
    const levels = [heldBytes()];
    for (const word of ['one', 'two', 'three']) {
      await show(false);
      await show(true);
      await edit(word);
      await pastDebounce();
      levels.push(heldBytes());
    }

    // One encode in flight is a rule of each carousel instance, not of the page: every retired instance keeps its
    // encode surface and the copy it reads, so each remount adds two until the stalled encodes settle.
    expect(levels).toEqual([3, 5, 7, 9].map((copies) => copies * COPY));

    holding = false;
    await release();
    await pastDebounce();

    // The parked photo's copy went with the first carousel, and it has no picture until it is shown again.
    expect(tiles()).toEqual(['none', 'three 256x256']);
    expect(urls.size).toBe(1);
    expect(heldBytes()).toBe(COPY);
  });
});

describe('layer row thumbnails', () => {
  it('hold 6144 nominal bytes per mounted row, and are left to the collector when unmounted', async () => {
    mount();
    const before = built.length;
    await act(async () => handle.setRows(100));
    const rows = built.slice(before);

    expect(rows).toHaveLength(100);
    expect(rows.reduce((sum, canvas) => sum + bytes(canvas), 0)).toBe(100 * ROW);
    expect(screen.getAllByTestId('layer-thumbnail')).toHaveLength(100);

    await act(async () => handle.setRows(0));

    expect(screen.queryAllByTestId('layer-thumbnail')).toHaveLength(0);
    expect(rows.filter((canvas) => canvas.isConnected)).toEqual([]);
    // Nothing empties them: their dimensions stand until the canvases are collected.
    expect(rows.every((canvas) => bytes(canvas) === ROW)).toBe(true);
  });
});
