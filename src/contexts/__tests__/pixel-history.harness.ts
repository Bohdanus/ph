/**
 * A harness for tests that drive the real history hooks over a software canvas and compare what a session shows after
 * undo, redo, jumps and switched-off entries with what a straight session shows that only ever did the entries still
 * in force (PEWORK-1308). It also compares the live layers with the durable replay of the same history.
 *
 * A test file using it must mock the layer renderer itself (`vi.mock` is hoisted per file) and call
 * `installCanvasGlobals()` and `installPaintStubs()` before each test and `releaseAll()` after each.
 *
 * Brush, eraser and paint bucket are replaced by a stub that writes one recorded pixel, so a replay writes it again; the
 * smudge, the transform, the levels filter, the creator tools, the reposition tool, selections and crops are the real
 * ones, over a canvas stub that honours the transform and nothing else.
 */
import { act, renderHook } from '@testing-library/react';
import { vi } from 'vitest';

import { AssetRegistry, getAssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import type { BitmapSource, Selection, Size } from '../general-types.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerId } from '../layer-types.ts';
import { materializeLayer } from '../materialization.ts';
import { processorPresentationBounds } from '../presentation-evaluator.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';

// ---------------------------------------------------------------------------------------------- canvas stub

type PixelCarrier = { data?: Uint8ClampedArray; pixels?: Uint8ClampedArray };

export function bytesOf(source: unknown): Uint8ClampedArray {
  const carrier = source as PixelCarrier;
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return bytes;
}

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** `m` after `n`: points go through `n` first. */
const compose = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !Number.isFinite(det)) return null;
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

/**
 * A canvas of 8-bit pixels that honours the transform: a draw lands where the current matrix puts it, one nearest pixel
 * per destination pixel, with no smoothing and opaque-or-clear pixels only. Filters and blend modes are ignored.
 */
export class SoftCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  transferToImageBitmap() {
    return { width: this.width, height: this.height, pixels: this.data.slice(), close() {} };
  }
  getContext() {
    const canvas = { data: this.data, width: this.width, height: this.height };
    let matrix: Matrix = [...IDENTITY];
    const saved: Matrix[] = [];
    /** Every destination pixel whose centre the rectangle covers, under the current matrix. */
    const fillRectangle = (value: number, x: number, y: number, width: number, height: number) => {
      const back = invert(matrix);
      if (!back) return;
      for (let py = 0; py < canvas.height; py++)
        for (let px = 0; px < canvas.width; px++) {
          const ux = back[0] * (px + 0.5) + back[2] * (py + 0.5) + back[4];
          const uy = back[1] * (px + 0.5) + back[3] * (py + 0.5) + back[5];
          if (ux >= x && ux < x + width && uy >= y && uy < y + height)
            canvas.data.fill(value, (py * canvas.width + px) * 4, (py * canvas.width + px) * 4 + 4);
        }
    };
    return {
      save() {
        saved.push([...matrix]);
      },
      restore() {
        const top = saved.pop();
        if (top) matrix = top;
      },
      translate(x: number, y: number) {
        matrix = compose(matrix, [1, 0, 0, 1, x, y]);
      },
      scale(x: number, y: number) {
        matrix = compose(matrix, [x, 0, 0, y, 0, 0]);
      },
      rotate(angle: number) {
        matrix = compose(matrix, [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0]);
      },
      transform(a: number, b: number, c: number, d: number, e: number, f: number) {
        matrix = compose(matrix, [a, b, c, d, e, f]);
      },
      setTransform(
        a: number | { a: number; b: number; c: number; d: number; e: number; f: number },
        b = 0,
        c = 0,
        d = 0,
        e = 0,
        f = 0
      ) {
        matrix = typeof a === 'number' ? [a, b, c, d, e, f] : [a.a, a.b, a.c, a.d, a.e, a.f];
      },
      resetTransform() {
        matrix = [...IDENTITY];
      },
      fillStyle: '' as unknown,
      filter: '',
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      fillRect(x: number, y: number, width: number, height: number) {
        fillRectangle(255, x, y, width, height);
      },
      clearRect(x: number, y: number, width: number, height: number) {
        fillRectangle(0, x, y, width, height);
      },
      drawImage(source: unknown, ...at: number[]) {
        const from = source as { width: number; height: number };
        const bytes = bytesOf(source);
        const [sx, sy, sw, sh, x, y, width, height] =
          at.length >= 8
            ? at
            : [0, 0, from.width, from.height, at[0]!, at[1]!, at[2] ?? from.width, at[3] ?? from.height];
        if (!width || !height || !sw || !sh) return;
        const back = invert(matrix);
        if (!back) return;
        const corners = [
          [x!, y!],
          [x! + width, y!],
          [x!, y! + height],
          [x! + width, y! + height],
        ].map(
          ([cx, cy]) =>
            [matrix[0] * cx! + matrix[2] * cy! + matrix[4], matrix[1] * cx! + matrix[3] * cy! + matrix[5]] as const
        );
        const x0 = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[0]))));
        const x1 = Math.min(canvas.width, Math.ceil(Math.max(...corners.map((c) => c[0]))));
        const y0 = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[1]))));
        const y1 = Math.min(canvas.height, Math.ceil(Math.max(...corners.map((c) => c[1]))));
        for (let py = y0; py < y1; py++)
          for (let px = x0; px < x1; px++) {
            const ux = back[0] * (px + 0.5) + back[2] * (py + 0.5) + back[4];
            const uy = back[1] * (px + 0.5) + back[3] * (py + 0.5) + back[5];
            const fx = (ux - x!) / width;
            const fy = (uy - y!) / height;
            if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) continue;
            const col = Math.floor(sx! + fx * sw);
            const row = Math.floor(sy! + fy * sh);
            if (col < 0 || row < 0 || col >= from.width || row >= from.height) continue;
            const i = (row * from.width + col) * 4;
            if (bytes[i + 3] === 0) continue;
            canvas.data.set(bytes.subarray(i, i + 4), (py * canvas.width + px) * 4);
          }
      },
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData(x: number, y: number, width: number, height: number) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const sy = row + y;
          if (sy < 0 || sy >= canvas.height) continue;
          for (let col = 0; col < width; col++) {
            const sx = col + x;
            if (sx < 0 || sx >= canvas.width) continue;
            data.set(
              canvas.data.subarray((sy * canvas.width + sx) * 4, (sy * canvas.width + sx) * 4 + 4),
              (row * width + col) * 4
            );
          }
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++)
          for (let col = 0; col < image.width; col++) {
            const tx = col + x;
            const ty = row + y;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            canvas.data.set(
              image.data.subarray((row * image.width + col) * 4, (row * image.width + col) * 4 + 4),
              (ty * canvas.width + tx) * 4
            );
          }
      },
    };
  }
}

