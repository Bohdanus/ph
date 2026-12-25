// Goes to: src/contexts/__tests__/useLayer.smudge-preview.processor.store.test.tsx
// Registration: none (a src/ test; no REVIEWED / BUDGETED / Windows skip-map entry is needed).
// Runtime: about 1 s. The real store, the real `useLayers`, the real Smudge processor and the real session.
// Kills: U01 U03 U08 as a second witness, and any wiring change that hands the processor an input the session did
// not see (a stale layer, a stale composite, a session across a gesture boundary).
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPixelCanvasContext } from '../../test/setup.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { SmudgePreviewSession } from '../../tools/smudge-preview-session.ts';
import { toolProcessors, type ProcessorToolParams } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

/**
 * PEWORK-1403 through the seam a pointer move really takes. The processor is the real Smudge processor; a wrapper
 * renders every call a second time WITHOUT the session from the very same input and records both, so the claim
 * tested is the card's: what the live preview shows is what a full render of the same stroke shows, across the
 * lifecycle the hook owns (several moves, a commit, a cancelled gesture, another layer, a replaced document).
 */
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

type Raster = { width: number; height: number; pixels: Uint8ClampedArray };
type MockCtx = CanvasRenderingContext2D;

/** An `OffscreenCanvas` with real integer-offset copies; reads outside it are transparent, as in a browser. */
class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
    const ctx = createPixelCanvasContext(this);
    const copy = (from: Raster, to: Raster, dx: number, dy: number) => {
      const left = Math.max(0, dx);
      const right = Math.min(to.width, dx + from.width);
      if (right <= left) return;
      for (let y = Math.max(0, dy); y < Math.min(to.height, dy + from.height); y++) {
        const start = ((y - dy) * from.width + left - dx) * 4;
        to.pixels.set(from.pixels.subarray(start, start + (right - left) * 4), (y * to.width + left) * 4);
      }
    };
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown, dx = 0, dy = 0) =>
      copy(source as Raster, this, dx, dy)) as unknown as MockCtx['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation((x: number, y: number, w: number, h: number) => {
      const out = { width: w, height: h, pixels: new Uint8ClampedArray(w * h * 4) };
      copy(this, out, -x, -y);
      return { data: out.pixels, width: w, height: h, colorSpace: 'srgb' } as ImageData;
    });
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) =>
      copy({ width: image.width, height: image.height, pixels: image.data }, this, x, y)) as MockCtx['putImageData']);
    this.ctx = ctx;
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const noise = (width: number, height: number, seed: number): Raster => {
  const random = mulberry32(seed);
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    if (random() < 0.2) continue;
    for (let channel = 0; channel < 3; channel++) pixels[i + channel] = Math.floor(random() * 256);
    pixels[i + 3] = 30 + Math.floor(random() * 226);
  }
  return { width, height, pixels };
};

const size = { width: 60, height: 40 };
const frame = documentFrameFromSize(size);
const makeLayer = (id: string, order: number, seed: number, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: noise(size.width, size.height, seed) as unknown as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, ...size },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

type Probe = { dispatch: ReturnType<typeof useStore>[1]; layers: ReturnType<typeof useLayers> };
const probe: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe.current = { dispatch, layers };
  });
  return null;
};

