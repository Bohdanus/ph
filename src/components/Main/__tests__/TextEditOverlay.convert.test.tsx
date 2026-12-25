// The overlay's own re-seed rule when a draft changes KIND (Convert to Point / Paragraph Text): the element is
// refocused and the caret follows the text through the conversion instead of the whole text being selected, which
// is what an ordinary re-seed does. Same doubles as TextEditOverlay.test.tsx; the caret cache is synced the way the
// browser syncs it, with a selectionchange.
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextEditOverlay } from '../TextEditOverlay.tsx';
import { calculateNewRect } from '../../../util/rect.ts';

type Rect = { x1: number; y1: number; x2: number; y2: number };

type TextArgs = {
  align: 'left' | 'center' | 'right';
  bold: boolean;
  color: string;
  fontFamily: string;
  fontSize: number;
  italic: boolean;
  lineHeight: number;
  text?: string;
  rect: Rect | null;
  toolName: 'text';
  angle?: number;
  editingLayerId?: string;
  allCaps?: boolean;
  smallCaps?: boolean;
};

const RECT: Rect = { x1: 10, y1: 20, x2: 60, y2: 70 };
const SENTINEL_RECT: Rect = { x1: 1, y1: 2, x2: 3, y2: 4 };

const h = vi.hoisted(() => ({
  setToolArgs: vi.fn(),
  consumeTextEditFocusRequest: vi.fn(),
  textEditFocusRequest: null as null | {
    id: number;
    target:
      { kind: 'select-all'; layerId: string } | { kind: 'point'; layerId: string; clientX: number; clientY: number };
  },
  dispatch: vi.fn(),
  commitDirtyTool: vi.fn(),
  toolName: 'text' as string,
  /**
   * ONE object, read by reference.
   *
   * `TextEditOverlay`'s `measure` is a `useCallback` over `totalSize`, and its `useLayoutEffect`
   * runs `measure` — so a mock that minted a fresh `{ width, height }` literal on every
   * `useStore()` call would hand back a new `measure` on every render, re-run the layout effect,
   * `setFit` a new object, and loop. The real store publishes `totalSize` out of a reducer, so it
   * is referentially stable; the mock has to be too, or it tests a store shape the app does not
   * have.
   */
  totalSize: { width: 100, height: 100 },
  containerRef: { current: null as HTMLDivElement | null },
  toolOverlayRef: { current: null as HTMLCanvasElement | null },
  layers: {} as Record<string, unknown>,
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
      get toolName() {
        return h.toolName;
      },
      get layers() {
        return h.layers;
      },
    },
    h.dispatch,
  ],
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    get toolArgs() {
      return toolArgs;
    },
    get setToolArgs() {
      return h.setToolArgs;
    },
    get textEditFocusRequest() {
      return h.textEditFocusRequest;
    },
    get consumeTextEditFocusRequest() {
      return h.consumeTextEditFocusRequest;
    },
  }),
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    get commitDirtyTool() {
      return h.commitDirtyTool;
    },
  }),
}));

// The real module, with the one function the overlay routes every publish through replaced by a
// spy. `calculateNewRect` measures the draft on a canvas context that does not exist in jsdom, and
// more to the point: a test that let the real one run would be asserting the measurement, not the
// wiring. Mocking it is what makes the `rect` half of a publish falsifiable — the sentinel below is
// a value no real measurement would ever produce.
vi.mock('../../../util/rect.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../util/rect.ts')>('../../../util/rect.ts');
  return {
    ...actual,
    calculateNewRect: vi.fn(() => null),
  };
});

/**
 * The workspace container, with the size `containFit` divides by.
 *
 * jsdom reports all zeros for `getBoundingClientRect`, and `containFit` divides by its input, so an
 * unstubbed container collapses `scale` to 0 and every geometry assertion below would read `0px`
 * for the same reason — a geometry suite that cannot tell a correct mapping from a broken one. The
 * stub is therefore per-test and explicit about its size.
 */
type ClientViewport = {
  clientLeft?: number;
  clientTop?: number;
  clientWidth: number;
  clientHeight: number;
  offsetWidth?: number;
  offsetHeight?: number;
};

const containerOf = (
  width: number,
  height: number,
  client: ClientViewport = { clientWidth: width, clientHeight: height, offsetWidth: width, offsetHeight: height }
) => {
  const el = document.createElement('div');
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    width,
    height,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
  Object.defineProperties(el, {
    clientLeft: { configurable: true, value: client.clientLeft ?? 0 },
    clientTop: { configurable: true, value: client.clientTop ?? 0 },
    clientWidth: { configurable: true, value: client.clientWidth },
    clientHeight: { configurable: true, value: client.clientHeight },
    offsetWidth: { configurable: true, value: client.offsetWidth ?? width },
    offsetHeight: { configurable: true, value: client.offsetHeight ?? height },
  });
  h.containerRef.current = el;
  return el;
};

const makeTextArgs = (overrides: Partial<TextArgs> = {}): TextArgs => ({
  align: 'left',
  bold: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 16,
  italic: false,
  lineHeight: 1.2,
  rect: RECT,
  toolName: 'text',
  ...overrides,
});

const renderOverlay = () => render(<TextEditOverlay />);

const overlay = () => screen.getByTestId('text-edit-overlay') as HTMLDivElement;

/**
 * A COLLAPSED caret at `offset` inside the overlay's own text, which is what a browser leaves behind
 * after a keystroke.
 *
 * A `Range` on the text node rather than on the element: a container-level offset is a different
 * position to the one Chromium reports, and `startOffset` on the element would read `childNodes.length`
 * — the end of everything — for a caret the user has moved into the middle of a line.
 */