export function installCanvasGlobals() {
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas) => ({
    width: source.width,
    height: source.height,
    pixels: bytesOf(source).slice(),
    close() {},
  }));
}

/** The pixel the stub writes for a brush, eraser or paint bucket stroke: `[value, 1, 2, 255]`. */
export const strokePixel = (value: number) => [value, 1, 2, 255];

export function installPaintStubs() {
  // A tool-made layer has `backingScale` device pixels per layer pixel: the density of the display.
  vi.spyOn(toolProcessors.draw, 'imageProcessor').mockImplementation(((params: { size: Size; backingScale?: number }) =>
    () => {
      const scale = params.backingScale ?? 1;
      const out = new SoftCanvas(Math.round(params.size.width * scale), Math.round(params.size.height * scale));
      out.data.fill(123);
      return [out as unknown as BitmapSource];
    }) as never);
  for (const toolName of ['brush', 'eraser', 'paint-bucket'] as const) {
    vi.spyOn(toolProcessors[toolName], 'imageProcessor').mockImplementation(((params: { bitmap: BitmapSource }) =>
      (args: { value: number; index: number }) => {
        const staged = params.bitmap;
        const out = new SoftCanvas(staged.width, staged.height);
        out.data.set(bytesOf(staged));
        out.data.set(strokePixel(args.value), (args.index % (staged.width * staged.height)) * 4);
        return [out as unknown as BitmapSource];
      }) as never);
  }
}

/** The display's density: tool-made layers and the document frame follow it. */
export function setDensity(density: number) {
  Object.defineProperty(window, 'devicePixelRatio', { value: density, configurable: true });
}

// ---------------------------------------------------------------------------------------------- random numbers

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------- mounted document

export const DOC: Size = { width: 60, height: 60 };

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}
export type Hook = ReturnType<typeof renderHook<ReturnType<typeof useHarness>, unknown>>;

const mounted = new Map<Hook, string>();

export function release(hook: Hook) {
  const documentId = mounted.get(hook);
  if (documentId === undefined) return;
  mounted.delete(hook);
  hook.unmount();
  getAssetRegistry().disposeDocument(documentId);
}

export function releaseAll() {
  for (const hook of [...mounted.keys()]) release(hook);
}

export type Base = { x: number; y: number; w: number; h: number };

/** A document with one opaque raster layer, "raster", placed at `base` at scale 1. */
export function mount(documentId: string, base: Base = { x: 10, y: 8, w: 6, h: 5 }): Hook {
  const source = new SoftCanvas(base.w, base.h);
  for (let i = 0; i < base.w * base.h; i++) source.data.set([10 + (i % 200), 20, 30, 255], i * 4);
  const layer: Layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as unknown as BitmapSource,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: base.x, y: base.y, width: base.w, height: base.h },
    presentationBounds: null,
    operations: [],
  };
  const layers = { raster: layer };
  const frame = documentFrameFromSize(DOC);
  const hook = renderHook(useHarness, { wrapper: StoreProvider }) as unknown as Hook;
  act(() => {
    hook.result.current.store.canvasRef.current = document.createElement('canvas');
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'raster',
            documentSource: { layers, size: DOC, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: DOC, documentFrame: frame, activeLayerId: 'raster', hasImage: true },
      },
    });
  });
  mounted.set(hook, documentId);
  return hook;
}

