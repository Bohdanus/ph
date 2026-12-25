import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextEditOverlay } from '../TextEditOverlay.tsx';
import { TEXT_PADDING } from '../../../util/constants.ts';

/**
 * The in-place editor's vertical numbers against an independent model.
 *
 * What CSS does with the numbers: the first baseline of a block whose `line-height` is `step` sits
 * `(step - ink) / 2 + ascent` below the content box's top. The raster draws it `TEXT_PADDING + ascent`
 * below the box's top. So the content box has to start `TEXT_PADDING - (step - ink) / 2` below the box's
 * top, in document px, times the workspace scale. When that is negative CSS cannot express it as a
 * padding, and the editor must carry the negative part another way.
 *
 * jsdom has no layout, so this checks the numbers the editor computes, not where a browser puts the ink.
 */

type Rect = { x1: number; y1: number; x2: number; y2: number };
type TextArgs = {
  align: 'left';
  bold: boolean;
  color: string;
  fontFamily: string;
  fontSize: number;
  italic: boolean;
  lineHeight: number;
  leading?: number;
  text: string;
  rect: Rect;
  toolName: 'text';
};

const h = vi.hoisted(() => ({
  totalSize: { width: 100, height: 100 },
  containerRef: { current: null as HTMLDivElement | null },
  toolOverlayRef: { current: null as HTMLCanvasElement | null },
}));
let toolArgs: TextArgs;

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      get containerRef() {
        return h.containerRef;
      },
      get toolOverlayRef() {
        return h.toolOverlayRef;
      },
      get totalSize() {
        return h.totalSize;
      },
      toolName: 'text',
      layers: {},
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    get toolArgs() {
      return toolArgs;
    },
    setToolArgs: vi.fn(),
    textEditFocusRequest: null,
    consumeTextEditFocusRequest: vi.fn(),
  }),
}));
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ commitDirtyTool: vi.fn() }) }));
vi.mock('../../../util/rect.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../util/rect.ts')>('../../../util/rect.ts');
  return { ...actual, calculateNewRect: vi.fn(() => null) };
});

/** A container of `px` CSS px wide and tall; the document is 100 px square, so the scale is `px / 100`. */
const containerOf = (px: number) => {
  const el = document.createElement('div');
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    width: px,
    height: px,
    left: 0,
    top: 0,
    right: px,
    bottom: px,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  Object.defineProperties(el, {
    clientLeft: { configurable: true, value: 0 },
    clientTop: { configurable: true, value: 0 },
    clientWidth: { configurable: true, value: px },
    clientHeight: { configurable: true, value: px },
    offsetWidth: { configurable: true, value: px },
    offsetHeight: { configurable: true, value: px },
  });
  h.containerRef.current = el;
};

/** A measuring context whose ascent and descent follow the type size the editor styled it with. */
const metricContext = () => {
  const ctx = {
    font: '10px sans-serif',
    save: vi.fn(),
    restore: vi.fn(),
    measureText: () => {
      const px = Number.parseFloat(/(\d+(?:\.\d+)?)px/.exec(ctx.font)?.[1] ?? '10');
      return { width: 0, fontBoundingBoxAscent: 0.90625 * px, fontBoundingBoxDescent: 0.21875 * px };
    },
  };
  return ctx;
};
const INK_PER_EM = 0.90625 + 0.21875;

const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const pick = <T,>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const overlay = () => screen.getByTestId('text-edit-overlay') as HTMLDivElement;
const args = (over: Partial<TextArgs>): TextArgs => ({
  align: 'left',
  bold: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 16,
  italic: false,
  lineHeight: 1.2,
  text: 'Lorem ipsum\nsecond line',
  rect: { x1: 10, y1: 20, x2: 60, y2: 70 },
  toolName: 'text',
  ...over,
});

/** What the overlay carries, as one signed shift of the first line, in CSS px. */
const shiftOf = (el: HTMLElement) => {
  const padding = Number.parseFloat(el.style.paddingTop || '0');
  const lift = Number.parseFloat(el.style.getPropertyValue('--text-lift') || '0');
  // The three classes make the block: it has to be generated, be a block, and carry the negative margin.
  const hasBlock = ['before:block', "before:content-['']", 'before:mb-[var(--text-lift)]'].every((token) =>
    el.className.split(/\s+/).includes(token)
  );
  return { padding, lift, net: padding + lift, hasBlock };
};

const SIZES = [8, 12, 16, 20, 33, 64, 200];
const RATIOS = [0.5, 1, 1.2, 2.25];
const SCALES = [0.25, 0.5, 1, 2, 4, 8];

