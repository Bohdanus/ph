import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SPONGE_FLOW_DEFAULT, sponge, type SpongeToolArgs } from '../sponge.ts';
import { createPixelCanvasContext } from '../../test/setup.ts';
import { linearRgbToOklab, oklabToOklch, srgb8ToLinear, type LinearRgb } from '../../util/scene-linear-tonal.ts';
import type { BitmapSource, Size } from '../../contexts/general-types.ts';
import type { Rgba } from '../../util/pixels.ts';

const document: Size = { width: 16, height: 16 };

type MockCtx = CanvasRenderingContext2D;

/** Records the pixels a processor writes; a minimal copy of the recorder `sponge.test.ts` uses. */
class RecordingOffscreenCanvas {
  readonly buffer: Uint8ClampedArray;
  readonly ctx: MockCtx;

  width: number;
  height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.buffer = new Uint8ClampedArray(width * height * 4);
    const ctx = createPixelCanvasContext(this);
    vi.mocked(ctx.drawImage).mockImplementation(((source: unknown) => {
      this.buffer.set((source as { pixels: Uint8ClampedArray }).pixels.subarray(0, this.buffer.length));
    }) as unknown as MockCtx['drawImage']);
    vi.mocked(ctx.getImageData).mockImplementation(
      () => ({ data: this.buffer.slice(), width, height, colorSpace: 'srgb' }) as ImageData
    );
    vi.mocked(ctx.putImageData).mockImplementation(((image: ImageData) => {
      this.buffer.set(image.data.subarray(0, this.buffer.length));
    }) as unknown as MockCtx['putImageData']);
    this.ctx = ctx;
  }

  getContext(): MockCtx {
    return this.ctx;
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const fill = (colour: [number, number, number, number?]): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(document.width * document.height * 4);
  const [r, g, b, a = 255] = colour;
  for (let i = 0; i < data.length; i += 4) data.set([r, g, b, a], i);
  return data;
};

const args = (overrides: Partial<SpongeToolArgs> = {}): SpongeToolArgs => ({
  flow: SPONGE_FLOW_DEFAULT,
  mode: 'saturate',
  vibrance: false,
  toolName: 'sponge',
  size: 6,
  hardness: 0,
  points: [{ x: 8, y: 8 }],
  ...overrides,
});

const render = (data: Uint8ClampedArray, a: SpongeToolArgs): Uint8ClampedArray => {
  const bitmap = { width: document.width, height: document.height, pixels: data, close: vi.fn() };
  const [canvas] = sponge({ size: document, bitmap: bitmap as unknown as BitmapSource })(a);
  return (canvas as unknown as RecordingOffscreenCanvas).buffer;
};

const pixelAt = (data: Uint8ClampedArray, x: number, y: number): Rgba => {
  const o = (y * document.width + x) * 4;
  return { r: data[o]!, g: data[o + 1]!, b: data[o + 2]!, a: data[o + 3]! };
};

const toLinear = (p: Rgba): LinearRgb => ({ r: srgb8ToLinear(p.r), g: srgb8ToLinear(p.g), b: srgb8ToLinear(p.b) });
const lab = (p: Rgba) => linearRgbToOklab(toLinear(p));
const chroma = (p: Rgba) => oklabToOklch(lab(p)).C;

const skin: [number, number, number] = [0xc2, 0x96, 0x82];

describe('sponge sceneLinear: off is the legacy arithmetic', () => {
  it.each(['saturate', 'desaturate'] as const)('%s: a missing field and false are byte-identical', (mode) => {
    const source = fill(skin);
    const missing = render(source, args({ mode, flow: 80 }));
    const off = render(source, args({ mode, flow: 80, sceneLinear: false }));
    expect(Array.from(off)).toEqual(Array.from(missing));
  });

  it('only the literal true opts in: truthy look-alikes stay on the legacy arithmetic', () => {
    const legacy = render(fill(skin), args({ flow: 80 }));
    for (const lookalike of ['true', 1, {}, []]) {
      const out = render(fill(skin), args({ flow: 80, sceneLinear: lookalike as unknown as boolean }));
      expect(Array.from(out)).toEqual(Array.from(legacy));
    }
  });

  it('pins the legacy arithmetic to its recorded values, so replaying an old document cannot move', () => {
    // Recorded from main (a9274cef0) before the option existed: skin patch, Flow 80, hardness 0, tip centre.
    expect(pixelAt(render(fill(skin), args({ mode: 'saturate', flow: 80 })), 8, 8)).toEqual({
      r: 223,
      g: 144,
      b: 108,
      a: 255,
    });
    expect(pixelAt(render(fill(skin), args({ mode: 'desaturate', flow: 80 })), 8, 8)).toEqual({
      r: 165,
      g: 156,
      b: 152,
      a: 255,
    });
  });
});