const placeCaret = (el: HTMLElement, offset: number) => {
  const node = el.firstChild;
  const selection = window.getSelection();
  if (!node || !selection) throw new Error(`placeCaret: ${el.id} holds no text node, or jsdom published no Selection`);
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
};

/**
 * What `window.getSelection()` says, read once per assertion cluster.
 *
 * `collapsed` and `string` are read together because either alone is satisfiable by a broken
 * selection: `string` is `''` for a collapsed caret AND for a selection anchored on an element with
 * nothing selected, and `collapsed` is `true` for the caret a `focus()` alone leaves behind.
 */
interface SelectionReading {
  rangeCount: number;
  string: string;
  collapsed: boolean;
  startOffset: number | null;
  endOffset: number | null;
}

const readSelection = (): SelectionReading => {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return { rangeCount: selection?.rangeCount ?? 0, string: '', collapsed: true, startOffset: null, endOffset: null };
  }
  const range = selection.getRangeAt(0);
  return {
    rangeCount: selection.rangeCount,
    string: selection.toString(),
    collapsed: selection.isCollapsed,
    startOffset: range.startOffset,
    endOffset: range.endOffset,
  };
};

const syncCaret = () => document.dispatchEvent(new Event('selectionchange'));
const OLD = 'one  two three\nfour';
const NEW = 'one two\nthree\nfour';

describe('TextEditOverlay when the draft is converted', () => {
  beforeEach(() => {
    h.setToolArgs.mockReset();
    h.consumeTextEditFocusRequest.mockReset();
    h.textEditFocusRequest = null;
    h.dispatch.mockReset();
    h.commitDirtyTool.mockReset();
    h.toolName = 'text';
    h.toolOverlayRef.current = document.createElement('canvas');
    h.layers = {};
    containerOf(200, 200);
    vi.mocked(calculateNewRect).mockReset();
    vi.mocked(calculateNewRect).mockReturnValue(SENTINEL_RECT);
    toolArgs = { ...makeTextArgs({ text: OLD }), kind: 'paragraph' } as TextArgs;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('re-seeds the element and keeps the caret by the same character, selecting nothing', () => {
    const { rerender } = renderOverlay();
    const el = overlay();
    // Between "tw" and "o" of "two": old offset 7, which is 6 in the unwrapped text (one double space is gone).
    placeCaret(el, 7);
    syncCaret();
    el.blur();

    toolArgs = { ...makeTextArgs({ text: NEW, rect: SENTINEL_RECT }), kind: 'point' } as TextArgs;
    rerender(<TextEditOverlay />);

    expect(overlay()).toBe(el);
    expect(el.textContent).toBe(NEW);
    expect(document.activeElement, 'the converted draft did not take the focus back').toBe(el);
    const selection = readSelection();
    expect(selection.collapsed, 'a conversion selected the text, so the next key would replace it').toBe(true);
    expect(selection.string).toBe('');
    expect(selection.startOffset).toBe(6);
  });

  it('puts the caret at the end when it was not in the element', () => {
    const { rerender } = renderOverlay();
    const el = overlay();
    window.getSelection()?.removeAllRanges();
    syncCaret();

    toolArgs = { ...makeTextArgs({ text: NEW, rect: SENTINEL_RECT }), kind: 'point' } as TextArgs;
    rerender(<TextEditOverlay />);

    expect(el.textContent).toBe(NEW);
    const selection = readSelection();
    expect(selection.collapsed).toBe(true);
    expect(selection.startOffset).toBe(NEW.length);
  });

  it('keeps the element and the caret when only the kind changes', () => {
    toolArgs = { ...makeTextArgs({ text: NEW }), kind: 'point' } as TextArgs;
    const { rerender } = renderOverlay();
    const el = overlay();
    const seeded = el.firstChild;
    placeCaret(el, 5);
    syncCaret();

    toolArgs = { ...makeTextArgs({ text: NEW, rect: SENTINEL_RECT }), kind: 'paragraph' } as TextArgs;
    rerender(<TextEditOverlay />);

    expect(el.firstChild, 'the element was rewritten with the same string').toBe(seeded);
    const selection = readSelection();
    expect(selection.collapsed).toBe(true);
    expect(selection.startOffset).toBe(5);
  });

  it('still selects the whole text when the text changes and the kind does not', () => {
    const { rerender } = renderOverlay();
    const el = overlay();
    el.blur();

    toolArgs = { ...makeTextArgs({ text: 'something else', rect: SENTINEL_RECT }), kind: 'paragraph' } as TextArgs;
    rerender(<TextEditOverlay />);

    expect(el.textContent).toBe('something else');
    expect(readSelection().string).toBe('something else');
  });

  it('treats the next draft as a new entry after the overlay closes in between', () => {
    const { rerender } = renderOverlay();
    const el = overlay();
    placeCaret(el, 3);
    syncCaret();

    toolArgs = { ...makeTextArgs({ text: '', rect: null }), kind: 'point' } as TextArgs;
    rerender(<TextEditOverlay />);
    expect(screen.queryByTestId('text-edit-overlay')).toBeNull();

    toolArgs = { ...makeTextArgs({ text: 'brand new', rect: SENTINEL_RECT }), kind: 'point' } as TextArgs;
    rerender(<TextEditOverlay />);

    expect(overlay().textContent).toBe('brand new');
    expect(readSelection().string).toBe('brand new');
  });
});
