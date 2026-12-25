import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneStamp, type CloneStampToolArgs } from '../cloneStamp.ts';
import { DocumentSampleMissingError, type DocumentSampleReadback } from '../documentSample.ts';
import { BRUSH_SPACING_DEFAULT, brushDabCenters, clampBrushTipSettings, tipAlphaAt } from '../../util/brush-engine.ts';
import { blendPixel } from '../../util/pixels.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { createSelectionAlphaMask } from '../../util/selection.ts';
import { advanceFlowCoverage, FLOW_COVERAGE_SCALE } from '../../util/flow-coverage.ts';
import {
  bitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * PEWORK-1302: Clone Stamp Sample, judged against an independent model written from the stated rules:
 *
 * - the source is the composite of the sampled layers (the active layer alone, the active layer and
 *   every layer below it, or all layers) as it stood when the stroke began;
 * - it is read at the stroke offset, rounded once per dab, and a read off the document takes the
 *   nearest document edge pixel (not the nearest pixel of the layer);
 * - the paint lands in the active layer only, over the layer's own pixels as they were, and the
 *   stroke never reads what it has already painted.
 *
 * The tip engine and the straight-alpha blend are shared with production on purpose: they are not
 * what Sample changed. Everything that decides WHICH pixel is read, and WHERE, is written here again.
 * Seeds are fixed. `CLONE_SAMPLE_SEEDS` raises the number of scenes per variant for a heavier run.
 */

type Mode = 'current-layer' | 'current-and-below' | 'all-layers';
type Pt = { x: number; y: number };
type ModelLayer = {
  pos: { x: number; y: number; width: number; height: number };
  px: Uint8ClampedArray;
  opacity: number;
  visible: boolean;
};
type Scene = {
  /** The document frame: the composite covers document pixels `x..x+width`, `y..y+height`. */
  doc: { x: number; y: number; width: number; height: number };
  layers: ModelLayer[];
  active: number;
  mode: Mode;
  size: number;
  hardness: number;
  alpha: number;
  flow: number | undefined;
  offset: Pt;
  points: Pt[];
  /** A rectangle in the active layer's own pixels; nothing outside it may change. Feather and anti-alias soften the edge. */
  selection?: { left: number; top: number; width: number; height: number; feather: number; antiAlias: boolean };
};

const composite = (doc: Scene['doc'], layers: ModelLayer[]): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(doc.width * doc.height * 4);
  for (const layer of layers) {
    if (!layer.visible) continue;
    for (let ly = 0; ly < layer.pos.height; ly++) {
      for (let lx = 0; lx < layer.pos.width; lx++) {
        const dx = layer.pos.x + lx - doc.x;
        const dy = layer.pos.y + ly - doc.y;
        if (dx < 0 || dy < 0 || dx >= doc.width || dy >= doc.height) continue;
        const from = (ly * layer.pos.width + lx) * 4;
        const to = (dy * doc.width + dx) * 4;
        const sourceAlpha = (layer.px[from + 3]! / 255) * layer.opacity;
        if (sourceAlpha <= 0) continue;
        const backAlpha = out[to + 3]! / 255;
        const outAlpha = sourceAlpha + backAlpha * (1 - sourceAlpha);
        const keep = (backAlpha * (1 - sourceAlpha)) / outAlpha;
        const take = sourceAlpha / outAlpha;
        out[to] = layer.px[from]! * take + out[to]! * keep;
        out[to + 1] = layer.px[from + 1]! * take + out[to + 1]! * keep;
        out[to + 2] = layer.px[from + 2]! * take + out[to + 2]! * keep;
        out[to + 3] = outAlpha * 255;
      }
    }
  }
  return out;
};

const sampledLayers = (scene: Scene): ModelLayer[] =>
  scene.mode === 'current-layer'
    ? [scene.layers[scene.active]!]
    : scene.mode === 'current-and-below'
      ? scene.layers.slice(0, scene.active + 1)
      : scene.layers;

