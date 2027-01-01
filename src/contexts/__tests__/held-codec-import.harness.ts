/**
 * Shared harness for the held codec import tests (PEWORK-302, asynchronous autosave raster lifetime).
 *
 * What is real: `StoreProvider`, `UnsavedChangesProvider`, `CurrentToolProvider`, `AutoSaveProvider`, `useApp`,
 * `useLayers`, `useHistory`, the presentation scope that closes promoted bitmaps, `savePsd` and `loadPsd` (the
 * stored record is decoded with the real reader). What is replaced: the recovery slot (an in-memory record that logs
 * every write), `drawLayersToCanvas` (a navigation's paint is accepted), the brush processor (it fills the layer with
 * a literal colour), canvases (the pixel doubles), `createImageBitmap` (an ImageBitmap double) and the dynamic import
 * of `ag-psd`, which a test can hold. The import is held by putting a `then` on the module object the mock factory
 * returned: the awaited `import()` of every caller then waits for the test, any number of times per file.
 *
 * The ImageBitmap double has three closed-raster behaviours, because the repository's doubles differ:
 * - `browser`: a closed bitmap reports width 0 and height 0 and holds no pixels (the HTML rule for a detached bitmap).
 * - `zeroed`: a closed bitmap keeps its size and its pixels are zeroed (`ownedBitmapFrom` in pixelCanvas.ts).
 * - `detached-throws`: a closed bitmap keeps its size and reading its pixels throws InvalidStateError (the
 *   `SoftBitmap` of history-held-promotion.test.tsx, which stands for a draw from a detached bitmap).
 * Nothing here ran in a browser.
 */
import { act, cleanup, render } from '@testing-library/react';
import { createElement, useLayoutEffect } from 'react';
import { expect, vi } from 'vitest';

