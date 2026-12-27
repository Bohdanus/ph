import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';

import { FillToolArea } from '../FillToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import { composeDurableDocument } from '../../../contexts/durable-compositor.ts';
import { composeDocumentSample } from '../../../contexts/layer-renderer.ts';
import { getSortedLayersArray } from '../../../contexts/layer-utils.ts';
import { stageProcessorInput } from '../../../contexts/presentation-evaluator.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { blendPixel } from '../../../util/pixels.ts';
import { SET_LAYER_BLEND_MODE_ACTION, SET_LAYER_OPACITY_ACTION } from '../../../util/constants.ts';
import type { FillToolArgs } from '../../../tools/fill.ts';
import type { Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * The Paint Bucket's All Layers over the real store, reducer, layer hooks, processors and durable compositor, against a
 * model written from the stated definitions: the region is found on the composite of the visible layers in document
 * coordinates, the paint lands on the active layer only, matched area outside its raster is dropped, no other layer
 * changes, and nothing is recorded when the region does not reach the raster. Documents, layers, visibility, positions,
 * document frames (a crop that reaches past the edges) and retained transforms on the active layer are drawn from seeded
 * generators. The pointer mapping and the toolbar arguments are the only doubles.
 *
 * The independent compositor here knows opaque and clear pixels, so the composite it predicts is exact; layer opacity
 * and blend mode are pinned by their own cases below. By default a few dozen seeds run per case; set
 * `AJ_TOOL_SEEDS=2000` to sweep further.
 */

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) };
});
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const SEEDS = Number(process.env.AJ_TOOL_SEEDS ?? 25);

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Img = { w: number; h: number; d: Uint8ClampedArray };
const OPAQUE = [
  [255, 255, 255, 255],
  [0, 0, 0, 255],
  [0, 255, 0, 255],
  [0, 0, 255, 255],
  [100, 100, 100, 255],
  [136, 100, 100, 255],
  [200, 30, 30, 255],
];
const CLEAR = [0, 0, 0, 0];
const FILL_COLOUR: [number, number, number] = [10, 200, 250];
const TOLERANCES = [0, 0, 1, 32, 64, 128, 255];

const toBitmap = (img: Img) =>
  bitmapFrom({ data: img.d, width: img.w, height: img.h, colorSpace: 'srgb' } as unknown as ImageData);

const cellImage = (rand: () => number, w: number, h: number, withClear: boolean): Img => {
  const cols = Math.ceil(w / 2);
  const rows = Math.ceil(h / 2);
  const cells = Array.from({ length: cols * rows }, () =>
    withClear && rand() < 0.4 ? CLEAR : OPAQUE[Math.floor(rand() * OPAQUE.length)]
  );
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) d.set(cells[Math.floor(y / 2) * cols + Math.floor(x / 2)], (y * w + x) * 4);
  return { w, h, d };
};

const imageOf = (source: unknown): Img => {
  const px = readPixelSource(source)!;
  return { w: px.width, h: px.height, d: new Uint8ClampedArray(px.data) };
};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers, history };
  });
  return null;
};
const now = () => probeRef.current!;
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const pixelsOf = (id: string) => {
  const layer = now().store.layers[id]!;
  return new Uint8ClampedArray(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data);
};

const durablePixels = async (id: string) => {
  const { durableDocument, documentId } = now().store;
  const composite = await composeDurableDocument(replayDurableDocument(durableDocument!), {
    documentId,
    baselineAssetGeneration: getAssetRegistry().getDocumentGeneration(documentId),
    operationSetRevision: durableDocument!.durableRevision,
    assetRegistry: getAssetRegistry(),
  });
  const pixels = new Uint8ClampedArray(readPixelSource(composite.layers[id]!.bitmap)!.data);
  composite.release();
  return pixels;
};

const same = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  a.length === b.length && Array.from(a).every((v, i) => v === b[i]);