const modelPaint = (scene: Scene): Uint8ClampedArray => {
  const active = scene.layers[scene.active]!;
  const { width, height } = active.pos;
  const base = new Uint8ClampedArray(active.px);
  const out = new Uint8ClampedArray(active.px);
  const own = scene.mode === 'current-layer';
  const sample = own ? base : composite(scene.doc, sampledLayers(scene));
  const sampleWidth = own ? width : scene.doc.width;
  const sampleHeight = own ? height : scene.doc.height;
  // a layer pixel (x, y) is document pixel (pos + x), which is composite pixel (pos + x - frame origin)
  const shiftX = own ? 0 : scene.doc.x - active.pos.x;
  const shiftY = own ? 0 : scene.doc.y - active.pos.y;

  const tip = clampBrushTipSettings({
    size: scene.size,
    hardness: scene.hardness,
    opacity: scene.alpha,
    spacing: BRUSH_SPACING_DEFAULT,
  });
  const radius = tip.size / 2;
  const centers = brushDabCenters(
    scene.points.map((point) => ({ x: point.x - active.pos.x, y: point.y - active.pos.y })),
    tip.size,
    tip.spacing
  );
  const stepX = Math.round(scene.offset.x);
  const stepY = Math.round(scene.offset.y);
  const read = (x: number, y: number) => {
    const sx = Math.min(Math.max(0, x - shiftX), sampleWidth - 1);
    const sy = Math.min(Math.max(0, y - shiftY), sampleHeight - 1);
    const at = (sy * sampleWidth + sx) * 4;
    return { r: sample[at]!, g: sample[at + 1]!, b: sample[at + 2]!, a: sample[at + 3]! };
  };

  const selection = selectionOf(scene);
  const mask = selection ? createSelectionAlphaMask(selection, { width, height }, selection) : null;
  const reach = (x: number, y: number) => (mask ? mask[y * width + x]! / 255 : 1);
  const coverage = new Map<number, number>();
  const rate = scene.flow === undefined ? undefined : Math.round(Math.min(100, Math.max(1, scene.flow))) / 100;
  for (const center of centers) {
    for (
      let y = Math.max(0, Math.ceil(center.y - radius));
      y <= Math.min(height - 1, Math.floor(center.y + radius));
      y++
    ) {
      for (
        let x = Math.max(0, Math.ceil(center.x - radius));
        x <= Math.min(width - 1, Math.floor(center.x + radius));
        x++
      ) {
        const inside = reach(x, y);
        if (!(inside > 0)) continue;
        const distance = Math.sqrt((x - center.x) * (x - center.x) + (y - center.y) * (y - center.y));
        const falloff = tipAlphaAt(distance, radius, tip.hardness);
        const at = (y * width + x) * 4;
        if (rate === undefined) {
          const weight = falloff * tip.opacity;
          if (weight > 0) blendPixel(out, at, read(x + stepX, y + stepY), weight * inside);
          continue;
        }
        const deposit = falloff * rate;
        if (!(deposit > 0)) continue;
        const before = coverage.get(y * width + x) ?? 0;
        const after = advanceFlowCoverage(before, deposit, tip.opacity);
        if (after === before) continue;
        coverage.set(y * width + x, after);
        out.set(base.subarray(at, at + 4), at);
        blendPixel(out, at, read(x + stepX, y + stepY), (after / FLOW_COVERAGE_SCALE) * inside);
      }
    }
  }
  return out;
};