import * as storeModule from '../StoreContext.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { UnsavedChangesProvider, useUnsavedChanges } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { captureDocumentSlice } from '../document-slice.ts';
import { issueSaveReceipt } from '../save-receipt.ts';
import { rememberSaveFreshness } from '../save-freshness.ts';
import { useApp } from '../../hooks/useApp.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import * as psdUtils from '../psd-utils.ts';
import * as renderer from '../layer-renderer.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { AutosaveMetadata } from '../autosave-storage.ts';
import { beginHold, endHold, type HoldSeam } from './held-codec-import.seam.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { installPixelCanvasElement, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
import { installTrackedCanvas, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

export const SIZE = { width: 4, height: 3 };
/** The opened photo's literal pixel. */
export const PHOTO_PIXEL = '200,10,10,255';
/** The literal pixel a brush stroke of `value` leaves in the layer (the processor double fills it). */
export const strokePixel = (value: number) => `${value},${255 - value},7,255`;

export type BitmapMode = 'browser' | 'zeroed' | 'detached-throws';

export interface StoredRecord {
  metadata: AutosaveMetadata;
  buffer: ArrayBuffer;
}

export interface StorageSeam {
  slot: StoredRecord | null;
  writes: StoredRecord[];
  /** When set, a write waits for it after its transaction began. */
  gate: Promise<void> | null;
  started: number;
  /** When set, the next write fails with it (once). Optional: a test file whose storage double ignores it never fails. */
  failNext?: Error | null;
}

/** What a closed ImageBitmap does, depending on the mode. Records every read of its pixels after it was closed. */
export class ClosableBitmap {
  closed = false;
  closedAt = '';
  readonly mintedAt: string;
  readonly readsAfterClose: string[] = [];
  private readonly buffer: Uint8ClampedArray;
  private readonly w: number;
  private readonly h: number;
  constructor(width: number, height: number) {
    this.w = width;
    this.h = height;
    this.buffer = new Uint8ClampedArray(width * height * 4);
    this.mintedAt = probe.step;
    probe.minted.push(this);
  }
  fill(rgba: ArrayLike<number>) {
    for (let index = 0; index < this.w * this.h; index += 1) this.buffer.set(Array.from(rgba).slice(0, 4), index * 4);
  }
  copyFrom(data: ArrayLike<number>) {
    this.buffer.set(Array.from(data));
  }
  get width() {
    return this.closed && probe.mode === 'browser' ? 0 : this.w;
  }
  get height() {
    return this.closed && probe.mode === 'browser' ? 0 : this.h;
  }
  get pixels() {
    if (this.closed) {
      this.readsAfterClose.push(probe.step);
      if (probe.mode === 'detached-throws') throw new DOMException('The image source is detached', 'InvalidStateError');
    }
    return this.buffer;
  }
  close() {
    this.closed = true;
    this.closedAt = probe.step;
    this.buffer.fill(0);
  }
}

export interface DrawRecord {
  step: string;
  layer: string;
  /** Whether the raster the draw would use (cache canvas first, else bitmap) had a positive size when it was asked to draw. */
  usable: boolean;
  /** The raster had been closed or given back (a zero size, or a bitmap the test closed) when the export asked to draw it. */
  retired: boolean;
  returned: boolean | 'threw';
}

export interface EncodeRecord {
  step: string;
  /** True when the first record of the captured layers shared its raster with the live layer of the same id. */
  aliasesLive: boolean;
  /** Canvas elements the export created while this encode ran, with their size when the encode settled. */
  scratch: Array<{ width: number; height: number }>;
  outcome: 'pending' | 'resolved' | 'rejected';
  /** What the freshness callback the export was given answered once the import resolved: `none` when it was given no callback. */
  gate: 'none' | 'unasked' | 'allowed' | 'refused';
}

export const probe = {
  step: 'init',
  mode: 'browser' as BitmapMode,
  minted: [] as ClosableBitmap[],
  draws: [] as DrawRecord[],
  errors: [] as string[],
  encodes: [] as EncodeRecord[],
  tracked: [] as readonly TrackedCanvas[],
  parked: null as null | Array<() => void>,
  /** While set, an encode that finished waits for it before it hands its bytes back (the late completion of an encoder). */
  encodedGate: null as null | Promise<void>,
  /** Navigations whose publish step is parked: `remaining` of the next ones are held until `release`. */
  publishPlan: { remaining: 0, held: [] as Array<{ release: () => void }> },
  parkedNavigation: null as null | Promise<void>,
  storage: null as null | StorageSeam,
  editor: null as null | Editor,
  /** What the script itself says each accepted state of the photo layer looks like, by `document|branch|index`. */
  accepted: new Map<string, string>(),
  model: { values: [] as string[], cursor: 0 },
  /** Run once the import was released and the encode had its turn (restores what an action broke for the encode). */
  afterRelease: [] as Array<() => void>,
};

export type Editor = ReturnType<typeof mountEditor>;

export function mountEditor() {
  const h = {} as {
    store: ReturnType<typeof useStore>[0];
    dispatch: ReturnType<typeof useStore>[1];
    autoSave: ReturnType<typeof useAutoSave>;
    app: ReturnType<typeof useApp>;
    layers: ReturnType<typeof useLayers>;
    history: ReturnType<typeof useHistory>;
    unsaved: ReturnType<typeof useUnsavedChanges>;
  };
  const Probe = () => {
    const [store, rawDispatch] = useStore();
    // White-box: this suite is about autosave, so the topology a bare close would need is issued by the fixture, not asked of a menu.
    const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
    const autoSave = useAutoSave();
    const app = useApp();
    const layers = useLayers();
    const history = useHistory();
    const unsaved = useUnsavedChanges();
    useLayoutEffect(() => {
      Object.assign(h, { store, dispatch, autoSave, app, layers, history, unsaved });
    });
    return null;
  };
  render(
    createElement(
      StoreProvider,
      null,
      createElement(
        UnsavedChangesProvider,
        null,
        createElement(CurrentToolProvider, null, createElement(AutoSaveProvider, null, createElement(Probe)))
      )
    )
  );
  probe.editor = h;
  return h;
}

export async function flush() {
  await act(async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  });
}

