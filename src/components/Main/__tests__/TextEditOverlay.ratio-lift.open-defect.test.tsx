import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextEditOverlay } from '../TextEditOverlay.tsx';
import { TEXT_PADDING } from '../../../util/constants.ts';

/**
 * OPEN DEFECT TRIPWIRE. The wrapped assertions describe the wanted behaviour and FAIL at HEAD, so the
 * cases are marked as expected failures; the day the editor lifts its text in ratio mode as well as for a
 * fixed leading, they pass, vitest reports the flip, and the marker has to be removed.
 *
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

/** Ratio mode, no fixed leading: the first-line shift is negative once `size * (ratio - 1.125) > 10`. */
const CASES: readonly (readonly [fontSize: number, ratio: number])[] = [
  [64, 1.5],
  [20, 2.25],
  [33, 2],
  [200, 1.2],
];

describe('TextEditOverlay in ratio mode: a negative first-line shift (open defect)', () => {
  beforeEach(() => {
    containerOf(200);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.fails.each(CASES)('carries the whole shift for size %s at ratio %s, as the raster draws it', (fontSize, ratio) => {
    h.toolOverlayRef.current = { getContext: () => metricContext() } as unknown as HTMLCanvasElement;
    toolArgs = args({ fontSize, lineHeight: ratio });
    render(<TextEditOverlay />);
    const wanted = (TEXT_PADDING - (fontSize * ratio - INK_PER_EM * fontSize) / 2) * 2;
    expect(wanted).toBeLessThan(0);
    expect(shiftOf(overlay()).net).toBeCloseTo(wanted, 6);
  });

  it('is a real shortfall at HEAD: the editor never asks for a lift while no fixed leading is set', () => {
    h.toolOverlayRef.current = { getContext: () => metricContext() } as unknown as HTMLCanvasElement;
    toolArgs = args({ fontSize: 64, lineHeight: 1.5 });
    render(<TextEditOverlay />);
    expect(overlay().className).toBe('');
    expect(overlay().style.getPropertyValue('--text-lift')).toBe('');
  });
});
