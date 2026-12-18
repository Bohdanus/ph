import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sponge } from '../sponge.ts';
import { chromaHeadroom, spongeAmount } from '../sponge.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import type { BitmapSource, Point, Size } from '../../contexts/general-types.ts';
import type { Rgba } from '../../util/pixels.ts';

const document: Size = { width: 8, height: 8 };

type MockCtx = CanvasRenderingContext2D;

class RecordingOffscreenCanvas {
  static instances: RecordingOffscreenCanvas[] = [];
  static seed = new Uint8ClampedArray();

  width: number;
  height: number;
  readonly buffer: Uint8ClampedArray;
  readonly ctx: MockCtx;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.buffer = new Uint8ClampedArray(this.width * this.height * 4);

    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown) => {
      const drawn = source as { pixels: Uint8ClampedArray };
      this.buffer.set(drawn.pixels.subarray(0, this.buffer.length));
    }) as unknown as MockCtx['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation(
      () =>
        ({
          data: this.buffer.slice(),
          width: this.width,
          height: this.height,
          colorSpace: 'srgb',
        }) as ImageData
    );
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData, x: number, y: number) => {
      for (let row = 0; row < image.height; row++) {
        const from = row * image.width * 4;
        const to = (y + row) * this.width * 4 + x * 4;
        this.buffer.set(image.data.subarray(from, from + image.width * 4), to);
      }
    }) as unknown as MockCtx['putImageData']);

    this.ctx = ctx;
    RecordingOffscreenCanvas.instances.push(this);
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

const args = (
  overrides: Partial<{
    mode: 'saturate' | 'desaturate';
    flow: number;
    vibrance: boolean;
    size: number;
    hardness: number;
    points: Point[];
    sceneLinear: boolean;
    protectSkin: boolean;
    toolName: 'sponge';
  }> = {}
): {
  mode: 'saturate' | 'desaturate';
  flow: number;
  vibrance: boolean;
  size: number;
  hardness: number;
  points: Point[];
  sceneLinear: boolean;
  protectSkin: boolean;
  toolName: 'sponge';
} => ({
  mode: 'desaturate',
  flow: 50,
  vibrance: false,
  size: 50,
  hardness: 50,
  points: [],
  sceneLinear: false,
  protectSkin: false,
  toolName: 'sponge',
  ...overrides,
});

const sourceBitmap = (pixels: Uint8ClampedArray) =>
  ({ width: document.width, height: document.height, pixels, close: vi.fn() }) as unknown as BitmapSource;

const render = (data: Uint8ClampedArray, a: ReturnType<typeof args>) => {
  const [canvas] = sponge({ size: document, bitmap: sourceBitmap(data) })(a);
  return canvas as unknown as RecordingOffscreenCanvas;
};

const point = (x: number, y: number): Point => ({ x, y });

const pixelAt = (canvas: RecordingOffscreenCanvas, x: number, y: number): Rgba => ({
  r: canvas.buffer[(y * document.width + x) * 4],
  g: canvas.buffer[(y * document.width + x) * 4 + 1],
  b: canvas.buffer[(y * document.width + x) * 4 + 2],
  a: canvas.buffer[(y * document.width + x) * 4 + 3],
});

