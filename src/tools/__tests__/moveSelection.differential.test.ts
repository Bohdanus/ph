/**
 * Moving selected pixels: the real `reposition` processor against a plain per-pixel reference.
 *
 * The reference is written from the specification, not from the lift code: every raster pixel belongs to the logical
 * cell at its centre; the share of its alpha that moves is `round(alpha * coverage / 255)`; what stays is the rest; the
 * moved pixels land `delta` logical pixels away (scaled to raster pixels) over what is there, source over; the layer
 * grows by whole logical pixels on the sides the pixels leave, and the patch names the grown box from the origin the
 * caller gives (PEWORK-1450) or, with none, from the recorded position. Coverage for feathered and fractional
 * rectangles comes from the repository's whole-layer alpha mask, which is a shared dependency, not re-derived here;
 * integer rectangles and pixel masks use exact coverage.
 *
 * Seeded: 1200 layers of about 3 to 12 by 3 to 10 logical pixels at raster scales 1, 2, 3, 2x1, 1x2 and the fractional
 * 1.5, 2.5, 4/3, 1.5x1 and 1x1.5, with 20 percent clear
 * pixels, partly transparent pixels, four selection kinds, deltas that stay on, leave and fully exit the layer, and
 * an origin that is absent, fractional or negative. Also checked: the source raster is never changed, and what
 * moves plus what stays adds up to the original alpha on every pixel.
 *
 * Kills (found by mutation): the lift region rounding up or down (only at a fractional raster scale), a coverage sample
 * taken at the pixel corner, a column bound off by one, zero shares counted into the moved box (spurious growth),
 * a wrong growth side or size, a patch that ignores the given origin on either axis, and a moved pixel that is
 * blended instead of replacing a clear one. Also: the stored-args validator checking only some fields,
 * the outline function returning a new array for an unknown id, and the pixel cap refusing exactly the cap.
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../__tests__/fixtures/pathPixelCanvas.ts';
import type { BitmapSource, Point, Selection, Size } from '../../contexts/general-types.ts';
import { createSelectionAlphaMask, type SelectionProcessorSnapshot } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import {
  liftSelectionPixels,
  MAX_SELECTION_MOVE_PIXELS,
  selectionsAfterToolArgs,
  validateSelectionMoveArgs,
} from '../moveSelection.ts';
import { reposition } from '../reposition.ts';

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

beforeEach(stubPathPixelCanvas);
afterEach(() => vi.unstubAllGlobals());

type Kind = 'rect-int' | 'mask' | 'rect-frac' | 'feather';
type Patch = { x: number; y: number; width: number; height: number } | undefined;

describe('the reposition processor moving selected pixels, against a per-pixel reference', () => {
  it('matches on seeded random layers, selections, scales, deltas and origins', () => {
    const stats = {
      cases: 0,
      nullLift: 0,
      grew: 0,
      notGrew: 0,
      partialSplit: 0,
      blended: 0,
      origins: 0,
      scaled: 0,
      fractional: 0,
    };
    const byKind: Record<string, number> = {};
    const failures: unknown[] = [];
    for (let seed = 1; seed <= 1200; seed++) {
      const r = rng(seed * 7919);
      // Nominal scales; the fractional ones need a logical size that makes a whole raster, so the size is rounded up
      // to the next multiple of the denominator and the scale is then the raster over the size, as the code derives it.
      const scales: [number, number, number, number][] = [
        [1, 1, 1, 1],
        [1, 1, 1, 1],
        [2, 2, 1, 1],
        [3, 3, 1, 1],
        [2, 1, 1, 1],
        [1, 2, 1, 1],
        [1.5, 1.5, 2, 2],
        [2.5, 2.5, 2, 2],
        [4 / 3, 4 / 3, 3, 3],
        [1.5, 1, 2, 1],
        [1, 1.5, 1, 2],
      ];
      const [nx, ny, stepX, stepY] = scales[Math.floor(r() * scales.length)];
      const lw = stepX * Math.ceil((3 + Math.floor(r() * 9)) / stepX);
      const lh = stepY * Math.ceil((3 + Math.floor(r() * 7)) / stepY);
      const W = Math.round(lw * nx);
      const H = Math.round(lh * ny);
      const sx = W / lw;
      const sy = H / lh;
      const size: Size = { width: lw, height: lh };
      const raster = new PathPixelCanvas(W, H);
      const original = new Uint8ClampedArray(W * H * 4);
      for (let i = 0; i < W * H; i++) {
        const t = r();
        const a = t < 0.2 ? 0 : t < 0.7 ? 255 : 1 + Math.floor(r() * 254);
        if (a === 0) continue;
        original.set([1 + (i % 250), Math.floor(r() * 256), Math.floor(r() * 256), a], i * 4);
      }
      raster.pixels.set(original);
      const kind = (['rect-int', 'mask', 'rect-frac', 'feather'] as Kind[])[Math.floor(r() * 4)];
      let selection: SelectionProcessorSnapshot;
      let exact: ((cx: number, cy: number) => number) | null = null;
      if (kind === 'mask') {
        const mw = 1 + Math.floor(r() * lw);
        const mh = 1 + Math.floor(r() * lh);
        const mx = Math.floor(r() * (lw + 2)) - 1;
        const my = Math.floor(r() * (lh + 2)) - 1;
        const bits = Uint8Array.from({ length: mw * mh }, () => (r() < 0.6 ? 1 : 0));
        const encoded = encodeRasterSelectionMask(bits, mw, mh, { x: 0, y: 0, width: mw, height: mh });
        if (!encoded) continue;
        selection = { points: [], rasterMask: { ...encoded, x: mx, y: my }, featherRadius: 0, antiAlias: false };
        exact = (cx, cy) => {
          const bx = cx - mx;
          const by = cy - my;
          return bx >= 0 && by >= 0 && bx < mw && by < mh && bits[by * mw + bx] ? 255 : 0;
        };
      } else {
        const rx = Math.floor(r() * (lw + 2)) - 1;
        const ry = Math.floor(r() * (lh + 2)) - 1;
        const rw = 1 + Math.floor(r() * lw);
        const rh = 1 + Math.floor(r() * lh);
        const fractional = kind === 'rect-frac' || kind === 'feather';
        const x = rx + (fractional ? Math.floor(r() * 4) / 4 : 0);
        const y = ry + (fractional ? Math.floor(r() * 4) / 4 : 0);
        const feather = kind === 'feather' ? 1 + Math.floor(r() * 3) : 0;
        selection = {
          points: [
            [
              { x, y },
              { x: x + rw, y },
              { x: x + rw, y: y + rh },
              { x, y: y + rh },
            ],
          ],
          featherRadius: feather,
          antiAlias: true,
        };
        if (kind === 'rect-int') exact = (cx, cy) => (cx >= rx && cy >= ry && cx < rx + rw && cy < ry + rh ? 255 : 0);
      }
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      const whole = createSelectionAlphaMask(selection, size, selection);
      const coverage = (cx: number, cy: number): number => (exact ? exact(cx, cy) : whole[cy * lw + cx]);
      const delta: Point = { x: Math.floor(r() * 17) - 8, y: Math.floor(r() * 13) - 6 };
      const layerOrigin =
        r() < 0.3 ? undefined : { x: Math.floor(r() * 41 - 20) + (r() < 0.3 ? 0.25 : 0), y: Math.floor(r() * 41 - 20) };
      const recorded = { x: 77, y: -33, width: lw, height: lh };

      // The reference: what moves, what stays.
      const moved = new Uint8Array(W * H);
      const rest = new Uint8ClampedArray(original);
      let any = false;
      let partial = false;
      for (let ry = 0; ry < H; ry++)
        for (let rx = 0; rx < W; rx++) {
          const i = ry * W + rx;
          const alpha = original[i * 4 + 3];
          if (alpha === 0) continue;
          const share = Math.round((alpha * coverage(Math.floor((rx + 0.5) / sx), Math.floor((ry + 0.5) / sy))) / 255);
          if (share === 0) continue;
          any = true;
          if (share !== alpha) partial = true;
          moved[i] = share;
          if (alpha - share === 0) rest.fill(0, i * 4, i * 4 + 4);
          else rest[i * 4 + 3] = alpha - share;
        }
      stats.cases++;
      const args = {
        toolName: 'reposition' as const,
        selectionMove: { selectionId: 's', selection, delta, layerBounds: recorded, outlineOrigin: { x: 0, y: 0 } },
      };
      // A scaled layer is handed over as a logical-size staged bitmap plus the raster as its backing.
      const scaled = sx !== 1 || sy !== 1;
      if (scaled) stats.scaled++;
      if (!Number.isInteger(sx) || !Number.isInteger(sy)) stats.fractional++;
      const staged = scaled ? new PathPixelCanvas(lw, lh) : raster;
      const run = reposition({
        bitmap: staged as unknown as BitmapSource,
        size: { ...size },
        ...(scaled ? { backing: raster as unknown as BitmapSource } : {}),
        ...(layerOrigin ? { layerOrigin } : {}),
      });
      const [canvas, patch] = run(args) as unknown as [PathPixelCanvas, Patch];
      const fail = (what: string, got: unknown, want: unknown) =>
        failures.push({ seed, kind, scale: [sx, sy], what, got, want });
      if (!any) {
        stats.nullLift++;
        if (patch !== undefined) fail('a selection with no visible pixel returns a patch', patch, undefined);
        continue;
      }
      if (partial) stats.partialSplit++;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let ry = 0; ry < H; ry++)
        for (let rx = 0; rx < W; rx++)
          if (moved[ry * W + rx]) {
            const dx = rx + Math.round(delta.x * sx);
            const dy = ry + Math.round(delta.y * sy);
            minX = Math.min(minX, dx);
            maxX = Math.max(maxX, dx);
            minY = Math.min(minY, dy);
            maxY = Math.max(maxY, dy);
          }
      const growLeft = Math.max(0, Math.ceil(-minX / sx));
      const growTop = Math.max(0, Math.ceil(-minY / sy));
      const growRight = Math.max(0, Math.ceil((maxX + 1 - W) / sx));
      const growBottom = Math.max(0, Math.ceil((maxY + 1 - H) / sy));
      const ox = Math.round(growLeft * sx);
      const oy = Math.round(growTop * sy);
      const NW = ox + W + Math.round(growRight * sx);
      const NH = oy + H + Math.round(growBottom * sy);
      const out = new Uint8ClampedArray(NW * NH * 4);
      for (let ry = 0; ry < H; ry++)
        for (let rx = 0; rx < W; rx++)
          out.set(rest.subarray((ry * W + rx) * 4, (ry * W + rx) * 4 + 4), ((ry + oy) * NW + rx + ox) * 4);
      const blended = new Set<number>();
      for (let ry = 0; ry < H; ry++)
        for (let rx = 0; rx < W; rx++) {
          const share = moved[ry * W + rx];
          if (!share) continue;
          const dx = rx + Math.round(delta.x * sx) + ox;
          const dy = ry + Math.round(delta.y * sy) + oy;
          const at = (dy * NW + dx) * 4;
          const base = [out[at], out[at + 1], out[at + 2], out[at + 3]];
          const from = (ry * W + rx) * 4;
          const source = [original[from], original[from + 1], original[from + 2], share];
          if (base[3] === 0 || share === 255) out.set(source, at);
          else {
            const sa = share / 255;
            const ba = base[3] / 255;
            const oa = sa + ba * (1 - sa);
            out.set(
              [0, 1, 2]
                .map((c) => Math.round((source[c] * sa + base[c] * ba * (1 - sa)) / oa))
                .concat([Math.round(oa * 255)]),
              at
            );
            blended.add(dy * NW + dx);
          }
        }
      stats.blended += blended.size;
      const grew = growLeft || growTop || growRight || growBottom;
      if (layerOrigin) stats.origins++;
      const originX = layerOrigin ? layerOrigin.x : recorded.x;
      const originY = layerOrigin ? layerOrigin.y : recorded.y;
      const wantPatch = grew
        ? {
            x: originX - growLeft,
            y: originY - growTop,
            width: lw + growLeft + growRight,
            height: lh + growTop + growBottom,
          }
        : undefined;
      if (JSON.stringify(patch) !== JSON.stringify(wantPatch)) fail('patch', patch, wantPatch);
      if (canvas.width !== NW || canvas.height !== NH) fail('size', [canvas.width, canvas.height], [NW, NH]);
      else {
        let bad = 0;
        for (let p = 0; p < NW * NH; p++) {
          // Blending two partly transparent pixels rounds in a different order in the reference: allow 2.
          const tolerance = blended.has(p) ? 2 : 0;
          for (let c = 0; c < 4; c++) if (Math.abs(canvas.pixels[p * 4 + c] - out[p * 4 + c]) > tolerance) bad++;
        }
        if (bad) fail('pixels', bad, 0);
      }
      if (Array.from(raster.pixels).join() !== Array.from(original).join()) fail('the source raster was changed', 0, 0);
      if (grew) stats.grew++;
      else stats.notGrew++;

      const lift = liftSelectionPixels({ raster: raster as unknown as BitmapSource, size }, selection);
      if (!lift) fail('a lift is expected', null, 'a lift');
      else {
        for (let y = 0; y < lift.region.height; y++)
          for (let x = 0; x < lift.region.width; x++) {
            const gx = lift.region.x + x;
            const gy = lift.region.y + y;
            const restAlpha = lift.rest.data[(y * lift.region.width + x) * 4 + 3];
            const bx = gx - lift.box.x;
            const by = gy - lift.box.y;
            const inBox = bx >= 0 && by >= 0 && bx < lift.box.width && by < lift.box.height;
            const movedAlpha = inBox
              ? (lift.moved as unknown as PathPixelCanvas).pixels[(by * lift.box.width + bx) * 4 + 3]
              : 0;
            if (restAlpha + movedAlpha !== original[(gy * W + gx) * 4 + 3])
              fail('alpha not conserved', [restAlpha, movedAlpha], 0);
          }
        // The box is the tightest one around the moved pixels: nothing transparent is moved, nothing is left out.
        const tight = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
        for (let ry = 0; ry < H; ry++)
          for (let rx = 0; rx < W; rx++)
            if (moved[ry * W + rx]) {
              tight.minX = Math.min(tight.minX, rx);
              tight.maxX = Math.max(tight.maxX, rx);
              tight.minY = Math.min(tight.minY, ry);
              tight.maxY = Math.max(tight.maxY, ry);
            }
        const box = {
          x: tight.minX,
          y: tight.minY,
          width: tight.maxX - tight.minX + 1,
          height: tight.maxY - tight.minY + 1,
        };
        if (JSON.stringify(lift.box) !== JSON.stringify(box)) fail('moved box', lift.box, box);
      }
    }
    // The run reached what it claims to.
    expect(stats.cases).toBeGreaterThan(800);
    expect(stats.nullLift).toBeGreaterThan(150);
    expect(stats.grew).toBeGreaterThan(400);
    expect(stats.notGrew).toBeGreaterThan(30);
    expect(stats.partialSplit).toBeGreaterThan(200);
    expect(stats.blended).toBeGreaterThan(500);
    expect(stats.scaled).toBeGreaterThan(300);
    expect(stats.fractional).toBeGreaterThan(250);
    expect(stats.origins).toBeGreaterThan(300);
    expect(Object.keys(byKind).sort()).toEqual(['feather', 'mask', 'rect-frac', 'rect-int']);
    expect(failures.slice(0, 3)).toEqual([]);
  });
});

describe('stored selection-move arguments', () => {
  const selection: SelectionProcessorSnapshot = {
    points: [
      [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
      ],
    ],
    featherRadius: 0,
    antiAlias: true,
  };
  type Move = {
    selectionId: unknown;
    selection?: unknown;
    delta?: { x: unknown; y: unknown };
    layerBounds?: { x: unknown; y: unknown; width: unknown; height: unknown };
    outlineOrigin?: { x: unknown; y: unknown };
  };
  const good = (): { toolName: string; selectionMove: Move } => ({
    toolName: 'reposition',
    selectionMove: {
      selectionId: 's',
      selection,
      delta: { x: 1, y: -2 },
      layerBounds: { x: 3, y: 4, width: 5, height: 6 },
      outlineOrigin: { x: 7, y: 8 },
    },
  });
  const broken = (change: (move: Move) => void) => {
    const args = good();
    change(args.selectionMove);
    return args;
  };

  it('accepts what the gesture records and refuses each field that cannot be replayed', () => {
    expect(() => validateSelectionMoveArgs(good())).not.toThrow();
    for (const [name, change] of [
      ['selection id', (m) => (m.selectionId = 5)],
      ['delta x fraction', (m) => (m.delta!.x = 0.5)],
      ['delta y fraction', (m) => (m.delta!.y = 0.5)],
      ['delta x beyond safe integers', (m) => (m.delta!.x = 2 ** 60)],
      ['delta y not a number', (m) => (m.delta!.y = Number.NaN)],
      ['delta missing', (m) => delete m.delta],
      ['layer bounds x', (m) => (m.layerBounds!.x = Number.NaN)],
      ['layer bounds y', (m) => (m.layerBounds!.y = Infinity)],
      ['layer bounds width', (m) => (m.layerBounds!.width = Number.NaN)],
      ['layer bounds height', (m) => (m.layerBounds!.height = -Infinity)],
      ['layer bounds missing', (m) => delete m.layerBounds],
      ['outline x', (m) => (m.outlineOrigin!.x = Number.NaN)],
      ['outline y', (m) => (m.outlineOrigin!.y = Infinity)],
      ['outline missing', (m) => delete m.outlineOrigin],
      ['points', (m) => (m.selection = { ...selection, points: undefined })],
      ['feather radius', (m) => (m.selection = { ...selection, featherRadius: Number.NaN })],
      ['anti-alias flag', (m) => (m.selection = { ...selection, antiAlias: 1 })],
      ['selection missing', (m) => delete m.selection],
    ] as [string, (move: Move) => void][]) {
      expect(() => validateSelectionMoveArgs(broken(change)), name).toThrow('malformed arguments');
    }
  });

  it('lets args that are not a selection move through, whole-layer moves included', () => {
    for (const args of [undefined, null, 5, { toolName: 'reposition', move: { x: 1, y: 2 } }, { toolName: 'crop' }]) {
      expect(() => validateSelectionMoveArgs(args)).not.toThrow();
    }
  });

  it('gives back the very same array, with the very same selections, when no selection has the recorded id', () => {
    const others = [
      { id: 'a', pos: { x: 1, y: 1, width: 2, height: 2 } },
      { id: 'b', pos: { x: 5, y: 5, width: 2, height: 2 } },
    ] as unknown as Selection[];
    expect(selectionsAfterToolArgs(others, good())).toBe(others);
    expect(selectionsAfterToolArgs(others, { toolName: 'reposition', move: { x: 1, y: 2 } })).toBe(others);
    const moved = selectionsAfterToolArgs(
      [...others, { id: 's', pos: { x: 0, y: 0, width: 2, height: 2 } } as unknown as Selection],
      good()
    );
    expect(moved[0]).toBe(others[0]);
    expect(moved[1]).toBe(others[1]);
    expect(moved[2].pos).toEqual({ x: 7, y: 8, width: 2, height: 2 });
  });
});

describe('the pixel cap on a grown layer', () => {
  it('admits a layer of exactly the cap and refuses one pixel more, before allocating either', () => {
    // A 4 x 1 layer whose last pixel is moved right: the grown layer is `width x 1`, so `width` is the area.
    const originalCanvas = new PathPixelCanvas(4, 1);
    originalCanvas.pixels.set([9, 9, 9, 255], 3 * 4);
    const selection: SelectionProcessorSnapshot = {
      points: [
        [
          { x: 3, y: 0 },
          { x: 4, y: 0 },
          { x: 4, y: 1 },
          { x: 3, y: 1 },
        ],
      ],
      featherRadius: 0,
      antiAlias: false,
    };
    const run = (grownWidth: number) =>
      reposition({ bitmap: originalCanvas as unknown as BitmapSource, size: { width: 4, height: 1 } })({
        toolName: 'reposition',
        selectionMove: {
          selectionId: 's',
          selection,
          delta: { x: grownWidth - 4, y: 0 },
          layerBounds: { x: 0, y: 0, width: 4, height: 1 },
          outlineOrigin: { x: 0, y: 0 },
        },
      } as never);
    const allocated: number[] = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends PathPixelCanvas {
        constructor(width: number, height: number) {
          allocated.push(width * height);
          // The grown layer is never really built: reaching its constructor is what "admitted" means here.
          if (width * height > 1000) throw new Error('grown layer would be built');
          super(width, height);
        }
      }
    );
    expect(MAX_SELECTION_MOVE_PIXELS).toBe(25_000_000);
    expect(() => run(MAX_SELECTION_MOVE_PIXELS)).toThrow('grown layer would be built');
    expect(allocated).toContain(MAX_SELECTION_MOVE_PIXELS);
    allocated.length = 0;
    expect(() => run(MAX_SELECTION_MOVE_PIXELS + 1)).toThrow(/needs a .* layer/);
    expect(allocated.every((area) => area <= 1000)).toBe(true);
  });
});