export async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  });
}

/** Loads the real codec once, outside fake time: the first import needs real file reads. */
export async function warmCodec() {
  await import('ag-psd');
}

/** Everything a test needs from `beforeEach`, in the order the doubles depend on each other. */
export function beginTest(mode: BitmapMode, seams: { storage: StorageSeam }) {
  probe.mode = mode;
  probe.step = 'init';
  probe.minted.length = 0;
  probe.draws.length = 0;
  probe.errors.length = 0;
  probe.encodes.length = 0;
  probe.parked = null;
  probe.accepted.clear();
  probe.encodedGate = null;
  probe.publishPlan = { remaining: 0, held: [] };
  probe.parkedNavigation = null;
  probe.model = { values: [], cursor: 0 };
  probe.afterRelease = [];
  seams.storage.slot = null;
  seams.storage.writes.length = 0;
  seams.storage.gate = null;
  seams.storage.started = 0;
  seams.storage.failNext = null;
  probe.storage = seams.storage;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  probe.tracked = installTrackedCanvas();
  installPixelCanvasElement();

  // Every canvas element created while an encode runs is the export's own scratch.
  const createdInEncode: HTMLCanvasElement[][] = [];
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const element = realCreate(tag, options);
    if (tag === 'canvas' && probe.encodes.some((encode) => encode.outcome === 'pending')) {
      createdInEncode[probe.encodes.length - 1]?.push(element as HTMLCanvasElement);
    }
    return element;
  }) as typeof document.createElement);

  vi.stubGlobal('createImageBitmap', (source: unknown) => {
    const make = () => {
      const read = readPixelSource(source)!;
      const bitmap = new ClosableBitmap(read.width, read.height);
      bitmap.copyFrom(read.data);
      return bitmap;
    };
    if (probe.parked) {
      const parked = probe.parked;
      return new Promise((resolve) => {
        parked.push(() => resolve(make()));
      });
    }
    return Promise.resolve(make());
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    probe.errors.push(args.map((part) => (part instanceof Error ? part.message : String(part))).join(' '));
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // A History navigation can be parked at its publish step, which leaves its state provisional until it is released.
  const realUseStore = storeModule.useStore;
  vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
    const [state, dispatch] = realUseStore();
    return [
      {
        ...state,
        publishDurableNavigationPresentation: (attemptId?: number) => {
          const plan = probe.publishPlan;
          if (plan.remaining <= 0) return state.publishDurableNavigationPresentation(attemptId);
          plan.remaining -= 1;
          return new Promise((resolve) => {
            plan.held.push({ release: () => resolve(state.publishDurableNavigationPresentation(attemptId)) });
          });
        },
      },
      dispatch,
    ] as ReturnType<typeof useStore>;
  });
  vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);

  const realSave = psdUtils.savePsd;
  vi.spyOn(psdUtils, 'savePsd').mockImplementation(async (layers, size, frame, beforeRasterize, resolution) => {
    const record: EncodeRecord = {
      step: probe.step,
      aliasesLive: false,
      scratch: [],
      outcome: 'pending',
      gate: beforeRasterize ? 'unasked' : 'none',
    };
    const asked = beforeRasterize
      ? () => {
          try {
            const live = beforeRasterize();
            record.gate = 'allowed';
            return live;
          } catch (error) {
            record.gate = 'refused';
            throw error;
          }
        }
      : undefined;
    probe.encodes.push(record);
    createdInEncode.push([]);
    const live = probe.editor?.store.getCurrentState().layers ?? {};
    const first = Object.values(layers)[0];
    record.aliasesLive =
      !!first && live[first.id]?.bitmap === first.bitmap && live[first.id]?.tmpCanvas === first.tmpCanvas;
    const index = probe.encodes.length - 1;
    try {
      const buffer = await realSave(layers, size, frame, asked, resolution);
      record.outcome = 'resolved';
      if (probe.encodedGate) await probe.encodedGate;
      return buffer;
    } catch (error) {
      record.outcome = 'rejected';
      throw error;
    } finally {
      record.scratch = (createdInEncode[index] ?? []).map(({ width, height }) => ({ width, height }));
    }
  });

  const realDraw = renderer.drawLayerSource;
  vi.spyOn(renderer, 'drawLayerSource').mockImplementation((context, layer, ...rest) => {
    const raster = (layer.tmpCanvas ?? layer.bitmap) as { width: number; height: number } | null;
    const usable = !!raster && raster.width > 0 && raster.height > 0;
    const retired = !usable || (raster instanceof ClosableBitmap && raster.closed);
    let returned: boolean | 'threw' = 'threw';
    try {
      returned = realDraw(context, layer, ...rest);
      return returned;
    } finally {
      probe.draws.push({ step: probe.step, layer: layer.name, usable, retired, returned });
    }
  });

  // A stroke fills the layer with a colour derived from its size, so every accepted state has its own literal pixel.
  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation(() => (args: unknown) => {
    const value = (args as { size: number }).size;
    const canvas = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
    for (let index = 0; index < SIZE.width * SIZE.height; index += 1)
      canvas.ctx.pixels.set([value, 255 - value, 7, 255], index * 4);
    return [canvas as unknown as OffscreenCanvas];
  });
}