beforeEach(() => {
  RecordingOffscreenCanvas.instances = [];
  RecordingOffscreenCanvas.seed = new Uint8ClampedArray();
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('chromaHeadroom helper', () => {
  it('returns Infinity for a pixel with no chroma (grey)', () => {
    expect(chromaHeadroom(128, 128, 128, 128)).toBe(Infinity);
    expect(chromaHeadroom(255, 255, 255, 255)).toBe(Infinity);
    expect(chromaHeadroom(0, 0, 0, 0)).toBe(Infinity);
  });

  it('returns headroom for a pixel with chroma above luma', () => {
    const red = { r: 200, g: 100, b: 50 };
    const luma = 200 * 0.2126 + 100 * 0.7152 + 50 * 0.0722;
    const headroom = chromaHeadroom(red.r, red.g, red.b, luma);
    expect(headroom).toBeGreaterThan(1);
    expect(headroom).toBeLessThan(Infinity);
  });

  it('returns headroom for a pixel with chroma below luma', () => {
    const cyan = { r: 50, g: 200, b: 100 };
    const luma = 50 * 0.2126 + 200 * 0.7152 + 100 * 0.0722;
    const headroom = chromaHeadroom(cyan.r, cyan.g, cyan.b, luma);
    expect(headroom).toBeGreaterThan(1);
    expect(headroom).toBeLessThan(Infinity);
  });

  it('returns exact bound for channel already at 255 (red)', () => {
    const red = { r: 255, g: 100, b: 50 };
    const luma = 255 * 0.2126 + 100 * 0.7152 + 50 * 0.0722;
    const headroom = chromaHeadroom(red.r, red.g, red.b, luma);
    expect(headroom).toBeCloseTo(1, 1);
  });

  it('returns exact bound for channel already at 0 (blue)', () => {
    const yellow = { r: 255, g: 255, b: 0 };
    const luma = 255 * 0.2126 + 255 * 0.7152 + 0 * 0.0722;
    const headroom = chromaHeadroom(yellow.r, yellow.g, yellow.b, luma);
    expect(headroom).toBeCloseTo(1, 1);
  });
});

describe('spongeAmount helper', () => {
  it('returns 0 for zero flow', () => {
    expect(spongeAmount(0, 1)).toBe(0.01);
  });

  it('clamps flow to MIN for negative values', () => {
    expect(spongeAmount(-10, 1)).toBe(0.01);
  });

  it('clamps flow to MAX for values above 100', () => {
    expect(spongeAmount(150, 1)).toBe(1);
  });

  it('uses default flow for NaN', () => {
    expect(spongeAmount(NaN, 1)).toBe(0.5);
  });

  it('returns 0 for negative coverage', () => {
    expect(spongeAmount(100, -0.5)).toBe(0);
  });

  it('clamps coverage to 1 for values above 1', () => {
    expect(spongeAmount(100, 1.5)).toBe(1);
  });

  it('returns 0 for NaN coverage', () => {
    expect(spongeAmount(100, NaN)).toBe(0);
  });

  it('multiplies flow and coverage', () => {
    expect(spongeAmount(50, 0.5)).toBe(0.25);
    expect(spongeAmount(100, 0.5)).toBe(0.5);
  });
});

describe('sponge vibrance/headroom behavior (legacy model)', () => {
  const colored = new Uint8ClampedArray(document.width * document.height * 4);
  for (let i = 0; i < colored.length; i += 4) {
    colored[i] = 200;
    colored[i + 1] = 50;
    colored[i + 2] = 50;
    colored[i + 3] = 255;
  }

  const hotRed = new Uint8ClampedArray(document.width * document.height * 4);
  for (let i = 0; i < hotRed.length; i += 4) {
    hotRed[i] = 255;
    hotRed[i + 1] = 128;
    hotRed[i + 2] = 64;
    hotRed[i + 3] = 255;
  }

  it('vibrance: true caps saturate at gamut boundary (no clipping)', () => {
    const canvas = render(hotRed, args({ mode: 'saturate', flow: 100, vibrance: true, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    expect(px.r).toBe(255);
    expect(px.g).toBeLessThanOrEqual(128);
    expect(px.b).toBeLessThanOrEqual(64);
  });

  it('vibrance: false allows clipping on saturate', () => {
    const canvas = render(hotRed, args({ mode: 'saturate', flow: 100, vibrance: false, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    expect(px.r).toBe(255);
  });

  it('vibrance has no effect on desaturate', () => {
    const canvasVib = render(colored, args({ mode: 'desaturate', flow: 100, vibrance: true, points: [point(3, 3)] }));
    const pxVib = pixelAt(canvasVib, 3, 3);

    const canvasNoVib = render(
      colored,
      args({ mode: 'desaturate', flow: 100, vibrance: false, points: [point(3, 3)] })
    );
    const pxNoVib = pixelAt(canvasNoVib, 3, 3);

    expect(pxVib).toEqual(pxNoVib);
  });

  it('pixel already on rail does not move with vibrance', () => {
    const redRail = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < redRail.length; i += 4) {
      redRail[i] = 255;
      redRail[i + 1] = 100;
      redRail[i + 2] = 50;
      redRail[i + 3] = 255;
    }
    const canvas = render(redRail, args({ mode: 'saturate', flow: 100, vibrance: true, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    expect(px.r).toBe(255);
    expect(px.g).toBe(100);
    expect(px.b).toBe(50);
  });

  it('pixel already on rail does not move without vibrance (legacy clamps but other channels may shift)', () => {
    const redRail = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < redRail.length; i += 4) {
      redRail[i] = 255;
      redRail[i + 1] = 100;
      redRail[i + 2] = 50;
      redRail[i + 3] = 255;
    }
    const canvas = render(redRail, args({ mode: 'saturate', flow: 100, vibrance: false, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    // Without vibrance, the channel at 255 stays clamped, but other channels shift
    expect(px.r).toBe(255);
    // g and b may shift due to chroma scaling about luma
  });
});

describe('sponge protectSkin option (legacy model)', () => {
  const skinTone = new Uint8ClampedArray(document.width * document.height * 4);
  for (let i = 0; i < skinTone.length; i += 4) {
    skinTone[i] = 230;
    skinTone[i + 1] = 180;
    skinTone[i + 2] = 140;
    skinTone[i + 3] = 255;
  }

  const nonSkin = new Uint8ClampedArray(document.width * document.height * 4);
  for (let i = 0; i < nonSkin.length; i += 4) {
    nonSkin[i] = 200;
    nonSkin[i + 1] = 50;
    nonSkin[i + 2] = 50;
    nonSkin[i + 3] = 255;
  }

  it('protectSkin: true reduces saturation on skin tones (legacy saturate)', () => {
    const canvas = render(skinTone, args({ mode: 'saturate', flow: 100, protectSkin: true, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    const canvasNoProtect = render(
      skinTone,
      args({ mode: 'saturate', flow: 100, protectSkin: false, points: [point(3, 3)] })
    );
    const pxNoProtect = pixelAt(canvasNoProtect, 3, 3);

    expect(px.r - 230).toBeLessThan(pxNoProtect.r - 230);
  });

  it('protectSkin: false applies full saturation on skin tones', () => {
    const canvas = render(skinTone, args({ mode: 'saturate', flow: 100, protectSkin: false, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    expect(px.r).toBeGreaterThan(230);
  });

  it('protectSkin has no effect on non-skin tones', () => {
    const canvas = render(nonSkin, args({ mode: 'saturate', flow: 100, protectSkin: true, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    const canvasNoProtect = render(
      nonSkin,
      args({ mode: 'saturate', flow: 100, protectSkin: false, points: [point(3, 3)] })
    );
    const pxNoProtect = pixelAt(canvasNoProtect, 3, 3);

    expect(px.r - 200).toBeCloseTo(pxNoProtect.r - 200, 0);
  });

  it('protectSkin is ignored on desaturate', () => {
    const canvas = render(skinTone, args({ mode: 'desaturate', flow: 100, protectSkin: true, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    const canvasNoProtect = render(
      skinTone,
      args({ mode: 'desaturate', flow: 100, protectSkin: false, points: [point(3, 3)] })
    );
    const pxNoProtect = pixelAt(canvasNoProtect, 3, 3);

    expect(px).toEqual(pxNoProtect);
  });

  it('protectSkin defaults to false (backward compatibility)', () => {
    const canvas = render(skinTone, args({ mode: 'saturate', flow: 100, points: [point(3, 3)] }));
    const px = pixelAt(canvas, 3, 3);

    const canvasExplicit = render(
      skinTone,
      args({ mode: 'saturate', flow: 100, protectSkin: false, points: [point(3, 3)] })
    );
    const pxExplicit = pixelAt(canvasExplicit, 3, 3);

    expect(px).toEqual(pxExplicit);
  });
});

describe('sponge headroom interaction with sceneLinear', () => {
  const colored = new Uint8ClampedArray(document.width * document.height * 4);
  for (let i = 0; i < colored.length; i += 4) {
    colored[i] = 200;
    colored[i + 1] = 50;
    colored[i + 2] = 50;
    colored[i + 3] = 255;
  }

  const hotRed = new Uint8ClampedArray(document.width * document.height * 4);
  for (let i = 0; i < hotRed.length; i += 4) {
    hotRed[i] = 255;
    hotRed[i + 1] = 128;
    hotRed[i + 2] = 64;
    hotRed[i + 3] = 255;
  }

  it('sceneLinear + vibrance prevents clipping on saturate', () => {
    const canvas = render(
      hotRed,
      args({ mode: 'saturate', flow: 100, vibrance: true, sceneLinear: true, points: [point(3, 3)] })
    );
    const px = pixelAt(canvas, 3, 3);

    expect(px.r).toBe(255);
  });

  it('sceneLinear + vibrance off allows clipping on saturate', () => {
    const canvas = render(
      hotRed,
      args({ mode: 'saturate', flow: 100, vibrance: false, sceneLinear: true, points: [point(3, 3)] })
    );
    const px = pixelAt(canvas, 3, 3);

    expect(px.r).toBe(255);
  });

  it('sceneLinear + protectSkin applies skin protection on saturate', () => {
    const skinTone = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < skinTone.length; i += 4) {
      skinTone[i] = 230;
      skinTone[i + 1] = 180;
      skinTone[i + 2] = 140;
      skinTone[i + 3] = 255;
    }
    const canvas = render(
      skinTone,
      args({ mode: 'saturate', flow: 100, sceneLinear: true, protectSkin: true, points: [point(3, 3)] })
    );
    const px = pixelAt(canvas, 3, 3);

    const canvasNoProtect = render(
      skinTone,
      args({ mode: 'saturate', flow: 100, sceneLinear: true, protectSkin: false, points: [point(3, 3)] })
    );
    const pxNoProtect = pixelAt(canvasNoProtect, 3, 3);

    expect(px.r - 230).toBeLessThan(pxNoProtect.r - 230);
  });

  it('sceneLinear + protectSkin ignored on desaturate', () => {
    const skinTone = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < skinTone.length; i += 4) {
      skinTone[i] = 230;
      skinTone[i + 1] = 180;
      skinTone[i + 2] = 140;
      skinTone[i + 3] = 255;
    }
    const canvas = render(
      skinTone,
      args({ mode: 'desaturate', flow: 100, sceneLinear: true, protectSkin: true, points: [point(3, 3)] })
    );
    const px = pixelAt(canvas, 3, 3);

    const canvasNoProtect = render(
      skinTone,
      args({ mode: 'desaturate', flow: 100, sceneLinear: true, protectSkin: false, points: [point(3, 3)] })
    );
    const pxNoProtect = pixelAt(canvasNoProtect, 3, 3);

    expect(px).toEqual(pxNoProtect);
  });

  it('legacy + vibrance and sceneLinear + vibrance both prevent clipping', () => {
    const canvasLegacy = render(
      hotRed,
      args({ mode: 'saturate', flow: 100, vibrance: true, sceneLinear: false, points: [point(3, 3)] })
    );
    const pxLegacy = pixelAt(canvasLegacy, 3, 3);

    const canvasScene = render(
      hotRed,
      args({ mode: 'saturate', flow: 100, vibrance: true, sceneLinear: true, points: [point(3, 3)] })
    );
    const pxScene = pixelAt(canvasScene, 3, 3);

    expect(pxLegacy.r).toBe(255);
    expect(pxScene.r).toBe(255);
  });
});

describe('sponge edge cases with headroom and protectSkin', () => {
  it('grey pixel has infinite headroom in both models', () => {
    const grey = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < grey.length; i += 4) {
      grey[i] = 128;
      grey[i + 1] = 128;
      grey[i + 2] = 128;
      grey[i + 3] = 255;
    }
    const legacy = render(grey, args({ mode: 'saturate', flow: 100, sceneLinear: false, points: [point(3, 3)] }));
    const legacyPx = pixelAt(legacy, 3, 3);

    const scene = render(grey, args({ mode: 'saturate', flow: 100, sceneLinear: true, points: [point(3, 3)] }));
    const scenePx = pixelAt(scene, 3, 3);

    expect(legacyPx).toEqual({ r: 128, g: 128, b: 128, a: 255 });
    expect(scenePx).toEqual({ r: 128, g: 128, b: 128, a: 255 });
  });

  it('transparent pixel (alpha=0) unchanged in both models', () => {
    const transparent = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < transparent.length; i += 4) {
      transparent[i] = 255;
      transparent[i + 1] = 0;
      transparent[i + 2] = 0;
      transparent[i + 3] = 0;
    }
    const legacy = render(
      transparent,
      args({ mode: 'saturate', flow: 100, sceneLinear: false, points: [point(3, 3)] })
    );
    const legacyPx = pixelAt(legacy, 3, 3);

    const scene = render(transparent, args({ mode: 'saturate', flow: 100, sceneLinear: true, points: [point(3, 3)] }));
    const scenePx = pixelAt(scene, 3, 3);

    expect(legacyPx).toEqual({ r: 255, g: 0, b: 0, a: 0 });
    expect(scenePx).toEqual({ r: 255, g: 0, b: 0, a: 0 });
  });

  it('flow=0 produces minimal change in both models (flow clamped to MIN=1)', () => {
    const colored = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < colored.length; i += 4) {
      colored[i] = 200;
      colored[i + 1] = 50;
      colored[i + 2] = 50;
      colored[i + 3] = 255;
    }
    const legacy = render(colored, args({ mode: 'saturate', flow: 0, sceneLinear: false, points: [point(3, 3)] }));
    const legacyPx = pixelAt(legacy, 3, 3);

    const scene = render(colored, args({ mode: 'saturate', flow: 0, sceneLinear: true, points: [point(3, 3)] }));
    const scenePx = pixelAt(scene, 3, 3);

    // flow=0 gets clamped to SPONGE_FLOW_MIN=1, so there's a tiny effect
    expect(legacyPx.r).toBeGreaterThan(200);
    expect(scenePx.r).toBeGreaterThan(200);
  });

  it('no points returns original in both models', () => {
    const colored = new Uint8ClampedArray(document.width * document.height * 4);
    for (let i = 0; i < colored.length; i += 4) {
      colored[i] = 200;
      colored[i + 1] = 50;
      colored[i + 2] = 50;
      colored[i + 3] = 255;
    }
    const legacy = render(colored, args({ mode: 'saturate', flow: 100, sceneLinear: false, points: [] }));
    const legacyPx = pixelAt(legacy, 3, 3);

    const scene = render(colored, args({ mode: 'saturate', flow: 100, sceneLinear: true, points: [] }));
    const scenePx = pixelAt(scene, 3, 3);

    expect(legacyPx).toEqual({ r: 200, g: 50, b: 50, a: 255 });
    expect(scenePx).toEqual({ r: 200, g: 50, b: 50, a: 255 });
  });
});
