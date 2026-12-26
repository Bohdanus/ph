/**
 * A Smudge that grew a layer replays where the layer sits in THAT replay (PEWORK-1308), with the real processor.
 * The recorded `layerBounds` are where it sat at the stroke: switching an earlier whole-layer move off used to
 * leave the layer there, or, on a downscaled layer, to refuse with "Invalid raster backing placement".
 *
 * The oracle is a session in which that move was never made. The canvas clip follows the layer too
 * (PEWORK-1478): the last block puts the layer across a document edge before or after the move.
 * Lives under src/, so no meta-test registration is needed.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource, Point, Size } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

class SoftCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    const canvas = { data: this.data, width: this.width, height: this.height };
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      filter: '',
      imageSmoothingEnabled: false,
      drawImage(source: unknown, x: number, y: number, width?: number, height?: number) {
        const from = source as { width: number; height: number };
        const bytes = bytesOf(source);
        const w = width ?? from.width;
        const h = height ?? from.height;
        for (let dy = 0; dy < h; dy++)
          for (let dx = 0; dx < w; dx++) {
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            const at = (Math.floor((dy * from.height) / h) * from.width + Math.floor((dx * from.width) / w)) * 4;
            canvas.data.set(bytes.subarray(at, at + 4), (ty * canvas.width + tx) * 4);
          }
      },
      getImageData(x: number, y: number, width: number, height: number) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * canvas.width + x) * 4;
          data.set(canvas.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          canvas.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
    };
  }
}
function bytesOf(source: unknown): Uint8ClampedArray {
  const carrier = source as { data?: Uint8ClampedArray; pixels?: Uint8ClampedArray };
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return bytes;
}

const DOC: Size = { width: 200, height: 200 };
const frame = documentFrameFromSize(DOC);
const RASTER: Size = { width: 8, height: 6 };

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

let mounted: { unmount: () => void; documentId: string }[] = [];

function mount(documentId: string, origin: Point = { x: 60, y: 50 }) {
  const source = new SoftCanvas(RASTER.width, RASTER.height);
  for (let i = 0; i < RASTER.width * RASTER.height; i++) source.data.set([40 + i * 4, 250 - i * 5, i * 3, 255], i * 4);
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
    pos: { ...origin, ...RASTER },
    presentationBounds: null,
    operations: [],
  };
  const layers = { raster: layer };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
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
  mounted.push({ unmount: hook.unmount, documentId });
  return hook;
}
type Hook = ReturnType<typeof mount>;

const run = async (step: () => unknown) => {
  await act(async () => {
    await step();
  });
};
const tool = (hook: Hook, args: unknown) =>
  run(async () => {
    expect(await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: args as ToolArgs })).toBe(true);
  });
const position = (hook: Hook) => hook.result.current.store.layers.raster!.pos;
const move = (hook: Hook, to: Point) => tool(hook, { toolName: 'reposition', move: to });
/** A resize that keeps the place, so it does not overrule an earlier move. */
const downscale = (hook: Hook) =>
  tool(hook, { toolName: 'reposition', resize: { ...position(hook), width: 4, height: 3 } });

/** A stroke out of the layer across one of its sides, recorded as the Smudge tool records it. */
const SIDES = ['left', 'right', 'top', 'bottom'] as const;
const smudge = async (hook: Hook, side: (typeof SIDES)[number]) => {
  const at = position(hook);
  const inside = { x: Math.floor(at.width / 2), y: Math.floor(at.height / 2) };
  const outside = {
    left: { x: -3, y: inside.y },
    right: { x: at.width + 3, y: inside.y },
    top: { x: inside.x, y: -3 },
    bottom: { x: inside.x, y: at.height + 3 },
  }[side];
  await tool(hook, {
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
    documentBounds: { x: 0, y: 0, ...DOC },
    points: [inside, outside],
  });
};

const state = (hook: Hook) => {
  const layer = hook.result.current.store.layers.raster!;
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  return { pos: layer.pos, size: [raster.width, raster.height], pixels: Array.from(bytesOf(raster)) };
};
const lastId = (hook: Hook) => hook.result.current.store.history.at(-1)!.id;
const toggle = (hook: Hook, id: string) => run(() => hook.result.current.history.toggleDisabled(id));
const undoRedo = async (hook: Hook) => {
  await run(() => hook.result.current.history.undo());
  await run(() => hook.result.current.history.redo());
};