/**
 * A fixture, not a command: re-opens the live document with the given timeline and the layers it has now, as an Open that carried that
 * timeline would. It is how a test gets the Store to hold a history the app would not have produced, since the hook's own commands name
 * a row of the accepted timeline and never take a timeline of their own.
 */
export function seedTimeline(hook: Hook, history: HistoryItem[], historyIndex: number) {
  const { store, dispatch } = hook.result.current;
  act(() => {
    dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: store.documentId,
        history,
        historyIndex,
        updates: {
          layers: store.layers,
          totalSize: store.totalSize,
          documentFrame: store.documentFrame,
          activeLayerId: store.activeLayerId,
          hasImage: true,
        },
      },
    });
  });
}

let settling = true;
/** Whether a step waits for the cache promotion that follows a commit (it is asynchronous); the default. */
export const setSettling = (on: boolean) => {
  settling = on;
};

/** Runs a step inside `act`, then lets the cache promotion that follows a commit land. */
export const run = async (step: () => unknown) => {
  await act(async () => {
    await step();
  });
  if (!settling) return;
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};

const tool = async (hook: Hook, args: unknown, id: LayerId): Promise<boolean> => {
  let ok = false;
  await run(async () => {
    ok = await hook.result.current.layers.updateLayerByTool({ id, toolArgs: args as ToolArgs });
  });
  return ok;
};

/** The layer the edits go to: the top-most one. */
export const topLayerId = (hook: Hook): LayerId => {
  const layers = Object.values(hook.result.current.store.layers);
  return layers.reduce((top, layer) => (layer.order > top.order ? layer : top), layers[0]!).id;
};

/** Layers made by a tool get a random id: name them by stacking order, which a replay of the same edits reproduces. */
export const labelOf = (layers: Record<string, Layer>, id: string) => (id === 'raster' ? id : `L${layers[id]?.order}`);

export const topLayer = (hook: Hook) => hook.result.current.store.layers[topLayerId(hook)]!;

/** The raster a layer shows: its cache if it has one. */
export const shownRaster = (layer: Layer) => (layer.tmpCanvas ?? layer.bitmap) as unknown as SoftCanvas;

// ---------------------------------------------------------------------------------------------- edits

export type Side = 'left' | 'right' | 'top' | 'bottom';

export type Spec =
  | { k: 'paint'; tool: 'brush' | 'eraser' | 'paint-bucket'; value: number; index: number }
  | { k: 'move'; x: number; y: number }
  /** An absolute rectangle for the layer. */
  | { k: 'resize'; x: number; y: number; w: number; h: number }
  /** A resize that only adds room on each side of the place the layer has when it is done. */
  | { k: 'grow'; left: number; top: number; right: number; bottom: number }
  | { k: 'flip' }
  | { k: 'filter' }
  /** A rectangle given as fractions of the layer. */
  | { k: 'select'; id: string; fx1: number; fy1: number; fx2: number; fy2: number; feather: number }
  | { k: 'selmove'; dx: number; dy: number }
  | { k: 'smudge'; side: Side }
  | { k: 'crop'; angle: number; inset: number }
  | { k: 'imageSize'; w: number; h: number }
  | { k: 'deleteCropped'; inset: number }
  | { k: 'newDraw'; x: number; y: number; w: number; h: number }
  | { k: 'newBlank'; x: number; y: number; w: number; h: number }
  | { k: 'newImage'; x: number; y: number; w: number; h: number }
  | { k: 'remove' };

const flipArgs = { ...defaultSettings.transform, toolName: 'transform', mirrorH: true };
const levelsArgs = { ...defaultSettings.levels, toolName: 'levels', brightness: 120 };