export function endTest(seam: HoldSeam) {
  endHold(seam);
  cleanup();
  probe.editor = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

function photoLayer(name: string, order: number, rgba: readonly number[]): Layer {
  const raster = new ClosableBitmap(SIZE.width, SIZE.height);
  raster.fill(rgba);
  const bitmap = raster as unknown as ImageBitmap;
  return {
    id: name,
    name,
    isBedrock: order === 0,
    tmpCanvas: null,
    bitmap,
    source: { kind: 'image', bitmap, name, isBedrock: order === 0, size: SIZE } as ImageLayerSource,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, ...SIZE },
    presentationBounds: null,
    operations: [],
  };
}

/** Opens a dirty document of one photo layer (or two, when `extra`), and gives the store a canvas for navigations. */
export async function openPhoto(h: Editor, name = 'photo', extra = false) {
  const layers: Record<string, Layer> = { [name]: photoLayer(name, 0, [200, 10, 10, 255]) };
  if (extra) layers.extra = photoLayer('extra', 1, [1, 2, 3, 255]);
  await act(async () => {
    await h.app.setImageFromUpload(
      { fileName: `${name}.psd`, document: { size: { ...SIZE }, warnings: [], layers: layers as LayersRecord } },
      { hasUnsavedChanges: true }
    );
  });
  h.store.canvasRef.current = document.createElement('canvas');
  probe.model = { values: [PHOTO_PIXEL], cursor: 0 };
  noteAccepted(h);
}

export const keyOf = (h: Editor) => `${h.store.documentId}|${h.store.branchRevision}|${h.store.historyIndex}`;

/** Records the script's own expectation for the state the store has just accepted. */
function noteAccepted(h: Editor) {
  probe.accepted.set(keyOf(h), probe.model.values[probe.model.cursor]!);
}

export async function stroke(h: Editor, value: number) {
  const id = h.store.activeLayerId!;
  await act(async () => {
    expect(
      await h.layers.updateLayerByTool({ id, toolArgs: { toolName: 'brush', size: value } as unknown as ToolArgs })
    ).toBe(true);
  });
  await advance(20);
  const { values, cursor } = probe.model;
  probe.model = { values: [...values.slice(0, cursor + 1), strokePixel(value)], cursor: cursor + 1 };
  noteAccepted(h);
}

export async function undo(h: Editor) {
  await act(async () => {
    await h.history.undo();
  });
  await advance(20);
  probe.model.cursor = Math.max(0, probe.model.cursor - 1);
  noteAccepted(h);
}

export async function redo(h: Editor) {
  await act(async () => {
    await h.history.redo();
  });
  await advance(20);
  probe.model.cursor = Math.min(probe.model.values.length - 1, probe.model.cursor + 1);
  noteAccepted(h);
}