let errors: unknown[][] = [];
beforeEach(() => {
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args));
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas) => ({
    width: source.width,
    height: source.height,
    pixels: source.data.slice(),
    close() {},
  }));
});
afterEach(() => {
  for (const { unmount, documentId } of mounted) {
    unmount();
    getAssetRegistry().disposeDocument(documentId);
  }
  mounted = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('switching off a whole-layer move made before a Smudge that grew the layer', () => {
  it.each([
    ['at its own size', false],
    ['downscaled', true],
  ] as const)('puts a layer %s where it would be without the move', async (_label, scaled) => {
    for (const side of SIDES) {
      const never = mount(`smudge-never-${side}-${scaled}`);
      if (scaled) await downscale(never);
      await smudge(never, side);

      const hook = mount(`smudge-moved-${side}-${scaled}`);
      if (scaled) await downscale(hook);
      await move(hook, { x: 90, y: 80 });
      const moveId = lastId(hook);
      await smudge(hook, side);
      const live = state(hook);
      expect(live.pos.width * live.pos.height).toBeGreaterThan(scaled ? 4 * 3 : 8 * 6);
      await undoRedo(hook);
      expect(state(hook)).toEqual(live);

      await toggle(hook, moveId);
      expect(state(hook)).toEqual(state(never));
      await undoRedo(hook);
      expect(state(hook)).toEqual(state(never));
      await toggle(hook, moveId);
      expect(state(hook)).toEqual(live);
    }
    expect(errors).toEqual([]);
  });
});

describe('switching off a move that carried a layer across the document edge before a Smudge', () => {
  /** Far from every edge, and half off each of them. */
  const AWAY = { x: 90, y: 80 };
  const EDGES = [
    ['left', { x: -4, y: 80 }],
    ['right', { x: DOC.width - 4, y: 80 }],
    ['top', { x: 90, y: -3 }],
    ['bottom', { x: 90, y: DOC.height - 3 }],
  ] as const;

  it.each(EDGES)('clips at the %s edge where the layer sits in that replay', async (side, across) => {
    for (const [label, origin, to] of [
      ['to the edge', AWAY, across],
      ['away from the edge', across, AWAY],
    ] as const) {
      const never = mount(`smudge-edge-never-${side}-${label}`, origin);
      await smudge(never, side);

      const hook = mount(`smudge-edge-moved-${side}-${label}`, origin);
      await move(hook, to);
      const moveId = lastId(hook);
      await smudge(hook, side);
      const live = state(hook);

      await toggle(hook, moveId);
      expect(state(hook), label).toEqual(state(never));
      await undoRedo(hook);
      expect(state(hook), label).toEqual(state(never));
      await toggle(hook, moveId);
      expect(state(hook), label).toEqual(live);
    }
    expect(errors).toEqual([]);
  });
});

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Step = { kind: 'move'; to: Point } | { kind: 'smudge'; side: (typeof SIDES)[number] };

async function timeline(documentId: string, origin: Point, scaled: boolean, steps: readonly Step[]) {
  const hook = mount(documentId, origin);
  if (scaled) await downscale(hook);
  const ids: string[] = [];
  for (const step of steps) {
    if (step.kind === 'move') await move(hook, step.to);
    else await smudge(hook, step.side);
    ids.push(lastId(hook));
  }
  return { hook, ids };
}

describe('random moves and smudges against a session without the switched-off move', () => {
  it('agree for every move, also at positions between pixels', async () => {
    let compared = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const next = rng(seed);
      // Every other seed places the layer between pixels, on a binary fraction.
      const part = () => (seed % 2 ? 0 : Math.floor(next() * 4) / 4);
      const at = (): Point => ({ x: 50 + Math.floor(next() * 60) + part(), y: 50 + Math.floor(next() * 60) + part() });
      const origin = at();
      // Whole positions when downscaled: a fractional one stages a raster that cannot grow.
      const scaled = seed % 4 === 1;
      const steps: Step[] = [{ kind: 'move', to: at() }];
      for (let i = 0; i < 3; i++)
        steps.push(
          next() < 0.35 ? { kind: 'move', to: at() } : { kind: 'smudge', side: SIDES[Math.floor(next() * 4)]! }
        );
      const { hook, ids } = await timeline(`smudge-seed-${seed}`, origin, scaled, steps);
      for (const [index, step] of steps.entries()) {
        if (step.kind !== 'move') continue;
        const without = await timeline(
          `smudge-seed-${seed}-without-${index}`,
          origin,
          scaled,
          steps.filter((_, i) => i !== index)
        );
        await toggle(hook, ids[index]!);
        expect(state(hook), `seed ${seed} without step ${index}: ${JSON.stringify(steps)}`).toEqual(
          state(without.hook)
        );
        await toggle(hook, ids[index]!);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(24);
    expect(errors).toEqual([]);
  }, 120_000);
});