/** Does the spec; true when it added a history entry. */
export async function perform(hook: Hook, spec: Spec): Promise<boolean> {
  const store = () => hook.result.current.store;
  const before = { last: store().history.at(-1)!.id, length: store().history.length, index: store().historyIndex };
  const id = topLayerId(hook);
  const place = () => processorPresentationBounds(store().layers[id]!);
  let ok = true;
  switch (spec.k) {
    case 'paint':
      ok = await tool(hook, { toolName: spec.tool, value: spec.value, index: spec.index }, id);
      break;
    case 'move':
      ok = await tool(hook, { toolName: 'reposition', move: { x: spec.x, y: spec.y } }, id);
      break;
    case 'resize':
      ok = await tool(
        hook,
        { toolName: 'reposition', resize: { x: spec.x, y: spec.y, width: spec.w, height: spec.h } },
        id
      );
      break;
    case 'grow': {
      const at = place();
      ok = await tool(
        hook,
        {
          toolName: 'reposition',
          resize: {
            x: at.x - spec.left,
            y: at.y - spec.top,
            width: at.width + spec.left + spec.right,
            height: at.height + spec.top + spec.bottom,
          },
        },
        id
      );
      break;
    }
    case 'flip':
      ok = await tool(hook, flipArgs, id);
      break;
    case 'filter':
      ok = await tool(hook, levelsArgs, id);
      break;
    case 'select': {
      const at = store().layers[id]!.pos;
      const x1 = Math.floor(at.x + spec.fx1 * at.width);
      const y1 = Math.floor(at.y + spec.fy1 * at.height);
      const committed = createCommittedRectangleSelection({
        id: spec.id,
        rect: {
          x1,
          y1,
          x2: Math.max(x1 + 1, Math.floor(at.x + spec.fx2 * at.width)),
          y2: Math.max(y1 + 1, Math.floor(at.y + spec.fy2 * at.height)),
        },
        imageSize: DOC,
      });
      if (!committed) return false;
      await run(() =>
        hook.result.current.selection.commitSelection(
          { ...committed, metadata: { featherRadius: spec.feather } } as Selection,
          'create'
        )
      );
      break;
    }
    case 'selmove': {
      const sel = store().selections.at(-1);
      if (!sel) return false;
      const layerBounds = place();
      ok = await tool(
        hook,
        {
          toolName: 'reposition',
          selectionMove: {
            selectionId: sel.id,
            selection: getSelectionProcessorSnapshot(sel, layerBounds),
            delta: { x: spec.dx, y: spec.dy },
            layerBounds,
            outlineOrigin: { x: sel.pos.x + spec.dx, y: sel.pos.y + spec.dy },
          },
        },
        id
      );
      break;
    }
    case 'smudge': {
      const at = place();
      const inside = { x: Math.floor(at.width / 2), y: Math.floor(at.height / 2) };
      const outside = {
        left: { x: -3, y: inside.y },
        right: { x: at.width + 3, y: inside.y },
        top: { x: inside.x, y: -3 },
        bottom: { x: inside.x, y: at.height + 3 },
      }[spec.side];
      ok = await tool(
        hook,
        {
          ...defaultSettings.smudge,
          toolName: 'smudge',
          algorithm: 2,
          size: 3,
          hardness: 100,
          strength: 90,
          fingerPainting: false,
          sampleAllLayers: false,
          clipToDocument: true,
          layerBounds: { ...at },
          documentBounds: { ...store().documentFrame! },
          points: [inside, outside],
        },
        id
      );
      break;
    }
    case 'crop': {
      const at = store().documentFrame!;
      const rect = { x1: at.x + spec.inset, y1: at.y, x2: at.x + at.width, y2: at.y + at.height };
      await run(() => {
        ok = hook.result.current.layers.applyDocumentCrop(rect, spec.angle);
      });
      break;
    }
    case 'deleteCropped': {
      const at = store().documentFrame!;
      const rect = {
        x1: at.x + spec.inset,
        y1: at.y + spec.inset,
        x2: at.x + at.width - spec.inset,
        y2: at.y + at.height - spec.inset,
      };
      await run(() => {
        ok = hook.result.current.layers.applyDocumentCrop(rect, 0, { deleteCropped: true });
      });
      break;
    }
    case 'imageSize':
      await run(() => {
        ok = hook.result.current.layers.applyImageSize({ width: spec.w, height: spec.h }, 'nearest') === null;
      });
      break;
    case 'newDraw':
      await run(() =>
        hook.result.current.layers.createLayerFromTool({
          args: { toolName: 'draw' } as never,
          pos: { x: spec.x, y: spec.y, width: spec.w, height: spec.h },
        })
      );
      break;
    case 'newBlank':
      await run(() =>
        hook.result.current.layers.createBlankLayer({
          color: 'white',
          opacity: 1,
          pos: { x: spec.x, y: spec.y, width: spec.w, height: spec.h },
        })
      );
      break;
    case 'newImage': {
      const pixels = new Uint8ClampedArray(spec.w * spec.h * 4);
      for (let i = 0; i < spec.w * spec.h; i++) pixels.set([200 - (i % 50), 60, 70, 255], i * 4);
      const bitmap = { width: spec.w, height: spec.h, pixels, close() {} };
      await run(async () => {
        ok =
          (await hook.result.current.layers.createLayerFromBitmap({
            bitmap: bitmap as never,
            name: 'Image',
            pos: { x: spec.x, y: spec.y, width: spec.w, height: spec.h },
          })) !== false;
      });
      break;
    }
    case 'remove':
      if (Object.keys(store().layers).length < 2) return false;
      await run(() => hook.result.current.layers.removeLayer(id));
      break;
  }
  // An edit after an undo replaces the entries that were undone, so the length can stay the same: look at what ends the list.
  const { history, historyIndex } = store();
  return (
    ok && (history.at(-1)!.id !== before.last || history.length !== before.length || historyIndex !== before.index)
  );
}

export const undo = (hook: Hook) => run(() => hook.result.current.history.undo());
export const redo = (hook: Hook) => run(() => hook.result.current.history.redo());
export const jump = (hook: Hook, index: number) =>
  run(() => {
    const current = hook.result.current.store;
    return hook.result.current.history.resetHistoryTo({
      historyId: current.history[index]!.id,
      documentId: current.documentId,
      documentRevision: current.documentRevision,
    });
  });