export type ActionName =
  | 'none'
  | 'undo'
  | 'redo'
  | 'undo+redo'
  | 'new stroke'
  | 'undo+new stroke'
  | 'delete extra layer'
  | 'undo+delete extra layer'
  | 'new blank document'
  | 'open another document'
  | 'close live document'
  | 'save completes'
  | 'save result without a receipt'
  | 'encoder loses its 2d context'
  | 'undo then redo parked'
  | 'accept parked redo'
  | 'unmount the provider'
  | 'storage write fails once'
  | 'promotion lands'
  | 'park and switch back';

export const ACTIONS: Record<ActionName, (h: Editor) => Promise<void>> = {
  none: async () => undefined,
  undo: (h) => undo(h),
  redo: (h) => redo(h),
  'undo+redo': async (h) => {
    await undo(h);
    await redo(h);
  },
  'new stroke': (h) => stroke(h, 30),
  'undo+new stroke': async (h) => {
    await undo(h);
    await stroke(h, 40);
  },
  'delete extra layer': async (h) => {
    const extra = Object.values(h.store.layers).find((layer) => layer.name === 'extra')!;
    await act(async () => {
      h.layers.removeLayer(extra.id);
    });
    await advance(20);
  },
  'undo+delete extra layer': async (h) => {
    await undo(h);
    const extra = Object.values(h.store.layers).find((layer) => layer.name === 'extra')!;
    await act(async () => {
      h.layers.removeLayer(extra.id);
    });
    await advance(20);
  },
  'new blank document': async (h) => {
    await act(async () => {
      h.app.setBlankImage({ size: { ...SIZE }, color: '#ffffff', opacity: 1, isBedrock: true });
    });
    await advance(20);
  },
  'open another document': async (h) => {
    h.store.canvasRef.current = null;
    await act(async () => {
      await h.app.setImageFromUpload(
        {
          fileName: 'other.psd',
          document: { size: { ...SIZE }, warnings: [], layers: { other: photoLayer('other', 0, [9, 9, 9, 255]) } },
        },
        { hasUnsavedChanges: true }
      );
    });
    await advance(20);
  },
  'close live document': async (h) => {
    await act(async () => {
      h.dispatch({ type: 'CLOSE_LIVE_DOCUMENT' });
    });
    await advance(20);
  },
  'save completes': async (h) => {
    // What the Save writer hands back once the file is written: the result, with the receipt it issued for the cursor it exported.
    const response = { fileName: 'photo.psd', format: 'psd' } as const;
    const receipt = issueSaveReceipt({
      documentId: h.store.documentId,
      fileName: response.fileName,
      cursor: {
        documentRevision: h.store.documentRevision,
        branchRevision: h.store.branchRevision,
        historyIndex: h.store.historyIndex,
      },
    });
    await act(async () => {
      h.app.handleImageSave(rememberSaveFreshness({ ...response }, () => undefined, receipt));
    });
    await advance(20);
  },
  'save result without a receipt': async (h) => {
    await act(async () => {
      h.app.handleImageSave({ fileName: 'photo.psd', format: 'psd' });
    });
    await advance(20);
  },
  'undo then redo parked': async (h) => {
    await undo(h);
    probe.publishPlan.remaining = 1;
    await act(async () => {
      probe.parkedNavigation = h.history.redo();
    });
    await advance(5);
  },
  'accept parked redo': async (h) => {
    const held = probe.publishPlan.held.shift();
    expect(held).toBeDefined();
    await act(async () => {
      held!.release();
      await probe.parkedNavigation;
    });
    await advance(20);
    probe.model.cursor = Math.min(probe.model.values.length - 1, probe.model.cursor + 1);
    noteAccepted(h);
  },
  'unmount the provider': async () => {
    cleanup();
    await advance(20);
  },
  'storage write fails once': async () => {
    probe.storage!.failNext = new Error('The storage quota was exceeded');
  },
  'encoder loses its 2d context': async () => {
    // Nothing about the document changes: the export itself fails once it runs.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    probe.afterRelease.push(() => installPixelCanvasElement());
  },
  'promotion lands': async () => {
    const parked = probe.parked ?? [];
    probe.parked = null;
    await act(async () => {
      for (const go of parked) go();
    });
    await advance(20);
  },
  'park and switch back': async (h) => {
    const slice = captureDocumentSlice(h.store.getCurrentState());
    await act(async () => {
      h.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
    });
    await advance(20);
    await act(async () => {
      h.dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: slice } });
    });
    await advance(20);
  },
};