describe('sponge sceneLinear: on', () => {
  const on = (overrides: Partial<SpongeToolArgs> = {}) => args({ sceneLinear: true, ...overrides });

  it('changes the stroke relative to the legacy path', () => {
    expect(Array.from(render(fill(skin), on({ flow: 80 })))).not.toEqual(
      Array.from(render(fill(skin), args({ flow: 80 })))
    );
  });

  it('saturate raises chroma and desaturate lowers it, holding hue and lightness', () => {
    const before = lab({ r: skin[0], g: skin[1], b: skin[2], a: 255 });
    const up = pixelAt(render(fill(skin), on({ mode: 'saturate', flow: 100 })), 8, 8);
    const down = pixelAt(render(fill(skin), on({ mode: 'desaturate', flow: 100 })), 8, 8);
    const hue0 = oklabToOklch(before).h;
    expect(chroma(up)).toBeGreaterThan(oklabToOklch(before).C);
    expect(chroma(down)).toBeLessThan(oklabToOklch(before).C);
    // 8-bit rounding moves hue by a fraction of a degree at most on a colour this chromatic.
    expect(Math.abs(oklabToOklch(lab(up)).h - hue0)).toBeLessThan(1.5);
    expect(Math.abs(lab(up).L - before.L)).toBeLessThan(0.01);
    expect(Math.abs(lab(down).L - before.L)).toBeLessThan(0.01);
  });

  it('Vibrance is the no-clipping guard: it is not a skin curve and never adds chroma over plain Saturate', () => {
    // Adobe: "Select the Vibrance option to minimize clipping for fully saturated or desaturated
    // colors". A colour close to a rail is where plain Saturate clamps a channel and Vibrance stops.
    const darkBlue: [number, number, number] = [2, 32, 96];
    const near = { r: darkBlue[0], g: darkBlue[1], b: darkBlue[2], a: 255 };
    const plain = pixelAt(render(fill(darkBlue), on({ vibrance: false, flow: 100 })), 8, 8);
    const guarded = pixelAt(render(fill(darkBlue), on({ vibrance: true, flow: 100 })), 8, 8);
    expect(chroma(plain)).toBeGreaterThan(chroma(near) * 1.25);
    expect(chroma(guarded)).toBeLessThan(chroma(near) * 1.1);
    expect(chroma(guarded)).toBeLessThanOrEqual(chroma(plain));

    // Away from a rail the guard does not bind, so the two agree byte for byte.
    const midBlue: [number, number, number] = [96, 120, 168];
    expect(Array.from(render(fill(midBlue), on({ vibrance: true, flow: 40 })))).toEqual(
      Array.from(render(fill(midBlue), on({ vibrance: false, flow: 40 })))
    );
  });

  it('vibrance only changes Saturate: Desaturate with it on or off is byte-identical', () => {
    const a = render(fill(skin), on({ mode: 'desaturate', vibrance: true, flow: 70 }));
    const b = render(fill(skin), on({ mode: 'desaturate', vibrance: false, flow: 70 }));
    expect(Array.from(a)).toEqual(Array.from(b));

    // The blue primary at a mild Flow is where Desaturate can brush the gamut edge.
    for (const flow of [5, 12, 30]) {
      const withGuard = render(fill([0, 0, 255]), on({ mode: 'desaturate', vibrance: true, flow }));
      const without = render(fill([0, 0, 255]), on({ mode: 'desaturate', vibrance: false, flow }));
      expect(Array.from(withGuard), `flow ${flow}`).toEqual(Array.from(without));
    }
  });

  it('never writes alpha and leaves transparent and untouched pixels byte-identical', () => {
    const half = render(fill([200, 80, 60, 128]), on({ flow: 100 }));
    expect(pixelAt(half, 8, 8).a).toBe(128);
    const clear = fill([200, 80, 60, 0]);
    expect(Array.from(render(clear, on({ flow: 100 })))).toEqual(Array.from(clear));
    const source = fill(skin);
    const out = render(source, on({ flow: 100, size: 4 }));
    expect(pixelAt(out, 0, 0)).toEqual(pixelAt(source, 0, 0));
    expect(pixelAt(out, 15, 15)).toEqual(pixelAt(source, 15, 15));
  });

  it('greys are untouched in both modes', () => {
    const grey = fill([120, 120, 120]);
    for (const mode of ['saturate', 'desaturate'] as const) {
      expect(Array.from(render(grey, on({ mode, flow: 100 })))).toEqual(Array.from(grey));
    }
  });

  it('Flow scales the effect monotonically and a non-finite Flow falls back to the default', () => {
    const at = (flow: number) => chroma(pixelAt(render(fill(skin), on({ flow })), 8, 8));
    expect(at(10)).toBeLessThan(at(50));
    expect(at(50)).toBeLessThan(at(100));
    expect(Array.from(render(fill(skin), on({ flow: NaN })))).toEqual(
      Array.from(render(fill(skin), on({ flow: SPONGE_FLOW_DEFAULT })))
    );
  });

  it('Flow never makes a dark, near-rail colour LESS saturated, and shadows keep their hue', () => {
    // A fixed linear-light clip tolerance used to turn this into a cliff: Flow 40 saturated the
    // dark blue and Flow 45 handed most of it back, and the dark brown's hue rotated by 28 degrees.
    const darkBlue: [number, number, number] = [2, 32, 96];
    const darkBrown: [number, number, number] = [16, 8, 0];
    for (const mode of [false, true]) {
      let prev = chroma({ r: darkBlue[0], g: darkBlue[1], b: darkBlue[2], a: 255 });
      for (let flow = 5; flow <= 100; flow += 5) {
        const out = pixelAt(render(fill(darkBlue), on({ flow, vibrance: mode })), 8, 8);
        expect(chroma(out), `vibrance ${mode} flow ${flow}`).toBeGreaterThanOrEqual(prev - 2e-3);
        prev = chroma(out);
      }
    }
    const before = oklabToOklch(lab({ r: darkBrown[0], g: darkBrown[1], b: darkBrown[2], a: 255 }));
    const after = oklabToOklch(lab(pixelAt(render(fill(darkBrown), on({ flow: 100 })), 8, 8)));
    const drift = Math.abs(((after.h - before.h + 540) % 360) - 180);
    // 8-bit rounding of a pixel this dark is itself a few degrees, so the bound is the clip's plus that.
    expect(drift).toBeLessThan(12);
  });

  it('is continuous in the stroke coverage at gamut corners: no jumps, direction preserved', () => {
    // Pure primaries sit ON the gamut boundary. Saturate must not jump (the module's clip once
    // moved a pure blue by 0.216) and desaturate must only ever lower chroma. Soft edge (hardness 0)
    // gives a ramp of coverage along the row through the tip centre.
    const corners: [number, number, number][] = [
      [0, 0, 255],
      [255, 0, 0],
      [0, 255, 0],
    ];
    for (const colour of corners) {
      const base = chroma({ r: colour[0], g: colour[1], b: colour[2], a: 255 });
      for (const mode of ['saturate', 'desaturate'] as const) {
        const out = render(fill(colour), on({ mode, flow: 100, size: 14, hardness: 0 }));
        let previous = base;
        let maxStep = 0;
        let prevColour: Rgba = { r: colour[0], g: colour[1], b: colour[2], a: 255 };
        for (let x = 15; x >= 8; x--) {
          const px = pixelAt(out, x, 8);
          const c = chroma(px);
          if (mode === 'desaturate') expect(c).toBeLessThanOrEqual(base + 1e-3);
          else expect(c).toBeGreaterThanOrEqual(base - 0.03);
          // Adjacent pixels differ by a bounded step along the coverage ramp (no cliff).
          expect(Math.abs(c - previous)).toBeLessThan(0.08);
          maxStep = Math.max(
            maxStep,
            Math.abs(px.r - prevColour.r) + Math.abs(px.g - prevColour.g) + Math.abs(px.b - prevColour.b)
          );
          previous = c;
          prevColour = px;
        }
        // A cliff would put (nearly) the whole ramp in one step; a smooth falloff spreads it.
        const total =
          Math.abs(prevColour.r - colour[0]) + Math.abs(prevColour.g - colour[1]) + Math.abs(prevColour.b - colour[2]);
        if (total > 0) expect(maxStep).toBeLessThan(0.5 * total);
      }
    }
  });

  it('has a negative control: the same primaries do move under Desaturate at full coverage', () => {
    const out = pixelAt(
      render(fill([0, 0, 255]), on({ mode: 'desaturate', flow: 100, size: 14, hardness: 100 })),
      8,
      8
    );
    expect(chroma(out)).toBeLessThan(chroma({ r: 0, g: 0, b: 255, a: 255 }) * 0.2);
  });
});