export const toggle = (hook: Hook, historyId: string) =>
  run(() => hook.result.current.history.toggleDisabled(historyId));

// ---------------------------------------------------------------------------------------------- what a session shows

type RasterSnap = { w: number; h: number; bytes: Uint8ClampedArray } | null;
const rasterSnap = (raster: unknown): RasterSnap =>
  raster
    ? {
        w: (raster as { width: number }).width,
        h: (raster as { height: number }).height,
        bytes: bytesOf(raster).slice(),
      }
    : null;

/** The source pixel under the centre of destination pixel `at`, when `from` pixels are drawn over `to`. */
const stretchedIndex = (at: number, from: number, to: number) => Math.floor(((at + 0.5) * from) / to);

/** The raster drawn at `w` x `h`, each pixel taken from the one under its centre. */
function stretched(raster: NonNullable<RasterSnap>, w: number, h: number): Uint8ClampedArray {
  if (raster.w === w && raster.h === h) return raster.bytes;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const from = (stretchedIndex(y, raster.h, h) * raster.w + stretchedIndex(x, raster.w, w)) * 4;
      out.set(raster.bytes.subarray(from, from + 4), (y * w + x) * 4);
    }
  return out;
}

/**
 * Two rasters of one layer are the same when they show the same pixels at the larger of their sizes: a layer resized
 * without an edit may hold its old raster, which is drawn stretched, or a copy already stretched to its place.
 */
function rasterDifference(name: string, got: RasterSnap, want: RasterSnap): string | null {
  if (!got || !want)
    return got === want
      ? null
      : `${name}: got ${got ? `${got.w}x${got.h}` : 'none'} want ${want ? `${want.w}x${want.h}` : 'none'}`;
  const w = Math.max(got.w, want.w);
  const h = Math.max(got.h, want.h);
  const a = stretched(got, w, h);
  const b = stretched(want, w, h);
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i])
      return `${name}: got ${got.w}x${got.h} want ${want.w}x${want.h}, first differing pixel ${Math.floor(i / 4)} of ${w}x${h}`;
  return null;
}

type Box = { x: number; y: number; width: number; height: number };
const plainBox = ({ x, y, width, height }: Box): Box => ({ x, y, width, height });
const sameBox = (a: Box, b: Box) => JSON.stringify(plainBox(a)) === JSON.stringify(plainBox(b));
/** A cache with bounds of its own is a picture of pixels and operations, not the pixels: only then do the bounds count. */
const hasOwnBounds = (layer: Layer) => !!layer.presentationBounds && !sameBox(layer.presentationBounds, layer.pos);

function layerSnap(layer: Layer) {
  const own = hasOwnBounds(layer);
  return {
    pos: plainBox(layer.pos),
    operations: layer.operations.map(({ id: _id, ...rest }) => (void _id, rest)),
    bitmap: rasterSnap(layer.bitmap),
    shown: own ? null : rasterSnap(layer.tmpCanvas ?? layer.bitmap),
    visible: layer.visible,
  };
}

export function docSnap(hook: Hook) {
  const store = hook.result.current.store;
  return {
    layers: Object.fromEntries(
      Object.entries(store.layers).map(([id, layer]) => [labelOf(store.layers, id), layerSnap(layer)])
    ),
    frame: store.documentFrame ? { ...store.documentFrame } : null,
    total: { ...store.totalSize },
    selections: store.selections.map(({ id }) => id),
  };
}
export type DocSnap = ReturnType<typeof docSnap>;

/** What differs between two sessions, one line per field, or null. */
export function sameDoc(got: DocSnap, want: DocSnap): string | null {
  const lines: string[] = [];
  const field = (name: string, x: unknown, y: unknown) => {
    if (JSON.stringify(x) !== JSON.stringify(y))
      lines.push(`${name}: got ${JSON.stringify(x)} want ${JSON.stringify(y)}`);
  };
  for (const id of new Set([...Object.keys(got.layers), ...Object.keys(want.layers)])) {
    const a = got.layers[id];
    const b = want.layers[id];
    if (!a || !b) {
      lines.push(`layer ${id} ${a ? 'only in got' : 'only in want'}`);
      continue;
    }
    field(`${id}.pos`, a.pos, b.pos);
    field(`${id}.operations`, a.operations, b.operations);
    for (const [name, x, y] of [
      ['bitmap', a.bitmap, b.bitmap],
      ['shown', a.shown, b.shown],
    ] as const) {
      if (name === 'shown' && (!x || !y)) continue;
      const why = rasterDifference(`${id}.${name}`, x, y);
      if (why) lines.push(why);
    }
    field(`${id}.visible`, a.visible, b.visible);
  }
  field('frame', got.frame, want.frame);
  field('total', got.total, want.total);
  field('selections', got.selections, want.selections);
  return lines.length ? lines.join('\n') : null;
}

// ---------------------------------------------------------------------------------------------- durable replay

type DurableLayer = { x: number; y: number; width: number; height: number; w: number; h: number; pixels: number[] };