/** The layers of a stored record, decoded with the real reader: name to the first pixel of the layer. */
export async function decodeRecord(record: StoredRecord | null) {
  if (!record) return null;
  const document = await psdUtils.loadPsd(record.buffer);
  const layers: Record<string, string> = {};
  for (const layer of Object.values(document.layers)) {
    layers[layer.name] = Array.from(readPixelSource(layer.bitmap)!.data.slice(0, 4)).join(',');
  }
  const { historyIndex, branchRevision, documentId } = record.metadata;
  return { historyIndex, branchRevision, documentId, layers };
}

export type Decoded = NonNullable<Awaited<ReturnType<typeof decodeRecord>>>;

/**
 * The independent oracle, written from the contract: a stored record is right only when the state its metadata names
 * was accepted by the script and the photo layer it holds is that state's literal pixel.
 */
export function judge(record: Decoded | null): string {
  if (!record) return 'empty';
  const key = `${record.documentId}|${record.branchRevision}|${record.historyIndex}`;
  const expected = probe.accepted.get(key);
  if (expected === undefined) return 'other-document';
  const got = record.layers.photo;
  if (got === expected) return 'ok';
  return got === '0,0,0,0' || got === undefined
    ? `blank (expected ${expected})`
    : `wrong ${got} (expected ${expected})`;
}

export interface ScenarioOptions {
  seams: { hold: HoldSeam; storage: StorageSeam };
  actions: readonly ActionName[];
  /** When the actions run: before the capture, while the import is held, after the encode and before its result is used, while the write is held, or after the write. */
  phase?: 'pre' | 'hold' | 'encoded' | 'write' | 'after';
  /** `late-promotion`: the second stroke's promotion is parked, so the capture sees its cache canvas and the old bitmap. */
  prelude?: 'none' | 'undo' | 'late-promotion';
  twoLayers?: boolean;
  /** Actions run after the import was released and its first consequences had their turn, before 30 s pass with no input. */
  then?: readonly ActionName[];
}

export interface ScenarioResult {
  heldCount: number;
  keyAtCapture: string;
  keyAfter: string;
  before: Decoded | null;
  /** Records written between the release of the import and the end of the actions. */
  writesAtRelease: Decoded[];
  slotAfterRelease: Decoded | null;
  /** Records written during the following 30 s of fake time with no further input. */
  laterWrites: Decoded[];
  slotLater: Decoded | null;
  draws: DrawRecord[];
  encodes: EncodeRecord[];
  errors: string[];
  /** Bitmaps closed while the import was held. */
  closedWhileHeld: number;
  /** Bitmaps closed at the step where the import was released (by the encode, the write or the provider). */
  closedAtRelease: number;
  /** Tracked layer canvases that received a release between the release of the import and the end of the run. */
  canvasesReleasedByEncode: number;
  pendingTimers: number;
  /** The store's own unsaved-changes flag and file name when the run ended. */
  unsavedAtEnd: boolean;
  fileNameAtEnd: string;
}

/**
 * The scenario every case shares: open a one-layer photo, store index 1 (stroke 10), make index 2 (stroke 20), hold the
 * import, let autosave capture, run the actions, release, then let 30 s pass with no input.
 */