describe('TextEditOverlay fixed leading: the editor against the line-step model', () => {
  beforeEach(() => {
    containerOf(200);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('puts a fixed leading on the line height and splits the first-line shift into padding and a lift (240 seeded cases)', () => {
    const rand = mulberry32(1319);
    let lifted = 0;
    let padded = 0;
    for (let n = 0; n < 240; n += 1) {
      const fontSize = pick(rand, SIZES);
      const ratio = pick(rand, RATIOS);
      const scale = pick(rand, SCALES);
      const dpr = pick(rand, [1, 2]);
      const leading = pick(rand, [1, 0.5 * fontSize, fontSize, 1.2 * fontSize, 2 * fontSize, 5 * fontSize, 4999.99]);
      vi.stubGlobal('devicePixelRatio', dpr);
      containerOf(100 * scale);
      h.toolOverlayRef.current = { getContext: () => metricContext() } as unknown as HTMLCanvasElement;
      toolArgs = args({ fontSize, lineHeight: ratio, leading });

      const { unmount } = render(<TextEditOverlay />);
      const el = overlay();
      const label = JSON.stringify({ fontSize, ratio, scale, dpr, leading });

      const wanted = (TEXT_PADDING - (leading - INK_PER_EM * fontSize) / 2) * scale;
      const got = shiftOf(el);
      expect(Number.parseFloat(el.style.lineHeight), label).toBeCloseTo(leading * scale, 6);
      expect(got.net, label).toBeCloseTo(wanted, 6);
      if (wanted < 0) {
        lifted += 1;
        expect(got.padding, label).toBe(0);
        expect(got.lift, label).toBeCloseTo(wanted, 6);
        expect(got.hasBlock, label).toBe(true);
      } else {
        padded += 1;
        expect(got.padding, label).toBeCloseTo(wanted, 6);
        expect(el.style.getPropertyValue('--text-lift'), label).toBe('');
        expect(got.hasBlock, label).toBe(false);
      }
      // The box the lift lives in does not move or change size with the leading.
      expect(el.style.top, label).toBe(`${20 * scale}px`);
      expect(el.style.height, label).toBe(`${50 * scale}px`);
      unmount();
    }
    // Both arms were exercised.
    expect(lifted).toBeGreaterThan(20);
    expect(padded).toBeGreaterThan(20);
  });

  it('lifts by a fraction of a pixel as well, and pads when the shift is a fraction above zero', () => {
    // 20px type carries 22.5 of ink: a 33.5 step asks for 5 - 5.5 = -0.5 document px, a 31.5 step for +0.5.
    for (const [leading, wanted] of [
      [33.5, -0.5],
      [34, -0.75],
      [31.5, 0.5],
      [32.5, 0],
    ] as const) {
      containerOf(100);
      h.toolOverlayRef.current = { getContext: () => metricContext() } as unknown as HTMLCanvasElement;
      toolArgs = args({ fontSize: 20, lineHeight: 1.2, leading });
      const { unmount } = render(<TextEditOverlay />);
      const got = shiftOf(overlay());

      expect(got.net, String(leading)).toBeCloseTo(wanted, 9);
      expect(got.hasBlock, String(leading)).toBe(wanted < 0);
      expect(got.padding, String(leading)).toBeCloseTo(Math.max(0, wanted), 9);
      unmount();
    }
  });

  it('draws the line step from the ratio while no leading is set, and ignores the ratio while one is', () => {
    h.toolOverlayRef.current = { getContext: () => metricContext() } as unknown as HTMLCanvasElement;
    toolArgs = args({ fontSize: 20, lineHeight: 1.5 });
    const first = render(<TextEditOverlay />);
    expect(overlay().style.lineHeight).toBe('60px');
    first.unmount();

    toolArgs = args({ fontSize: 20, lineHeight: 1.5, leading: 17 });
    const second = render(<TextEditOverlay />);
    expect(overlay().style.lineHeight).toBe('34px');
    second.unmount();

    toolArgs = args({ fontSize: 20, lineHeight: 0.5, leading: 17 });
    render(<TextEditOverlay />);
    expect(overlay().style.lineHeight).toBe('34px');
  });

  it('does not lift when the leading is not usable and the record has no fixed leading', () => {
    h.toolOverlayRef.current = { getContext: () => metricContext() } as unknown as HTMLCanvasElement;
    toolArgs = args({ fontSize: 20, lineHeight: 1.5, leading: Number.NaN });
    render(<TextEditOverlay />);
    expect(overlay().className).toBe('');
    expect(overlay().style.getPropertyValue('--text-lift')).toBe('');
    expect(overlay().style.lineHeight).toBe('60px');
  });
});