// Owner request (13 Dec 2026): skin-tone protection is an option the user can switch on. Off is today's behaviour exactly.
describe('sponge protectSkin: opt-in, Saturate only, both models', () => {
  const blue: [number, number, number] = [0x3c, 0x5a, 0xc8];
  const models = [
    ['legacy sRGB scale', {}],
    ['scene-linear', { sceneLinear: true }],
  ] as const;

  describe.each(models)('%s', (_name, model) => {
    it('a missing field and false are byte-identical, and only the literal true opts in', () => {
      const missing = render(fill(skin), args({ ...model, flow: 80 }));
      expect(Array.from(render(fill(skin), args({ ...model, flow: 80, protectSkin: false })))).toEqual(
        Array.from(missing)
      );
      for (const lookalike of ['true', 1, {}, []]) {
        const out = render(fill(skin), args({ ...model, flow: 80, protectSkin: lookalike as unknown as boolean }));
        expect(Array.from(out)).toEqual(Array.from(missing));
      }
    });

    it('Saturate on skin adds clearly less chroma with it on, but still saturates', () => {
      const before = chroma({ r: skin[0], g: skin[1], b: skin[2], a: 255 });
      const plain = chroma(pixelAt(render(fill(skin), args({ ...model, flow: 80 })), 8, 8));
      const guarded = chroma(pixelAt(render(fill(skin), args({ ...model, flow: 80, protectSkin: true })), 8, 8));
      expect(plain).toBeGreaterThan(before);
      expect(guarded).toBeGreaterThan(before);
      expect(guarded - before).toBeLessThan((plain - before) * 0.8);
    });

    it('a colour far from the skin hue is untouched by the option', () => {
      const plain = render(fill(blue), args({ ...model, flow: 80 }));
      const guarded = render(fill(blue), args({ ...model, flow: 80, protectSkin: true }));
      expect(Array.from(guarded)).toEqual(Array.from(plain));
      expect(Array.from(plain)).not.toEqual(Array.from(fill(blue)));
    });

    it('Desaturate ignores the option', () => {
      const plain = render(fill(skin), args({ ...model, mode: 'desaturate', flow: 80 }));
      const guarded = render(fill(skin), args({ ...model, mode: 'desaturate', flow: 80, protectSkin: true }));
      expect(Array.from(guarded)).toEqual(Array.from(plain));
    });

    it('is a pure function of its args, so a replay reproduces the stroke', () => {
      const once = render(fill(skin), args({ ...model, flow: 60, protectSkin: true }));
      const again = render(fill(skin), args({ ...model, flow: 60, protectSkin: true }));
      expect(Array.from(again)).toEqual(Array.from(once));
    });

    it('composes with Vibrance: never more chroma than Vibrance alone, for skin and for a pale colour', () => {
      for (const colour of [skin, [250, 180, 150] as [number, number, number]]) {
        const guardOnly = chroma(pixelAt(render(fill(colour), args({ ...model, vibrance: true, flow: 100 })), 8, 8));
        const both = chroma(
          pixelAt(render(fill(colour), args({ ...model, vibrance: true, protectSkin: true, flow: 100 })), 8, 8)
        );
        expect(both).toBeLessThanOrEqual(guardOnly + 1e-9);
      }
    });

    it('leaves greys, near-greys and fully transparent pixels exactly as without the option', () => {
      for (const colour of [
        [128, 128, 128, 255],
        [128, 129, 128, 255],
        [0, 0, 0, 255],
        [255, 255, 255, 255],
        [194, 150, 130, 0],
      ] as [number, number, number, number][]) {
        const plain = render(fill(colour), args({ ...model, flow: 100 }));
        const guarded = render(fill(colour), args({ ...model, flow: 100, protectSkin: true }));
        expect(Array.from(guarded)).toEqual(Array.from(plain));
        expect(Array.from(guarded).every((byte) => Number.isFinite(byte))).toBe(true);
      }
    });
  });
});

describe('sponge protectSkin: recorded values', () => {
  // Recorded 13 Dec 2026 from the implementation as landed: skin patch, Saturate, Flow 80, hardness 0, tip centre.
  // A stroke saved with protectSkin true replays through these constants (SKIN_HUE_CENTER_DEG, SKIN_HUE_SIGMA_DEG and the
  // 0.65 floor of skinProtection), so changing any of them changes recorded history and must bump the processor version.
  it('pins the skin patch in both models', () => {
    expect(pixelAt(render(fill(skin), args({ flow: 80, protectSkin: true })), 8, 8)).toEqual({
      r: 204,
      g: 148,
      b: 122,
      a: 255,
    });
    expect(pixelAt(render(fill(skin), args({ flow: 80, protectSkin: true, sceneLinear: true })), 8, 8)).toEqual({
      r: 202,
      g: 146,
      b: 121,
      a: 255,
    });
  });
});