// ---- the model -------------------------------------------------------------------------------------------------------
const matchModel = (comp: Img, seed: { x: number; y: number }, tolerance: number, contiguous: boolean) => {
  if (!(seed.x >= 0 && seed.y >= 0 && seed.x < comp.w && seed.y < comp.h)) return null;
  const limit = 4 * Math.max(0, Math.min(255, tolerance)) ** 2;
  const at = (x: number, y: number) => (y * comp.w + x) * 4;
  const from = at(seed.x, seed.y);
  const near = (x: number, y: number) => {
    let sum = 0;
    for (let c = 0; c < 4; c++) sum += (comp.d[at(x, y) + c] - comp.d[from + c]) ** 2;
    return sum <= limit;
  };
  const mask = new Uint8Array(comp.w * comp.h);
  if (!contiguous) {
    for (let y = 0; y < comp.h; y++) for (let x = 0; x < comp.w; x++) if (near(x, y)) mask[y * comp.w + x] = 1;
    return mask;
  }
  const seen = new Uint8Array(comp.w * comp.h);
  const stack: Array<[number, number]> = [[seed.x, seed.y]];
  seen[seed.y * comp.w + seed.x] = 1;
  while (stack.length) {
    const [x, y] = stack.pop()!;
    if (!near(x, y)) continue;
    mask[y * comp.w + x] = 1;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= comp.w || ny >= comp.h || seen[ny * comp.w + nx]) continue;
      seen[ny * comp.w + nx] = 1;
      stack.push([nx, ny]);
    }
  }
  return mask;
};

/** The raster after the click: every raster pixel whose centre is on a matched composite pixel takes the colour. */
const fillModel = (p: {
  comp: Img;
  origin: { x: number; y: number };
  raster: Img;
  bounds: Pos;
  click: { x: number; y: number };
  tolerance: number;
  contiguous: boolean;
  alpha: number;
}) => {
  const out = new Uint8ClampedArray(p.raster.d);
  const mask = matchModel(
    p.comp,
    { x: Math.floor(p.click.x) - p.origin.x, y: Math.floor(p.click.y) - p.origin.y },
    p.tolerance,
    p.contiguous
  );
  let reached = false;
  if (mask) {
    for (let j = 0; j < p.raster.h; j++) {
      for (let i = 0; i < p.raster.w; i++) {
        const cx = Math.floor(p.bounds.x + ((i + 0.5) * p.bounds.width) / p.raster.w) - p.origin.x;
        const cy = Math.floor(p.bounds.y + ((j + 0.5) * p.bounds.height) / p.raster.h) - p.origin.y;
        if (cx < 0 || cy < 0 || cx >= p.comp.w || cy >= p.comp.h || !mask[cy * p.comp.w + cx]) continue;
        reached = true;
        blendPixel(
          out,
          (j * p.raster.w + i) * 4,
          { r: FILL_COLOUR[0], g: FILL_COLOUR[1], b: FILL_COLOUR[2], a: 255 },
          p.alpha
        );
      }
    }
  }
  return { out, reached };
};

/** An independent compositor for opaque and clear pixels: a later layer overwrites where it is opaque. */
const compositeOpaque = (frame: Pos, stack: Array<{ pos: Pos; img: Img; visible: boolean }>): Img => {
  const w = Math.max(1, Math.ceil(frame.width));
  const h = Math.max(1, Math.ceil(frame.height));
  const d = new Uint8ClampedArray(w * h * 4);
  for (const layer of stack) {
    if (!layer.visible) continue;
    for (let j = 0; j < layer.img.h; j++) {
      for (let i = 0; i < layer.img.w; i++) {
        const o = (j * layer.img.w + i) * 4;
        if (layer.img.d[o + 3] === 0) continue;
        const x = layer.pos.x + i - frame.x;
        const y = layer.pos.y + j - frame.y;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        d.set(layer.img.d.subarray(o, o + 4), (y * w + x) * 4);
      }
    }
  }
  return { w, h, d };
};

const centreOnPixelEdge = (bounds: Pos, raster: Img) => {
  const near = (value: number) => Math.abs(value - Math.round(value)) < 1e-9;
  for (let i = 0; i < raster.w; i++) if (near(bounds.x + ((i + 0.5) * bounds.width) / raster.w)) return true;
  for (let j = 0; j < raster.h; j++) if (near(bounds.y + ((j + 0.5) * bounds.height) / raster.h)) return true;
  return false;
};

const hexOf = (c: number[]) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

type Built = {
  active: string;
  stack: Array<{ id: string; pos: Pos; img: Img; visible: boolean }>;
  size: { width: number; height: number };
  click: (x: number, y: number) => Promise<void>;
  arm: (args: FillToolArgs) => void;
  unmount: () => void;
};