export async function heldScenario(options: ScenarioOptions): Promise<ScenarioResult> {
  const { hold, storage } = options.seams;
  const phase = options.phase ?? 'hold';
  const prelude = options.prelude ?? 'none';
  const h = mountEditor();
  await flush();
  probe.step = 'open';
  await openPhoto(h, 'photo', options.twoLayers === true);
  await advance(1500);
  probe.step = 'stroke10';
  await stroke(h, 10);
  await advance(12_000);
  const before = await decodeRecord(storage.slot);

  probe.step = 'stroke20';
  if (prelude === 'late-promotion') probe.parked = [];
  await stroke(h, 20);
  if (prelude === 'undo') {
    probe.step = 'prelude-undo';
    await undo(h);
  }
  if (phase === 'pre') {
    probe.step = 'action-before-capture';
    for (const action of options.actions) await ACTIONS[action](h);
  }
  probe.step = 'capture';
  probe.draws.length = 0;
  probe.errors.length = 0;
  const encodesBefore = probe.encodes.length;
  const writesBefore = storage.writes.length;
  beginHold(hold);
  await advance(12_000);
  const heldCount = hold.held;
  const keyAtCapture = keyOf(h);

  if (phase === 'hold') {
    probe.step = 'action-in-hold';
    for (const action of options.actions) await ACTIONS[action](h);
  }
  const closedWhileHeld = probe.minted.filter((bitmap) => bitmap.closed).length;
  const releasesBefore = probe.tracked.map(
    (canvas) => canvas.events.filter((event) => event.kind === 'set-width:0').length
  );

  probe.step = 'release';
  let openGate = () => undefined as void;
  if (phase === 'write') {
    storage.gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
  }
  let openEncoded = () => undefined as void;
  if (phase === 'encoded') {
    probe.encodedGate = new Promise<void>((resolve) => {
      openEncoded = resolve;
    });
  }
  endHold(hold);
  await flush();
  for (const restore of probe.afterRelease.splice(0)) restore();
  if (phase === 'encoded') {
    probe.step = 'action-after-encode';
    for (const action of options.actions) await ACTIONS[action](h);
    probe.encodedGate = null;
    openEncoded();
    await flush();
  }
  if (phase === 'write') {
    probe.step = 'action-in-write';
    for (const action of options.actions) await ACTIONS[action](h);
    storage.gate = null;
    openGate();
    await flush();
  }
  if (phase === 'after') {
    probe.step = 'action-after-write';
    for (const action of options.actions) await ACTIONS[action](h);
  }
  if (options.then?.length) {
    probe.step = 'then';
    for (const action of options.then) await ACTIONS[action](h);
  }
  const closedAtRelease = probe.minted.filter((bitmap) => bitmap.closedAt === 'release').length;
  const canvasesReleasedByEncode = probe.tracked.filter(
    (canvas, index) =>
      index < releasesBefore.length &&
      canvas.events.filter((event) => event.kind === 'set-width:0').length > releasesBefore[index]!
  ).length;
  const writesAtRelease = await Promise.all(storage.writes.slice(writesBefore).map((record) => decodeRecord(record)));
  const slotAfterRelease = await decodeRecord(storage.slot);
  const writesMid = storage.writes.length;

  probe.step = 'settle';
  await advance(30_000);
  await flush();
  const laterWrites = await Promise.all(storage.writes.slice(writesMid).map((record) => decodeRecord(record)));
  return {
    heldCount,
    keyAtCapture,
    keyAfter: keyOf(h),
    before,
    writesAtRelease: writesAtRelease as Decoded[],
    slotAfterRelease,
    laterWrites: laterWrites as Decoded[],
    slotLater: await decodeRecord(storage.slot),
    draws: [...probe.draws],
    encodes: probe.encodes.slice(encodesBefore),
    errors: [...probe.errors],
    closedWhileHeld,
    closedAtRelease,
    canvasesReleasedByEncode,
    pendingTimers: vi.getTimerCount(),
    unsavedAtEnd: h.store.hasUnsavedChanges,
    fileNameAtEnd: h.store.fileName,
  };
}

/** Reads of a raster that was already retired when the export asked to draw it. */
export const staleReads = (result: ScenarioResult) => result.draws.filter((draw) => draw.retired);

export { beginHold, endHold, type HoldSeam };