/** The layers of the durable replay of the whole history `hook` holds, by label. */
async function durableLayers(hook: Hook, documentId: string): Promise<Record<string, DurableLayer>> {
  const store = hook.result.current.store;
  const registry = new AssetRegistry();
  try {
    const converted = legacyHistoryToDurable(store.history.slice(0, store.historyIndex + 1), { registry, documentId });
    const replay = replayDurableDocument(converted.document);
    const layers: Record<string, DurableLayer> = {};
    for (const [id, layer] of Object.entries(replay.layers)) {
      const materialized = await materializeLayer(layer, {
        documentId,
        baselineAssetGeneration: registry.getDocumentGeneration(documentId),
        operationSetRevision: 0,
        assetRegistry: registry,
      });
      layers[labelOf(store.layers, id)] = {
        x: materialized.bounds.x,
        y: materialized.bounds.y,
        width: materialized.bounds.width,
        height: materialized.bounds.height,
        w: materialized.bitmap.width,
        h: materialized.bitmap.height,
        pixels: Array.from(bytesOf(materialized.bitmap)),
      };
      materialized.lease.release();
    }
    return layers;
  } finally {
    registry.shutdown();
  }
}

/** The pixels a raster shows over its layer's logical size (a resized layer is stretched when drawn). */
const shownPixels = ({
  pixels,
  w,
  h,
  width,
  height,
}: {
  pixels: number[];
  w: number;
  h: number;
  width: number;
  height: number;
}) => {
  const cw = Math.ceil(width);
  const ch = Math.ceil(height);
  return Array.from({ length: Math.max(0, cw * ch) }, (_, i) => {
    const from = (stretchedIndex(Math.floor(i / cw), h, ch) * w + stretchedIndex(i % cw, w, cw)) * 4;
    return pixels.slice(from, from + 4).join();
  }).join('|');
};

/**
 * What differs between the layers of `liveHook` and the durable replay of the history `historyHook` holds (the same
 * session unless given): place, size and, for a layer carrying no operation, the pixels shown.
 */
export async function durableDifference(
  historyHook: Hook,
  documentId: string,
  liveHook: Hook = historyHook
): Promise<string[]> {
  const durable = await durableLayers(historyHook, documentId);
  const lines: string[] = [];
  const live = liveHook.result.current.store.layers;
  for (const [id, layer] of Object.entries(live)) {
    const label = labelOf(live, id);
    const d = durable[label];
    if (!d) {
      lines.push(`${label}: no durable layer`);
      continue;
    }
    const at = processorPresentationBounds(layer);
    const raster = shownRaster(layer);
    const mine = {
      pixels: Array.from(bytesOf(raster)),
      w: raster.width,
      h: raster.height,
      width: at.width,
      height: at.height,
    };
    const bad: string[] = [];
    for (const [name, a, b] of [
      ['x', at.x, d.x],
      ['y', at.y, d.y],
      ['width', at.width, d.width],
      ['height', at.height, d.height],
    ] as const)
      if (Math.abs(a - b) > 1e-6) bad.push(`${name} ${a} but durable ${b}`);
    if (
      bad.length === 0 &&
      !layer.operations.some(({ enabled }) => enabled) &&
      shownPixels(mine) !== shownPixels({ ...d, width: d.width, height: d.height })
    )
      bad.push('pixels');
    if (bad.length) lines.push(`${label}: ${bad.join(', ')}`);
  }
  for (const label of Object.keys(durable))
    if (!Object.keys(live).some((id) => labelOf(live, id) === label)) lines.push(`${label}: durable only`);
  return lines;
}

/**
 * The box the durable composite paints, against the box of the live layers it should paint, both relative to the document
 * frame (the live box clipped to the frame). A layer with only affine operations is drawn by the compositor straight from
 * its source, at the place and with the transforms its history gives; this is where those are read from.
 */
export async function compositeBoxes(hook: Hook, documentId: string) {
  const store = hook.result.current.store;
  const registry = new AssetRegistry();
  try {
    const converted = legacyHistoryToDurable(store.history.slice(0, store.historyIndex + 1), { registry, documentId });
    const replay = replayDurableDocument(converted.document);
    const composite = await composeDurableDocument(replay, {
      documentId,
      baselineAssetGeneration: registry.getDocumentGeneration(documentId),
      operationSetRevision: 0,
      assetRegistry: registry,
    });
    try {
      const { frame } = composite;
      const bytes = bytesOf(composite.bitmap);
      const width = (composite.bitmap as { width: number }).width;
      let box: Box | null = null;
      for (let i = 3; i < bytes.length; i += 4) {
        if (!bytes[i]) continue;
        const x = ((i - 3) / 4) % width;
        const y = Math.floor((i - 3) / 4 / width);
        box = box
          ? {
              x: Math.min(box.x, x),
              y: Math.min(box.y, y),
              width: Math.max(box.x + box.width, x + 1) - Math.min(box.x, x),
              height: Math.max(box.y + box.height, y + 1) - Math.min(box.y, y),
            }
          : { x, y, width: 1, height: 1 };
      }
      const live = Object.values(store.layers).map((layer) => {
        const at = processorPresentationBounds(layer);
        const x1 = Math.max(at.x, frame.x);
        const y1 = Math.max(at.y, frame.y);
        const x2 = Math.min(at.x + at.width, frame.x + frame.width);
        const y2 = Math.min(at.y + at.height, frame.y + frame.height);
        return { x: x1 - frame.x, y: y1 - frame.y, width: x2 - x1, height: y2 - y1 };
      });
      return { painted: box, live };
    } finally {
      composite.release();
    }
  } finally {
    registry.shutdown();
  }
}