/** A small seeded generator, so the scenes never change between runs. */
const random = (seed: number) => {
  let state = (seed * 2654435761) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const scene = (seed: number, forced?: Mode, legacyRenderer = false): Scene => {
  const next = random(seed);
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
  const framed = next() < 0.3;
  const doc = { x: framed ? int(-3, 3) : 0, y: framed ? int(-3, 3) : 0, width: int(6, 18), height: int(5, 12) };
  const layers: ModelLayer[] = [];
  const count = int(2, 5);
  for (let index = 0; index < count; index++) {
    const full = index === 0 || next() < 0.3;
    const pos = full
      ? { ...doc }
      : {
          x: doc.x + int(-4, doc.width - 2),
          y: doc.y + int(-3, doc.height - 2),
          width: int(1, doc.width + 4),
          height: int(1, doc.height + 3),
        };
    const px = new Uint8ClampedArray(pos.width * pos.height * 4);
    for (let pixel = 0; pixel < pos.width * pos.height; pixel++) {
      const roll = next();
      const alpha = index === 0 ? 255 : roll < 0.35 ? 0 : roll < 0.7 ? 255 : int(1, 254);
      if (alpha > 0) px.set([int(0, 255), int(0, 255), int(0, 255)], pixel * 4);
      px[pixel * 4 + 3] = alpha;
    }
    layers.push({
      pos,
      px,
      opacity: index === 0 ? 1 : pick([1, 1, 1, 0.5, 0.25, 0.8]),
      visible: index === 0 || next() < 0.8,
    });
  }
  const paintable = layers.map((_, index) => index).filter((index) => index > 0 && layers[index]!.visible);
  if (paintable.length === 0) {
    layers.push({ pos: { ...doc }, px: new Uint8ClampedArray(doc.width * doc.height * 4), opacity: 1, visible: true });
    paintable.push(layers.length - 1);
  }
  const fraction = () => pick([0, 0, 0.25, 0.5, 0.75, 0.4]);
  const points = Array.from({ length: int(1, 4) }, () => ({
    x: doc.x + int(-1, doc.width) + fraction(),
    y: doc.y + int(-1, doc.height) + fraction(),
  }));
  const source = { x: doc.x + int(-8, doc.width + 8) + fraction(), y: doc.y + int(-8, doc.height + 8) + fraction() };
  const active = pick(paintable);
  const target = layers[active]!.pos;
  const selection =
    next() < 0.3
      ? {
          left: int(0, Math.max(0, target.width - 1)),
          top: int(0, Math.max(0, target.height - 1)),
          width: int(1, target.width),
          height: int(1, target.height),
          feather: pick([0, 0, 2, 3]),
          antiAlias: next() < 0.5,
        }
      : undefined;
  return {
    doc,
    layers,
    active,
    ...(selection ? { selection } : {}),
    mode: forced ?? pick(['current-layer', 'current-and-below', 'all-layers'] as const),
    size: int(1, 9),
    hardness: pick([0, 25, 50, 100]),
    alpha: pick([1, 1, 0.5, 0.75]),
    flow: legacyRenderer ? undefined : pick([100, 30, 60, 100]),
    offset: { x: source.x - points[0]!.x, y: source.y - points[0]!.y },
    points,
  };
};

const imageOf = (px: Uint8ClampedArray, width: number, height: number) =>
  ({ data: new Uint8ClampedArray(px), width, height, colorSpace: 'srgb' }) as unknown as ImageData;

const selectionOf = (model: Scene): CloneStampToolArgs['selection'] => {
  if (!model.selection) return undefined;
  const { pos } = model.layers[model.active]!;
  const { left, top } = model.selection;
  const width = Math.min(model.selection.width, pos.width - left);
  const height = Math.min(model.selection.height, pos.height - top);
  const binary = new Uint8Array(pos.width * pos.height);
  for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) binary[y * pos.width + x] = 1;
  const rasterMask = encodeRasterSelectionMask(binary, pos.width, pos.height, { x: left, y: top, width, height })!;
  return {
    points: [],
    rasterMask: { ...rasterMask, x: left, y: top },
    featherRadius: model.selection.feather,
    antiAlias: model.selection.antiAlias,
  };
};

const argsOf = (model: Scene): CloneStampToolArgs => {
  const { pos } = model.layers[model.active]!;
  const selection = selectionOf(model);
  return {
    ...(selection ? { selection } : {}),
    size: model.size,
    hardness: model.hardness,
    alpha: model.alpha,
    source: { x: 0, y: 0 },
    aligned: false,
    ...(model.flow === undefined ? {} : { flow: model.flow }),
    samplingOffset: model.offset,
    points: model.points.map((point) => ({ x: point.x - pos.x, y: point.y - pos.y })),
    toolName: 'clone-stamp',
    ...(model.mode === 'current-layer' ? {} : { sample: model.mode, layerBounds: { ...pos } }),
  };
};