const openDocument = (documentId: string, seed: number) =>
  act(() => {
    const layers: LayersRecord = {
      base: makeLayer('base', 0, seed, { isBedrock: true }),
      target: makeLayer('target', 1, seed + 1),
      other: makeLayer('other', 2, seed + 2),
    };
    probe.current!.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `baseline-${documentId}-${seed}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'target',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'target',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          toolName: 'smudge',
        },
      },
    });
  });

type Seen = {
  session: SmudgePreviewSession | undefined;
  got: { width: number; height: number; bytes: Uint8ClampedArray; patch: unknown };
  full: { width: number; height: number; bytes: Uint8ClampedArray; patch: unknown };
};
const seen: Seen[] = [];
const original = toolProcessors.smudge.imageProcessor;
let view: ReturnType<typeof render>;

const snapshot = (result: ReturnType<ReturnType<typeof original>>) => {
  const canvas = result[0] as unknown as PixelCanvas;
  return { width: canvas.width, height: canvas.height, bytes: Uint8ClampedArray.from(canvas.pixels), patch: result[1] };
};

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
  seen.length = 0;
  toolProcessors.smudge.imageProcessor = ((params: ProcessorToolParams) => (toolArgs: never) => {
    const got = original(params)(toolArgs);
    const { smudgePreview, ...alone } = params;
    const full = original(alone)(toolArgs);
    seen.push({ session: smudgePreview, got: snapshot(got), full: snapshot(full) });
    return got;
  }) as typeof original;
  view = render(
    <StoreProvider>
      <ProbeHost />
    </StoreProvider>
  );
  openDocument('D1', 100);
});
afterEach(() => {
  view.unmount();
  toolProcessors.smudge.imageProcessor = original;
  vi.unstubAllGlobals();
});

const zigzag = (count: number, phase = 0) =>
  Array.from({ length: count }, (_, i) => ({ x: 8 + ((i * 9 + phase) % 44), y: 8 + ((i * 11 + phase) % 24) }));
const args = (points: { x: number; y: number }[]): ToolArgs =>
  ({
    toolName: 'smudge',
    algorithm: 2,
    size: 7,
    hardness: 40,
    strength: 75,
    mode: 'normal',
    points,
  }) as unknown as ToolArgs;
const preview = (points: { x: number; y: number }[], id = 'target') =>
  act(() => {
    expect(probe.current!.layers.tempUpdateLayer({ id, toolArgs: args(points) })).toBe(true);
  });

/** Every render so far shows what its own full render shows. */
const expectAllLikeFull = (label: string) => {
  seen.forEach((call, index) => {
    expect([call.got.width, call.got.height, call.got.patch], `${label} #${index}`).toEqual([
      call.full.width,
      call.full.height,
      call.full.patch,
    ]);
    expect(Buffer.compare(Buffer.from(call.got.bytes), Buffer.from(call.full.bytes)), `${label} #${index}`).toBe(0);
  });
};

describe('useLayers with the real Smudge processor', () => {
  it('shows after every pointer move what a full render of the stroke shows, and commits that', async () => {
    const points = zigzag(9);
    for (let count = 1; count <= points.length; count++) preview(points.slice(0, count));
    expect(seen).toHaveLength(points.length);
    const session = seen[0].session;
    expect(session).toBeDefined();
    expect(seen.every((call) => call.session === session)).toBe(true);
    // Not a vacuous comparison: the resumed path ran, and the stroke changed pixels.
    expect(session!.stats().resumed).toBeGreaterThanOrEqual(points.length - 2);
    expect(
      Buffer.compare(Buffer.from(seen.at(-1)!.got.bytes), Buffer.from(noise(size.width, size.height, 101).pixels))
    ).not.toBe(0);
    expectAllLikeFull('moves');

    await act(async () => {
      expect(await probe.current!.layers.updateLayerByTool({ id: 'target', toolArgs: args(points) })).toBe(true);
    });
    const commits = seen.slice(points.length);
    expect(commits.length).toBeGreaterThanOrEqual(1);
    expect(commits.every((call) => call.session === undefined)).toBe(true);
    // The commit's pixels are the last preview's pixels: no snap on release.
    expect(Buffer.compare(Buffer.from(commits[0].got.bytes), Buffer.from(seen[points.length - 1].got.bytes))).toBe(0);
    expectAllLikeFull('commit');
    expect(session!.stats().residentBytes).toBe(0);
  });

  it('starts a gesture clean after a cancel, after another layer, and after the document is replaced', () => {
    const first = zigzag(6);
    for (let count = 1; count <= first.length; count++) preview(first.slice(0, count));
    act(() => probe.current!.layers.cancelLayerPreview('target'));
    const second = zigzag(6, 5);
    for (let count = 1; count <= second.length; count++) preview(second.slice(0, count));

    act(() => probe.current!.layers.setActiveLayer('other'));
    const third = zigzag(5, 9);
    for (let count = 1; count <= third.length; count++) preview(third.slice(0, count), 'other');

    // Same document id and layer ids, different pixels: nothing kept from the old ones may show.
    openDocument('D1', 300);
    const fourth = zigzag(5, 2);
    for (let count = 1; count <= fourth.length; count++) preview(fourth.slice(0, count));
    expect(seen).toHaveLength(first.length + second.length + third.length + fourth.length);
    expectAllLikeFull('lifecycle');
  });
});