// ---------------------------------------------------------------------------------------------- history model

export type Action =
  { a: 'do'; spec: Spec } | { a: 'undo' } | { a: 'redo' } | { a: 'jump'; n: number } | { a: 'toggle'; n: number };

/** The history as a plain list and a cursor: what a user who did these things should see, without any replay. */
export class HistoryModel {
  entries: { id: string; spec: Spec; disabled: boolean }[] = [];
  cursor = 0;
  perform(id: string, spec: Spec) {
    this.entries.length = this.cursor;
    this.entries.push({ id, spec, disabled: false });
    this.cursor++;
  }
  /** Entries whose switching off cannot change where an edit that follows is recorded. */
  toggleable() {
    return this.entries.flatMap((e, i) => (['paint', 'flip', 'filter'].includes(e.spec.k) ? [i] : []));
  }
  /** What the user would have done to the document with no undo, no jump and nothing switched off. */
  active(): Spec[] {
    return this.entries
      .slice(0, this.cursor)
      .filter((e) => !e.disabled)
      .map((e) => e.spec);
  }
  /** How the store's history differs from the model's, or null. */
  disagreement(hook: Hook): string | null {
    const store = hook.result.current.store;
    const ids = store.history.map(({ id }) => id).join();
    const want = ['baseline', ...this.entries.map(({ id }) => id)].join();
    if (ids !== want) return `entries ${ids} but the model has ${want}`;
    if (store.historyIndex !== this.cursor) return `index ${store.historyIndex} but the model has ${this.cursor}`;
    const flags = store.history
      .slice(1)
      .map(({ disabled }) => !!disabled)
      .join();
    const wantFlags = this.entries.map(({ disabled }) => disabled).join();
    return flags === wantFlags ? null : `switched off ${flags} but the model has ${wantFlags}`;
  }
}

export type Params = { density: number; base: Base };
export type Session = { hook: Hook; model: HistoryModel };

export function open(documentId: string, params: Params): Session {
  setDensity(params.density);
  return { hook: mount(documentId, params.base), model: new HistoryModel() };
}

/** One action, with the model kept in step; false when it did nothing. */
export async function exec(session: Session, action: Action): Promise<boolean> {
  const { hook, model } = session;
  switch (action.a) {
    case 'do': {
      if (!(await perform(hook, action.spec))) return false;
      model.perform(hook.result.current.store.history.at(-1)!.id, action.spec);
      return true;
    }
    case 'undo':
      await undo(hook);
      model.cursor = Math.max(0, model.cursor - 1);
      return true;
    case 'redo':
      await redo(hook);
      model.cursor = Math.min(model.entries.length, model.cursor + 1);
      return true;
    case 'jump': {
      const to = action.n % (model.entries.length + 1);
      if (to === model.cursor) return false;
      await jump(hook, to);
      model.cursor = to;
      return true;
    }
    case 'toggle': {
      const choices = model.toggleable();
      if (choices.length === 0) return false;
      const entry = model.entries[choices[action.n % choices.length]!]!;
      await toggle(hook, entry.id);
      entry.disabled = !entry.disabled;
      return true;
    }
  }
}

/** Edits made to both sessions after the comparison: a difference the first look missed shows up in them. */
const FOLLOW_UPS: Spec[][] = [
  [{ k: 'move', x: 3, y: 5 }],
  [{ k: 'flip' }],
  [{ k: 'resize', x: 6, y: 7, w: 9, h: 8 }],
  [
    { k: 'paint', tool: 'brush', value: 222, index: 5 },
    { k: 'move', x: 20, y: 20 },
  ],
];

let sessions = 0;

/**
 * Runs the actions on a session, then on a fresh one that does only what is still in force; null when the two show the
 * same document, also after each of the follow-up edits, else what differs.
 */
export async function disagreement(params: Params, actions: Action[], durable = false): Promise<string | null> {
  const main = open(`pixel-history-${++sessions}`, params);
  try {
    for (const [i, action] of actions.entries()) {
      await exec(main, action);
      const bad = main.model.disagreement(main.hook);
      if (bad) return `the history model disagrees after action ${i} ${JSON.stringify(action)}: ${bad}`;
    }
    const oracle = open(`pixel-history-${++sessions}`, params);
    try {
      for (const spec of main.model.active()) if (!(await exec(oracle, { a: 'do', spec }))) return null;
      const first = sameDoc(docSnap(main.hook), docSnap(oracle.hook));
      if (first) return first;
      if (durable) {
        const diff = await durableDifference(main.hook, `pixel-history-durable-${++sessions}`, oracle.hook);
        if (diff.length) return `durable replay: ${diff.join('; ')}`;
      }
      for (const [i, specs] of FOLLOW_UPS.entries()) {
        for (const spec of specs) {
          await exec(main, { a: 'do', spec });
          await exec(oracle, { a: 'do', spec });
        }
        const why = sameDoc(docSnap(main.hook), docSnap(oracle.hook));
        if (why) return `after follow-up ${i}\n${why}`;
      }
      return null;
    } finally {
      release(oracle.hook);
    }
  } finally {
    release(main.hook);
  }
}