const paint = (model: Scene, readback?: DocumentSampleReadback) => {
  const { pos, px } = model.layers[model.active]!;
  const sampled = model.mode === 'current-layer' ? null : composite(model.doc, sampledLayers(model));
  const [canvas] = cloneStamp({
    bitmap: bitmapFrom(imageOf(px, pos.width, pos.height)),
    size: { width: pos.width, height: pos.height },
    ...(sampled
      ? {
          documentSample: {
            bitmap: bitmapFrom(imageOf(sampled, model.doc.width, model.doc.height)),
            x: model.doc.x,
            y: model.doc.y,
          },
          ...(readback ? { documentReadback: readback } : {}),
        }
      : {}),
  })(argsOf(model));
  return readPixelSource(canvas)!.data;
};

const solid = (width: number, height: number, colour: number[]) => {
  const px = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) px.set(colour, index * 4);
  return px;
};
const columns = (width: number, height: number, colour: (x: number) => number[]) => {
  const px = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) px.set(colour(x), (y * width + x) * 4);
  return px;
};

const SEEDS = Number(process.env.CLONE_SAMPLE_SEEDS ?? 120);

beforeEach(() => stubPixelOffscreenCanvas());
afterEach(() => vi.unstubAllGlobals());

describe('Clone Stamp Sample against an independent model', () => {
  it.each([
    ['Flow renderer, every mode', undefined, false],
    ['legacy per-dab renderer, every mode', undefined, true],
    ['Current & Below only', 'current-and-below' as Mode, false],
    ['All Layers only', 'all-layers' as Mode, false],
  ])('%s: %s seeded scenes agree byte for byte', (_name, forced, legacy) => {
    const disagreements: string[] = [];
    let painted = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const model = scene(seed, forced, legacy);
      const expected = modelPaint(model);
      const actual = paint(model);
      if (expected.some((value, index) => value !== model.layers[model.active]!.px[index])) painted++;
      if (expected.length !== actual.length || expected.some((value, index) => value !== actual[index])) {
        disagreements.push(`seed ${seed} (${model.mode})`);
      }
    }
    expect(disagreements).toEqual([]);
    // The sweep must be able to see a difference: most scenes change at least one pixel.
    expect(painted).toBeGreaterThan(SEEDS / 3);
  });

  it('is sensitive to the rules it checks: wrong neighbours of each rule change the result in some scenes', () => {
    const tally = { layerAlone: 0, aboveIncluded: 0, belowOnly: 0, hiddenShown: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const model = scene(seed);
      if (model.mode === 'current-layer') continue;
      const truth = modelPaint(model);
      const differs = (other: Scene) => modelPaint(other).some((value, index) => value !== truth[index]);
      if (differs({ ...model, mode: 'current-layer' })) tally.layerAlone++;
      if (model.mode === 'current-and-below' && differs({ ...model, mode: 'all-layers' })) tally.aboveIncluded++;
      if (model.mode === 'all-layers' && differs({ ...model, mode: 'current-and-below' })) tally.belowOnly++;
      if (differs({ ...model, layers: model.layers.map((layer) => ({ ...layer, visible: true })) }))
        tally.hiddenShown++;
    }
    expect(Object.values(tally).every((count) => count > 0)).toBe(true);
  });
});