const build = async (rand: () => number): Promise<Built> => {
  const size = { width: 2 + Math.floor(rand() * 8), height: 2 + Math.floor(rand() * 6) };
  const tree = () => (
    <StoreProvider>
      <ProbeHost />
      <FillToolArea className="fill-area" />
    </StoreProvider>
  );
  const view = render(tree());
  act(() => {
    now().store.canvasRef.current = document.createElement('canvas');
    now().store.toolOverlayRef.current = document.createElement('canvas');
    now().store.previewLayers.current = {};
  });
  const stack: Built['stack'] = [];
  const add = async (name: string, pos: Pos, img: Img, isBedrock = false) => {
    await run(() =>
      now().layers.createLayerFromBitmap(
        { bitmap: toBitmap(img), name, pos, isBedrock, ...(isBedrock ? { size } : {}) } as never,
        isBedrock
      )
    );
    stack.push({ id: now().store.activeLayerId!, pos, img, visible: true });
  };
  await add('Background', { x: 0, y: 0, ...size }, cellImage(rand, size.width, size.height, false), true);
  const extra = 1 + Math.floor(rand() * 3);
  for (let n = 0; n < extra; n++) {
    const width = 1 + Math.floor(rand() * (size.width + 1));
    const height = 1 + Math.floor(rand() * (size.height + 1));
    const pos = {
      x: Math.floor(rand() * (size.width + 2)) - 1,
      y: Math.floor(rand() * (size.height + 2)) - 1,
      width,
      height,
    };
    await add(`layer ${n}`, pos, cellImage(rand, width, height, true));
  }
  for (const layer of stack.slice(1)) {
    if (rand() < 0.25) {
      await run(() => now().layers.toggleVisibility(layer.id));
      layer.visible = false;
    }
  }
  const candidates = stack.slice(1);
  const active = candidates[Math.floor(rand() * candidates.length)];
  await run(() => now().layers.setActiveLayer(active.id));
  await run(() => now().dispatch({ type: 'SET_COLOR', payload: hexOf(FILL_COLOUR) }));
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  return {
    active: active.id,
    stack,
    size,
    click: (x, y) => run(() => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y })),
    arm: (args) => {
      toolState.toolArgs = args;
      view.rerender(tree());
    },
    unmount: () => view.unmount(),
  };
};