/** Removes actions while the sequence still disagrees, so a failure reads as the few actions that matter. */
export async function shrink(params: Params, actions: Action[], durable = false): Promise<Action[]> {
  let current = [...actions];
  for (let i = 0; i < current.length; i++) {
    const trial = current.filter((_, j) => j !== i);
    if (trial.length && (await disagreement(params, trial, durable))) {
      current = trial;
      i--;
    }
  }
  return current;
}

// ---------------------------------------------------------------------------------------------- generation

/**
 * `layers`: tool-made and image layers, removal, growth, moves, selections and smudges. `frame`: document crops (also
 * rotated and deleting the cropped pixels), Image Size, moves and smudges. Entries that change where a later edit is
 * recorded (a move, a growth) are never switched off, and the two modes are kept apart so that the cases a card names as
 * its own (the raster a resized layer keeps under a later edit, and Image Size or Delete Cropped over a resized layer)
 * do not hide a disagreement of another kind.
 */
export type Mode = 'layers' | 'frame';

export function generate(seed: number, mode: Mode): { params: Params; actions: Action[] } {
  const r = rng(seed * 7919 + 13);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const frac = () => pick([0, 0, 0, 0.25, 0.5]);
  const density = pick([1, 1, 1.25, 1.5, 2, 3]);
  const params: Params = {
    density,
    base: { x: int(4, 24) + frac(), y: int(4, 24) + frac(), w: int(3, 9), h: int(3, 9) },
  };
  const kinds: Spec['k'][] =
    mode === 'layers'
      ? [
          'paint',
          'paint',
          'move',
          'grow',
          'grow',
          'newDraw',
          'newBlank',
          'newImage',
          'remove',
          'flip',
          'select',
          'smudge',
        ]
      : [
          'paint',
          'paint',
          'move',
          'move',
          'flip',
          'filter',
          'select',
          'smudge',
          'crop',
          'crop',
          'imageSize',
          'deleteCropped',
        ];
  const actions: Action[] = [];
  let selections = 0;
  const count = int(3, 15);
  for (let i = 0; i < count; i++) {
    if (r() >= 0.62) {
      const nav = pick(['undo', 'undo', 'redo', 'jump', 'toggle', 'toggle'] as const);
      actions.push(
        nav === 'jump' ? { a: 'jump', n: int(0, 40) } : nav === 'toggle' ? { a: 'toggle', n: int(0, 40) } : { a: nav }
      );
      continue;
    }
    const k = pick(kinds);
    let spec: Spec;
    switch (k) {
      case 'paint':
        spec = {
          k,
          tool: pick(['brush', 'brush', 'eraser', 'paint-bucket'] as const),
          value: int(100, 250),
          index: int(0, 400),
        };
        break;
      case 'move':
        spec = { k, x: int(0, 36) + frac(), y: int(0, 36) + frac() };
        break;
      case 'grow':
        spec = { k, left: int(0, 5), top: int(0, 5), right: int(0, 8), bottom: int(0, 8) };
        break;
      case 'select': {
        const [a, b, c, d] = [r(), r(), r(), r()];
        spec = {
          k,
          id: `selection-${++selections}`,
          fx1: Math.min(a, c),
          fx2: Math.max(a, c) + 0.2,
          fy1: Math.min(b, d),
          fy2: Math.max(b, d) + 0.2,
          feather: pick([0, 0, 0, 2]),
        };
        break;
      }
      case 'smudge':
        spec = { k, side: pick(['left', 'right', 'top', 'bottom'] as const) };
        break;
      case 'newDraw':
      case 'newBlank':
      case 'newImage':
        spec = { k, x: int(2, 30) + frac(), y: int(2, 30) + frac(), w: int(3, 12), h: int(3, 12) };
        break;
      case 'crop':
        spec = { k, angle: pick([0, 0, 90, 180, 17]), inset: int(0, 6) };
        break;
      case 'imageSize':
        spec = { k, w: int(30, 90), h: int(30, 90) };
        break;
      case 'deleteCropped':
        spec = { k, inset: int(0, 6) };
        break;
      default:
        spec = { k } as Spec;
    }
    actions.push({ a: 'do', spec });
    // A selection is usually followed by moving its pixels.
    if (spec.k === 'select' && r() < 0.8)
      actions.push({ a: 'do', spec: { k: 'selmove', dx: pick([-4, -3, -2, 2, 3, 4]), dy: pick([-3, 0, 0, 2, 3]) } });
  }
  return { params, actions };
}