describe('Clone Stamp Sample, named scenes', () => {
  const RED = [255, 0, 0, 255];
  const BLUE = [0, 0, 255, 255];
  const CLEAR = [0, 0, 0, 0];
  /** One hard 1px dab per point: `size` 1, Opacity 1, Flow 100. */
  const single = (model: Partial<Scene> & Pick<Scene, 'layers' | 'active' | 'mode' | 'points' | 'offset'>): Scene => ({
    doc: { x: 0, y: 0, width: 12, height: 6 },
    size: 1,
    hardness: 100,
    alpha: 1,
    flow: 100,
    ...model,
  });
  const at = (data: Uint8ClampedArray, width: number, x: number, y: number) =>
    Array.from(data.slice((y * width + x) * 4, (y * width + x) * 4 + 4));

  it('a read off the document takes the document edge pixel, not the edge of a smaller active layer', () => {
    // Document column x carries colour (x * 20, 0, 0). The active layer is a small one inside the document.
    const model = single({
      layers: [
        {
          pos: { x: 0, y: 0, width: 12, height: 6 },
          px: columns(12, 6, (x) => [x * 20, 0, 0, 255]),
          opacity: 1,
          visible: true,
        },
        { pos: { x: 6, y: 1, width: 4, height: 3 }, px: solid(4, 3, CLEAR), opacity: 1, visible: true },
      ],
      active: 1,
      mode: 'all-layers',
      // the dab lands on document (7, 2); the source is far to the left of the document: document x -20 -> edge column 0
      points: [{ x: 7, y: 2 }],
      offset: { x: -27, y: 0 },
    });
    expect(at(paint(model), 4, 1, 1)).toEqual([0, 0, 0, 255]);
    // and past the right edge it is the last column
    const right = { ...model, offset: { x: 40, y: 0 } };
    expect(at(paint(right), 4, 1, 1)).toEqual([220, 0, 0, 255]);
    expect(Array.from(paint(model))).toEqual(Array.from(modelPaint(model)));
  });

  it('a transparent source leaves an opaque destination as it was', () => {
    const model = single({
      layers: [
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, CLEAR), opacity: 1, visible: true },
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, BLUE), opacity: 1, visible: true },
      ],
      active: 1,
      mode: 'current-and-below',
      points: [{ x: 3, y: 3 }],
      offset: { x: 2, y: 0 },
    });
    // The active layer is the only opaque thing in a Current & Below composite, so the source is blue here;
    // hiding it leaves a transparent source, and the destination must not be cleared or darkened.
    expect(at(paint(model), 12, 3, 3)).toEqual(BLUE);
    const hiddenSource = { ...model, layers: [model.layers[0]!, { ...model.layers[1]!, visible: false }] };
    expect(at(paint(hiddenSource), 12, 3, 3)).toEqual(BLUE);
  });

  it('a layer above the active one is read by All Layers and ignored by Current & Below', () => {
    const base: Scene = single({
      layers: [
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, RED), opacity: 1, visible: true },
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, CLEAR), opacity: 1, visible: true },
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, BLUE), opacity: 1, visible: true },
      ],
      active: 1,
      mode: 'current-and-below',
      points: [{ x: 5, y: 2 }],
      offset: { x: -3, y: 0 },
    });
    expect(at(paint(base), 12, 5, 2)).toEqual(RED);
    expect(at(paint({ ...base, mode: 'all-layers' }), 12, 5, 2)).toEqual(BLUE);
    expect(at(paint({ ...base, mode: 'current-layer' }), 12, 5, 2)).toEqual(CLEAR);
  });

  it('a document of one layer, and a fully transparent document, clone nothing and throw nothing', () => {
    const only = single({
      layers: [{ pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, CLEAR), opacity: 1, visible: true }],
      active: 0,
      mode: 'all-layers',
      points: [
        { x: 4, y: 2 },
        { x: 6, y: 2 },
      ],
      offset: { x: -3, y: 1 },
    });
    expect(Array.from(paint(only)).every((value) => value === 0)).toBe(true);
    expect(Array.from(paint({ ...only, mode: 'current-and-below' })).every((value) => value === 0)).toBe(true);
  });

  it('with Flow, the destination is recomposited from the layer, not from the composite', () => {
    const model = single({
      flow: 40,
      size: 3,
      alpha: 0.6,
      layers: [
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, RED), opacity: 1, visible: true },
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, [0, 255, 0, 255]), opacity: 1, visible: true },
        { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, BLUE), opacity: 1, visible: true },
      ],
      active: 1,
      mode: 'all-layers',
      points: [
        { x: 3, y: 2 },
        { x: 4, y: 2 },
        { x: 5, y: 2 },
        { x: 6, y: 2 },
      ],
      offset: { x: 0, y: 1 },
    });
    const painted = paint(model);
    expect(Array.from(painted)).toEqual(Array.from(modelPaint(model)));
    // Blue over green at 60% opacity keeps a green share; a destination taken from the composite would not.
    const pixel = at(painted, 12, 4, 2);
    expect(pixel[1]).toBeGreaterThan(0);
    expect(pixel[2]).toBeGreaterThan(0);
    expect(pixel[0]).toBe(0);
  });

  it.each([
    // layer origin x, y, frame origin (both axes), columns and rows from the layer pixel to the composite pixel
    [2.4, 1.4, 0, 2, 1],
    [2.6, 1.6, 0, 3, 2],
    [-2.4, -0.4, 0, -2, 0],
    [-2.6, -1.6, 0, -3, -2],
    [7.6, 6.6, 5, 3, 2],
    [7, 6, 5, 2, 1],
    [-1, -4, 3, -4, -7],
  ])(
    'a layer origin of (%s, %s) in a frame starting at %s is rounded once to the document grid',
    (originX, originY, frame, columnShift, rowShift) => {
      // composite pixel (column, row) is (10 * column, 20 * row, 0); the stroke is one hard pixel at layer pixel (4, 1)
      const width = 24;
      const height = 12;
      const composed = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) composed.set([x * 10, y * 20, 0, 255], (y * width + x) * 4);
      const [canvas] = cloneStamp({
        bitmap: bitmapFrom(imageOf(new Uint8ClampedArray(8 * 4 * 4), 8, 4)),
        size: { width: 8, height: 4 },
        documentSample: { bitmap: bitmapFrom(imageOf(composed, width, height)), x: frame, y: frame },
      })({
        size: 1,
        hardness: 100,
        alpha: 1,
        source: { x: 0, y: 0 },
        aligned: false,
        flow: 100,
        samplingOffset: { x: 0, y: 0 },
        points: [{ x: 4, y: 1 }],
        toolName: 'clone-stamp',
        sample: 'all-layers',
        layerBounds: { x: originX, y: originY, width: 8, height: 4 },
      });
      const painted = Array.from(readPixelSource(canvas)!.data.slice((1 * 8 + 4) * 4, (1 * 8 + 4) * 4 + 4));
      const column = Math.min(Math.max(0, 4 + columnShift), width - 1);
      const row = Math.min(Math.max(0, 1 + rowShift), height - 1);
      expect(painted).toEqual([column * 10, row * 20, 0, 255]);
    }
  );

  it('a selection limits a composite stroke in both renderers, and the sweep sees selections change the result', () => {
    const layers = [
      { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, RED), opacity: 1, visible: true },
      { pos: { x: 0, y: 0, width: 12, height: 6 }, px: solid(12, 6, CLEAR), opacity: 1, visible: true },
    ];
    for (const flow of [undefined, 100]) {
      const model = single({
        layers,
        active: 1,
        mode: 'current-and-below',
        flow,
        size: 12,
        points: [{ x: 6, y: 3 }],
        offset: { x: 0, y: 0 },
        selection: { left: 0, top: 0, width: 6, height: 6, feather: 0, antiAlias: false },
      });
      const data = paint(model);
      expect(at(data, 12, 2, 3)).toEqual(RED);
      expect(at(data, 12, 9, 3)).toEqual(CLEAR);
      expect(Array.from(data)).toEqual(Array.from(modelPaint(model)));
    }
    let changed = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const model = scene(seed);
      if (!model.selection) continue;
      const whole = { ...model, selection: undefined };
      const [limited, free] = [paint(model), paint(whole)];
      if (limited.some((value, index) => value !== free[index])) changed++;
    }
    expect(changed).toBeGreaterThan(0);
  });
});