const bucket = (tolerance: number, contiguous: boolean, alpha = 1): FillToolArgs => ({
  toolName: 'paint-bucket',
  tolerance,
  contiguous,
  alpha,
  color: '#000000',
  pos: { x: 0, y: 0 },
  sampleAllLayers: true,
});

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Paint Bucket All Layers against an independent model', () => {
  it(`layers, visibility and positions: the pixels, the history, the other layers, undo, redo and the durable replay (${SEEDS} seeds)`, async () => {
    const bad: string[] = [];
    let changed = 0;
    let nothing = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed * 7919);
      const env = await build(rand);
      const active = env.stack.find((l) => l.id === env.active)!;
      const tolerance = TOLERANCES[Math.floor(rand() * TOLERANCES.length)];
      const contiguous = rand() < 0.6;
      const alpha = [1, 1, 0.5][Math.floor(rand() * 3)];
      const onRaster = rand() < 0.6;
      const click = onRaster
        ? {
            x: Math.min(
              env.size.width - 0.25,
              Math.max(0, active.pos.x + Math.floor(rand() * active.pos.width * 4) / 4)
            ),
            y: Math.min(
              env.size.height - 0.25,
              Math.max(0, active.pos.y + Math.floor(rand() * active.pos.height * 4) / 4)
            ),
          }
        : { x: Math.floor(rand() * env.size.width * 4) / 4, y: Math.floor(rand() * env.size.height * 4) / 4 };
      const { out, reached } = fillModel({
        comp: compositeOpaque({ x: 0, y: 0, ...env.size }, env.stack),
        origin: { x: 0, y: 0 },
        raster: active.img,
        bounds: active.pos,
        click,
        tolerance,
        contiguous,
        alpha,
      });
      const others = env.stack.filter((l) => l.id !== env.active).map((l) => [l.id, pixelsOf(l.id)] as const);
      const before = pixelsOf(env.active);
      const entries = now().store.history.length;
      env.arm(bucket(tolerance, contiguous, alpha));

      await env.click(click.x, click.y);

      const tag = `seed ${seed} tolerance ${tolerance} contiguous ${contiguous} alpha ${alpha} click ${click.x},${click.y} active ${JSON.stringify(active.pos)}`;
      const grew = now().store.history.length - entries;
      if (grew !== (reached ? 1 : 0))
        bad.push(`${tag}: history grew by ${grew}, the model reaches the raster: ${reached}`);
      if (!same(pixelsOf(env.active), out)) bad.push(`${tag}: pixels differ from the model`);
      for (const [id, px] of others) if (!same(pixelsOf(id), px)) bad.push(`${tag}: layer ${id} was touched`);
      if (!reached) {
        nothing++;
        env.unmount();
        continue;
      }
      changed++;
      // A hidden layer is not materialised by the durable compositor, so it has no pixels to read there.
      if (active.visible && !same(await durablePixels(env.active), out)) bad.push(`${tag}: the durable replay differs`);
      await run(() => now().history.undo());
      if (!same(pixelsOf(env.active), before)) bad.push(`${tag}: undo did not restore the layer`);
      await run(() => now().history.redo());
      if (!same(pixelsOf(env.active), out)) bad.push(`${tag}: redo differs`);
      env.unmount();
    }
    expect(bad).toEqual([]);
    // A sweep that never fills, or never refuses, proves half of what it says.
    expect(changed).toBeGreaterThan(SEEDS / 5);
    expect(nothing).toBeGreaterThan(SEEDS / 10);
  }, 120_000);

  it(`a crop that moves and resizes the frame: document coordinates, the composite origin and replay (${SEEDS} seeds)`, async () => {
    const bad: string[] = [];
    let changed = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed * 104729);
      const env = await build(rand);
      const active = env.stack.find((l) => l.id === env.active)!;
      const fx = Math.floor(rand() * 7) - 3;
      const fy = Math.floor(rand() * 7) - 3;
      const width = Math.max(1, env.size.width + Math.floor(rand() * 5) - 2);
      const height = Math.max(1, env.size.height + Math.floor(rand() * 5) - 2);
      const cropped = now().layers.applyDocumentCrop({ x1: fx, y1: fy, x2: fx + width, y2: fy + height }, 0);
      await run(() => undefined);
      if (!cropped) {
        env.unmount();
        continue;
      }
      const frame = now().store.documentFrame!;
      const canvas = {
        x: Math.floor(rand() * now().store.totalSize.width * 4) / 4,
        y: Math.floor(rand() * now().store.totalSize.height * 4) / 4,
      };
      const click = { x: canvas.x + frame.x, y: canvas.y + frame.y };
      const tolerance = TOLERANCES[Math.floor(rand() * TOLERANCES.length)];
      const contiguous = rand() < 0.6;
      const { out, reached } = fillModel({
        comp: compositeOpaque(frame, env.stack),
        origin: { x: frame.x, y: frame.y },
        raster: active.img,
        bounds: active.pos,
        click,
        tolerance,
        contiguous,
        alpha: 1,
      });
      const entries = now().store.history.length;
      env.arm(bucket(tolerance, contiguous));

      await env.click(canvas.x, canvas.y);

      const tag = `seed ${seed} frame ${JSON.stringify(frame)} tolerance ${tolerance} contiguous ${contiguous} canvas click ${canvas.x},${canvas.y} active ${JSON.stringify(active.pos)}`;
      const grew = now().store.history.length - entries;
      if (grew !== (reached ? 1 : 0))
        bad.push(`${tag}: history grew by ${grew}, the model reaches the raster: ${reached}`);
      if (!same(pixelsOf(env.active), out)) bad.push(`${tag}: pixels differ from the model`);
      if (reached) {
        changed++;
        await run(() => now().history.undo());
        await run(() => now().history.redo());
        if (!same(pixelsOf(env.active), out)) bad.push(`${tag}: redo differs`);
      }
      env.unmount();
    }
    expect(bad).toEqual([]);
    expect(changed).toBeGreaterThan(SEEDS / 8);
  }, 120_000);

  it(`a retained transform on the active layer: the fill lands in the staged raster and the layer does not grow (${SEEDS} seeds)`, async () => {
    const bad: string[] = [];
    let changed = 0;
    let fractional = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed * 15485863);
      const env = await build(rand);
      const transform = {
        toolName: 'transform',
        rotate: [0, 0, 90, 45, 30][Math.floor(rand() * 5)],
        mirrorH: rand() < 0.4,
        mirrorV: rand() < 0.3,
        skewX: 0,
        skewY: 0,
        trapezoid: 0,
        resizeX: [100, 50, 200, 150][Math.floor(rand() * 4)],
        resizeY: [100, 50, 200, 150][Math.floor(rand() * 4)],
      };
      const entries = now().store.history.length;
      await run(() => now().layers.updateLayerByTool({ toolArgs: transform as never }));
      if (now().store.history.length !== entries + 1) {
        env.unmount();
        continue;
      }
      const layer = now().store.layers[env.active]!;
      const staged = stageProcessorInput(layer, (layer.tmpCanvas ?? layer.bitmap)!, { maxPixelCount: 16_777_216 });
      const raster = imageOf(staged.bitmap);
      const frame = { x: 0, y: 0, ...env.size };
      const comp = imageOf(composeDocumentSample(getSortedLayersArray(now().store.layers), frame)!.bitmap);
      if (!Number.isInteger(staged.bounds.width) || !Number.isInteger(staged.bounds.height)) fractional++;
      if (centreOnPixelEdge(staged.bounds, raster)) {
        // Rotated bounds are built from sines, so a raster pixel centre can fall exactly on an edge between two document
        // pixels in exact arithmetic. The last bit of the sum decides which, in the model as in the code: not a verdict.
        env.unmount();
        continue;
      }
      // The click is at a pixel centre or a quarter beside it, never on a pixel edge: a click exactly on an integer
      // document coordinate of a layer with fractional bounds is a separate matter, pinned in its own file.
      const click = {
        x: Math.floor(rand() * env.size.width) + [0.25, 0.5, 0.75][Math.floor(rand() * 3)],
        y: Math.floor(rand() * env.size.height) + [0.25, 0.5, 0.75][Math.floor(rand() * 3)],
      };
      const tolerance = TOLERANCES[Math.floor(rand() * TOLERANCES.length)];
      const contiguous = rand() < 0.6;
      const { out, reached } = fillModel({
        comp,
        origin: { x: 0, y: 0 },
        raster,
        bounds: staged.bounds,
        click,
        tolerance,
        contiguous,
        alpha: 1,
      });
      const before = now().store.history.length;
      env.arm(bucket(tolerance, contiguous));

      await env.click(click.x, click.y);

      const tag = `seed ${seed} transform ${JSON.stringify({ r: transform.rotate, mh: transform.mirrorH, mv: transform.mirrorV, sx: transform.resizeX, sy: transform.resizeY })} bounds ${JSON.stringify(staged.bounds)} raster ${raster.w}x${raster.h} click ${click.x},${click.y}`;
      const grew = now().store.history.length - before;
      if (grew !== (reached ? 1 : 0))
        bad.push(`${tag}: history grew by ${grew}, the model reaches the raster: ${reached}`);
      if (reached) {
        changed++;
        const after = now().store.layers[env.active]!;
        const px = imageOf(after.tmpCanvas ?? after.bitmap);
        if (px.w !== raster.w || px.h !== raster.h) bad.push(`${tag}: the layer is now ${px.w}x${px.h}`);
        if (!same(px.d, out)) bad.push(`${tag}: pixels differ from the model`);
        if (JSON.stringify(after.pos) !== JSON.stringify(staged.bounds))
          bad.push(`${tag}: pos is ${JSON.stringify(after.pos)}`);
        // The record carries the bounds the click was made against, so a replay places the raster where it was.
        await run(() => now().history.undo());
        await run(() => now().history.redo());
        if (!same(pixelsOf(env.active), out)) bad.push(`${tag}: redo differs`);
        if (now().store.layers[env.active]!.visible && !same(await durablePixels(env.active), out))
          bad.push(`${tag}: the durable replay differs`);
      }
      env.unmount();
    }
    expect(bad).toEqual([]);
    expect(changed).toBeGreaterThan(SEEDS / 5);
    expect(fractional).toBeGreaterThan(0);
  }, 120_000);
});

