import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeShapeStrokeEnvelope } from '../shape-stroke-envelope.ts';

/**
 * The probe's pixel census, with the renderer replaced by ports that paint chosen pixels. The real rasterisation
 * is qualified in the browser spec; here each count must notice the defect it is named for.
 */
const BOUNDS = { x: -30, y: 0, width: 80, height: 60 };
const ORIGIN = -100;

/** A pixel in document units, painted into the reference and, unless overridden, into the processor output. */
const INK = { x: -10, y: 20 };

const ports = vi.hoisted(() => ({
  reference: [] as { x: number; y: number }[],
  /** Added to the first byte of the processor's copy of the ink. */
  drift: 0,
  /** Added to the ink when the reference renderer draws on a canvas smaller than the oversized one. */
  cropShade: 0,
  extraWidth: 0,
  returnsCanvas: true,
  canvases: [] as { width: number; height: number }[],
}));

class FakeCanvas {
  width: number;
  height: number;
  private readonly pixels = new Map<number, number>();

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    ports.canvases.push(this);
  }

  paint(x: number, y: number, value: number) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    this.pixels.set((y * this.width + x) * 4, value);
  }

  getContext() {
    return {
      canvas: this,
      scale: 1,
      left: 0,
      top: 0,
      setTransform(scale: number, _b: number, _c: number, _d: number, left: number, top: number) {
        Object.assign(this, { scale, left, top });
      },
      getImageData: () => {
        const data = new Uint8ClampedArray(this.width * this.height * 4);
        for (const [index, value] of this.pixels) data.fill(value, index, index + 4);
        return { data };
      },
    };
  }
}

vi.mock('../../../src/tools/shape.ts', () => ({
  shapeGeometryBounds: () => BOUNDS,
  setShapeCtx: () => {},
  drawShape: (ctx: { canvas: FakeCanvas; scale: number; left: number; top: number }) => {
    const shade = ctx.canvas.width < 240 * ctx.scale ? ports.cropShade : 0;
    for (const { x, y } of ports.reference) {
      ctx.canvas.paint(x * ctx.scale + ctx.left, y * ctx.scale + ctx.top, 200 + shade);
    }
  },
  shape:
    ({ size, backingScale }: { size: typeof BOUNDS; backingScale: number }) =>
    () => {
      if (!ports.returnsCanvas) return [{}];
      const canvas = new FakeCanvas(size.width * backingScale + ports.extraWidth, size.height * backingScale);
      canvas.paint((INK.x - size.x) * backingScale, (INK.y - size.y) * backingScale, 200 + ports.drift);
      return [canvas];
    },
}));

beforeEach(() => {
  Object.assign(ports, { reference: [INK], drift: 0, cropShade: 0, extraWidth: 0, returnsCanvas: true, canvases: [] });
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
});

afterEach(() => vi.unstubAllGlobals());

describe('shape stroke envelope probe', () => {
  it('reports sixteen clean cases when the processor reproduces the reference', () => {
    const results = probeShapeStrokeEnvelope();

    expect(results).toHaveLength(16);
    expect(new Set(results.map(({ name, scale }) => `${name} at ${scale}x`)).size).toBe(16);
    for (const result of results) {
      expect(result).toMatchObject({
        referenceInk: 1,
        outsideInk: 0,
        edgeInk: 0,
        mismatchedBytes: 0,
        supportLost: 0,
        supportGained: 0,
        maxChannelDelta: 0,
        maxAlphaDelta: 0,
        localDrift: 0,
        cropDrift: 0,
        fitsReference: true,
        correctSize: true,
      });
    }
  });

  it('counts reference ink that the processor bounds leave out', () => {
    ports.reference = [INK, { x: BOUNDS.x - 1, y: 20 }];

    for (const result of probeShapeStrokeEnvelope()) {
      expect(result).toMatchObject({ referenceInk: 2, outsideInk: 1, edgeInk: 0, mismatchedBytes: 0 });
    }
  });

  it('counts ink on the edge of the oversized reference', () => {
    ports.reference = [INK, { x: ORIGIN, y: 20 }];

    for (const result of probeShapeStrokeEnvelope()) expect(result).toMatchObject({ outsideInk: 1, edgeInk: 1 });
  });

  it('counts every byte that differs inside the bounds', () => {
    ports.drift = 1;

    for (const result of probeShapeStrokeEnvelope()) {
      expect(result).toMatchObject({
        mismatchedBytes: 4,
        maxChannelDelta: 1,
        maxAlphaDelta: 1,
        supportLost: 0,
        supportGained: 0,
      });
    }
  });

  it('tells vanished and new coverage apart from a shade change', () => {
    ports.reference = [{ x: INK.x + 1, y: INK.y }];

    for (const result of probeShapeStrokeEnvelope()) {
      expect(result).toMatchObject({ supportLost: 1, supportGained: 1, maxChannelDelta: 200, maxAlphaDelta: 200 });
    }
  });

  it('attributes a difference to the rebased coordinates or to the smaller canvas', () => {
    ports.drift = 1;
    for (const result of probeShapeStrokeEnvelope()) expect(result).toMatchObject({ localDrift: 4, cropDrift: 0 });

    ports.drift = 1;
    ports.cropShade = 1;
    for (const result of probeShapeStrokeEnvelope()) {
      expect(result).toMatchObject({ mismatchedBytes: 4, localDrift: 0, cropDrift: 4 });
    }
  });

  it('notices a processor canvas of the wrong size', () => {
    ports.extraWidth = 1;

    for (const result of probeShapeStrokeEnvelope()) expect(result.correctSize).toBe(false);
  });

  it('releases every canvas, including when the processor output is not a canvas', () => {
    probeShapeStrokeEnvelope();
    expect(ports.canvases).toHaveLength(48);
    expect(ports.canvases.every(({ width, height }) => width === 0 && height === 0)).toBe(true);

    ports.canvases = [];
    ports.returnsCanvas = false;
    expect(() => probeShapeStrokeEnvelope()).toThrow('must return a canvas');
    expect(ports.canvases).toHaveLength(1);
    expect(ports.canvases[0]).toMatchObject({ width: 0, height: 0 });
  });
});