describe('Clone Stamp Sample, what the processor accepts', () => {
  const layer = () => bitmapFrom(imageOf(new Uint8ClampedArray(4 * 4 * 4).fill(255), 4, 4));
  const base: CloneStampToolArgs = {
    size: 3,
    hardness: 100,
    alpha: 1,
    source: { x: 1, y: 1 },
    aligned: false,
    flow: 100,
    samplingOffset: { x: 1, y: 0 },
    points: [{ x: 2, y: 2 }],
    toolName: 'clone-stamp',
  };

  it.each(['current-and-below', 'all-layers'] as const)(
    '%s fails closed without a composite or without layer bounds',
    (sample) => {
      const sampled = { bitmap: layer(), x: 0, y: 0 };
      const bounds = { x: 0, y: 0, width: 4, height: 4 };
      expect(() =>
        cloneStamp({ bitmap: layer(), size: { width: 4, height: 4 } })({ ...base, sample, layerBounds: bounds })
      ).toThrow(DocumentSampleMissingError);
      expect(() =>
        cloneStamp({ bitmap: layer(), size: { width: 4, height: 4 }, documentSample: sampled })({ ...base, sample })
      ).toThrow(DocumentSampleMissingError);
      expect(() =>
        cloneStamp({ bitmap: layer(), size: { width: 4, height: 4 }, documentSample: sampled })({
          ...base,
          sample,
          layerBounds: bounds,
        })
      ).not.toThrow();
    }
  );

  it.each([
    null,
    '',
    'all',
    'All layers',
    'ALL-LAYERS',
    'all-layers ',
    0,
    1,
    true,
    '__proto__',
    'constructor',
    {},
    [],
    ['all-layers'],
  ])(
    'an unknown sample value %j reads the layer like a record with no sample, and never needs a composite',
    (value) => {
      const stamped = (extra: Record<string, unknown>) =>
        readPixelSource(
          cloneStamp({
            bitmap: bitmapFrom(
              imageOf(
                columns(4, 4, (x) => [x * 60, 9, 9, 255]),
                4,
                4
              )
            ),
            size: { width: 4, height: 4 },
          })({
            ...base,
            ...extra,
          } as CloneStampToolArgs)[0]
        )!.data;
      const without = Array.from(stamped({}));
      expect(Array.from(stamped({ sample: value, layerBounds: { x: 2, y: 2, width: 4, height: 4 } }))).toEqual(without);
    }
  );

  it('reads the composite once for a held stroke, whatever it is shown afterwards, and again for a fresh holder', () => {
    const reads = vi.spyOn(PixelContext.prototype, 'getImageData');
    const documentWide = () => reads.mock.calls.filter(([, , width, height]) => width === 12 && height === 6).length;
    const first = scene(1, 'all-layers');
    const model: Scene = {
      ...first,
      doc: { x: 0, y: 0, width: 12, height: 6 },
      layers: [
        {
          pos: { x: 0, y: 0, width: 12, height: 6 },
          px: columns(12, 6, (x) => [x * 20, 0, 0, 255]),
          opacity: 1,
          visible: true,
        },
        { pos: { x: 3, y: 1, width: 7, height: 4 }, px: new Uint8ClampedArray(7 * 4 * 4), opacity: 1, visible: true },
      ],
      active: 1,
      points: [
        { x: 4, y: 2 },
        { x: 6, y: 2 },
      ],
      offset: { x: -3, y: 0 },
    };
    const held: DocumentSampleReadback = {};
    const once = paint(model, held);
    const afterFirst = documentWide();
    // a different composite handed to later renders of the same stroke is not read: the stroke keeps its start
    const changed = {
      ...model,
      layers: [{ ...model.layers[0]!, px: columns(12, 6, () => [255, 255, 255, 255]) }, model.layers[1]!],
    };
    const again = paint(changed, held);
    expect(documentWide()).toBe(afterFirst);
    expect(Array.from(again)).toEqual(Array.from(once));
    expect(held.pixels).toBeDefined();
    // a fresh holder reads afresh, and so does a render with no holder
    expect(Array.from(paint(changed, {})).some((value, index) => value !== once[index])).toBe(true);
    const withoutHolder = documentWide();
    paint(model);
    paint(model);
    expect(documentWide() - withoutHolder).toBe(2);
    // the holder gets its pixels from a composite read, and Current Layer never reads one
    const own = documentWide();
    paint({ ...model, mode: 'current-layer' }, {});
    expect(documentWide()).toBe(own);
  });
});