describe('what the composite is made of', () => {
  const RED = [255, 0, 0, 255];
  const BLACK = [0, 0, 0, 255];
  const size = { width: 4, height: 1 };
  const full: Pos = { x: 0, y: 0, ...size };

  const open = async (opacity: number, blendMode?: string, paintPos: Pos = full) => {
    const tree = () => (
      <StoreProvider>
        <ProbeHost />
        <FillToolArea className="fill-area" />
      </StoreProvider>
    );
    const view = render(tree());
    act(() => {
      now().store.canvasRef.current = document.createElement('canvas');
      now().store.toolOverlayRef.current = document.createElement('canvas');
      now().store.previewLayers.current = {};
    });
    const bitmapFor = (colour: (x: number) => number[]) => toBitmap(cellImageFrom(size.width, size.height, colour));
    await run(() =>
      now().layers.createLayerFromBitmap(
        { bitmap: bitmapFor(() => RED), name: 'Background', pos: full, isBedrock: true, size } as never,
        true
      )
    );
    await run(() =>
      now().layers.createLayerFromBitmap(
        { bitmap: bitmapFor((x) => (x === 2 ? BLACK : CLEAR)), name: 'ink', pos: full } as never,
        false
      )
    );
    const ink = now().store.activeLayerId!;
    await run(() => now().layers.updateLayer(ink, { opacity }, SET_LAYER_OPACITY_ACTION));
    if (blendMode) await run(() => now().layers.updateLayer(ink, { blendMode } as never, SET_LAYER_BLEND_MODE_ACTION));
    await run(() =>
      now().layers.createLayerFromBitmap(
        {
          bitmap: toBitmap(cellImageFrom(paintPos.width, paintPos.height, () => CLEAR)),
          name: 'paint',
          pos: paintPos,
        } as never,
        false
      )
    );
    const paint = now().store.activeLayerId!;
    await run(() => now().dispatch({ type: 'SET_COLOR', payload: hexOf(FILL_COLOUR) }));
    const area = view.container.querySelector('.fill-area') as HTMLDivElement;
    return {
      paint,
      arm: (args: FillToolArgs) => {
        toolState.toolArgs = args;
        view.rerender(tree());
      },
      click: (x: number, y: number) => run(() => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y })),
      fill: async (tolerance: number) => {
        toolState.toolArgs = bucket(tolerance, true);
        view.rerender(tree());
        await run(() => fireEvent.pointerDown(area, { button: 0, clientX: 0, clientY: 0 }));
        return Array.from(pixelsOf(paint))
          .filter((_, i) => i % 4 === 3)
          .map((a) => (a ? 'F' : '.'))
          .join('');
      },
    };
  };
  const cellImageFrom = (w: number, h: number, colour: (x: number) => number[]): Img => {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(colour(x), (y * w + x) * 4);
    return { w, h, d };
  };

  it('honours layer opacity: a half-opaque black pixel over red is 128 away in one channel, not 255', async () => {
    // Tolerance 64 reaches a colour distance of 128. Only a pixel the composite shows as dark red is inside it.
    const half = await open(0.5);
    expect(await half.fill(64)).toBe('FFFF');
    const solid = await open(1);
    expect(await solid.fill(64)).toBe('FF..');
  });

  it('hands the layer blend mode to the compositor', async () => {
    const modes: string[] = [];
    const draw = PixelContext.prototype.drawImage as (...args: unknown[]) => void;
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(function (this: PixelContext, ...args: unknown[]) {
      modes.push(String((this as unknown as { globalCompositeOperation: string }).globalCompositeOperation));
      draw.apply(this, args);
    } as never);
    const env = await open(1, 'multiply');
    modes.length = 0;
    await env.fill(0);
    expect(modes).toContain('multiply');
  });

  it('leaves the Magic Eraser on its own layer: a click beside it writes nothing, whatever its args carry', async () => {
    // The layer holds columns 1 and 2. The red area under the click, column 0 and 1, reaches it, so a composite
    // question would say yes; the layer's own question says no, because the click is not on the layer.
    const env = await open(1, undefined, { x: 1, y: 0, width: 2, height: 1 });
    const entries = now().store.history.length;
    env.arm({ ...bucket(0, true), toolName: 'magic-eraser' });

    await env.click(0, 0);

    expect(now().store.history).toHaveLength(entries);
  });

  it('records the composite the fill read as the document before the fill, not after it', async () => {
    const env = await open(1);
    env.arm(bucket(0, true));

    await env.click(0, 0);

    const sampled = Object.values(
      replayDurableDocument(now().store.durableDocument!).layers[env.paint]!.documentSamples ?? {}
    );
    expect(sampled).toHaveLength(1);
    expect(sampled[0]!.cursor).toBe(now().store.durableDocument!.cursor - 1);
  });
});
