/** PEWORK-1304: characterize the mounted current marquee routes, not native modifier timing or new selection modes. */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../../../contexts/StoreContext.tsx';
import { legacyHistoryToDurable } from '../../../contexts/history-adapter.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import { replayHistory } from '../../../contexts/history-replay.ts';
import type { Selection } from '../../../contexts/general-types.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { createMockCanvasContext } from '../../../test/setup.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../../../contexts/view-state.ts';
import { OPEN_DOCUMENT_ACTION, SELECTION_ACTION } from '../../../util/constants.ts';
import {
  createCommittedRectangleSelection,
  getActiveSelection,
  isPointInSelection,
  selectionPointPathsToContours,
} from '../../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../../util/selection-mask.ts';
import { readSelectionDragPreview, clearSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
import { readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { setTemporaryHandActive } from '../../../hooks/temporary-hand.ts';
import { RectangularSelectionToolArea } from '../RectangularSelectionToolArea.tsx';
import { EllipticalSelectionToolArea } from '../EllipticalSelectionToolArea.tsx';

const toolOptions = vi.hoisted(() => ({
  style: 'normal' as 'normal' | 'fixed-ratio' | 'fixed-size',
  fixedRatio: 1,
  fixedWidth: 3,
  fixedHeight: 2,
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    getToolArgs: (toolName: string) =>
      toolName === 'rectangular-selection' || toolName === 'elliptical-selection' ? { toolName, ...toolOptions } : null,
  }),
}));

const SIZE = { width: 8, height: 8 };
const FRAME = { x: 30, y: 40, ...SIZE };
const SCALE = 20;
const LAYER_ID = 'unchanged-raster';
const empty = ['........', '........', '........', '........', '........', '........', '........', '........'];
const A = ['........', '........', '..####..', '..####..', '..####..', '..####..', '........', '........'];
const B = ['........', '........', '........', '........', '....####', '....####', '....####', '....####'];
const UNION = ['........', '........', '..####..', '..####..', '..######', '..######', '....####', '....####'];
const INTERSECTION = ['........', '........', '........', '........', '....##..', '....##..', '........', '........'];
const SUBTRACT = ['........', '........', '..####..', '..####..', '..##....', '..##....', '........', '........'];
const count = (rows: readonly string[]) => rows.join('').split('#').length - 1;
const coverage = (selection: Selection | null) =>
  Array.from({ length: SIZE.height }, (_row, y) =>
    Array.from({ length: SIZE.width }, (_col, x) =>
      selection && isPointInSelection({ x: FRAME.x + x + 0.5, y: FRAME.y + y + 0.5 }, selection) ? '#' : '.'
    ).join('')
  );
const effective = (state: { selections: readonly Selection[]; activeSelectionId: string | null }) =>
  coverage(getActiveSelection([...state.selections], state.activeSelectionId));

// The ellipse's stored polygon bounds include stroke padding. Measure its actual contour instead.
function contourBounds(selection: Selection) {
  const points = selectionPointPathsToContours(selection.points).flat();
  const xs = points.map(({ x }) => x + selection.pos.x);
  const ys = points.map(({ y }) => y + selection.pos.y);
  const x = Math.min(...xs),
    y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function rectangle(id: string, x1: number, y1: number, x2: number, y2: number): Selection {
  const local = createCommittedRectangleSelection({ id, rect: { x1, y1, x2, y2 }, imageSize: SIZE });
  if (!local) throw new Error('invalid fixture rectangle');
  return { ...local, pos: { ...local.pos, x: local.pos.x + FRAME.x, y: local.pos.y + FRAME.y } };
}

describe('overlapping hard-mask reference for selection algebra (no runtime mode implementation)', () => {
  it('distinguishes all four operations by exact 8x8 rows, bit count and existing packed-mask consumers', () => {
    const a = coverage(rectangle('A', 2, 2, 6, 6));
    const b = coverage(rectangle('B', 4, 4, 8, 8));
    expect(a).toEqual(A);
    expect(b).toEqual(B);
    expect(count(a)).toBe(16);
    expect(count(b)).toBe(16);

    const combineFixture = (predicate: (aSelected: boolean, bSelected: boolean) => boolean) =>
      a.map((row, y) => Array.from(row, (char, x) => (predicate(char === '#', b[y][x] === '#') ? '#' : '.')).join(''));

    for (const [mode, condition, expected, bits] of [
      ['new', (_a: boolean, bSelected: boolean) => bSelected, B, 16],
      ['add', (aSelected: boolean, bSelected: boolean) => aSelected || bSelected, UNION, 28],
      ['subtract', (aSelected: boolean, bSelected: boolean) => aSelected && !bSelected, SUBTRACT, 12],
      ['intersect', (aSelected: boolean, bSelected: boolean) => aSelected && bSelected, INTERSECTION, 4],
    ] as const) {
      const result = combineFixture(condition);
      expect(result, mode).toEqual(expected);
      expect(count(result), mode).toBe(bits);
      const packed = encodeRasterSelectionMask(
        Uint8Array.from(Array.from(result.join(''), (char) => Number(char === '#'))),
        SIZE.width,
        SIZE.height,
        { x: 0, y: 0, ...SIZE }
      );
      expect(packed, mode).toBeTruthy();
      if (!packed) throw new Error('fixture result is unexpectedly empty');
      // Use the real codec and point consumer, not a second selection representation.
      expect(
        coverage({
          id: mode,
          points: [],
          rasterMask: packed,
          pos: FRAME,
          isActive: true,
          lifecycle: 'committed',
        }),
        mode
      ).toEqual(expected);
    }
  });
});

type Marquee = 'rectangle' | 'ellipse';
type Modifier = { shiftKey?: boolean; altKey?: boolean };
let latest: ReturnType<typeof useStore>;
let serial = 0;

function AreaHarness({
  kind,
  overlayContext,
}: {
  kind: Marquee;
  overlayContext: RefObject<CanvasRenderingContext2D | null>;
}) {
  const [store, dispatch] = useStore();
  const { containerRef, toolOverlayRef, hasImage } = store;
  useLayoutEffect(() => {
    latest = [store, dispatch];
  }, [store, dispatch]);

  return (
    <div ref={containerRef}>
      <canvas ref={toolOverlayRef} width={SIZE.width} height={SIZE.height} />
      {hasImage &&
        (kind === 'rectangle' ? (
          <RectangularSelectionToolArea className="fixture-marquee" />
        ) : (
          <EllipticalSelectionToolArea className="fixture-marquee" overlayCtxRef={overlayContext} />
        ))}
    </div>
  );
}

function setup(kind: Marquee) {
  const overlayContext: RefObject<CanvasRenderingContext2D | null> = { current: null };
  const env = render(
    <StoreProvider>
      <AreaHarness kind={kind} overlayContext={overlayContext} />
    </StoreProvider>
  );
  const element = latest[0].containerRef.current;
  const canvas = latest[0].toolOverlayRef.current;
  if (!element || !canvas) throw new Error('fixture surface missing');
  const css = SIZE.width * SCALE;
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: css, height: css }));
  Object.defineProperties(element, {
    clientWidth: { value: css },
    clientHeight: { value: css },
    offsetWidth: { value: css },
    offsetHeight: { value: css },
  });
  overlayContext.current = createMockCanvasContext(canvas);
  vi.spyOn(canvas, 'getContext').mockReturnValue(overlayContext.current);
  // The fake ImageBitmap is only a source-identity/pixel-sentinel fixture. No native paint or raster processor runs.
  const source = {
    ...SIZE,
    close: vi.fn(),
    data: new Uint8ClampedArray(Array.from({ length: SIZE.width * SIZE.height * 4 }, (_, i) => (i * 13 + 19) % 256)),
  };
  const layer: Layer = createMockLayer({
    id: LAYER_ID,
    name: LAYER_ID,
    pos: { ...FRAME },
    bitmap: source as unknown as ImageBitmap,
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: FRAME },
  });
  const layers = { [LAYER_ID]: layer };
  const original = Array.from(source.data);
  act(() =>
    latest[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: `marquee-fixture-${++serial}`,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: LAYER_ID,
            documentSource: { layers, size: SIZE, frame: FRAME },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: SIZE, documentFrame: FRAME, activeLayerId: LAYER_ID, hasImage: true },
      },
    })
  );
  const target = env.container.querySelector('.fixture-marquee') as HTMLDivElement;
  expect(target).toBeTruthy();
  // jsdom has no real pointer capture; keep only the host calls mocked, not usePointerPosition.
  target.setPointerCapture = vi.fn();
  target.releasePointerCapture = vi.fn();
  const event = (
    type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel',
    x: number,
    y: number,
    modifiers: Modifier = {},
    pointerId = 7
  ) => {
    fireEvent[type](target, {
      clientX: x * SCALE,
      clientY: y * SCALE,
      pointerId,
      pointerType: 'mouse',
      button: 0,
      buttons: type === 'pointerUp' || type === 'pointerCancel' ? 0 : 1,
      ...modifiers,
    });
    if (type === 'pointerMove') act(() => vi.advanceTimersByTime(20));
  };
  const drag = (from: readonly [number, number], to: readonly [number, number], modifiers: Modifier = {}) => {
    event('pointerDown', ...from, modifiers);
    event('pointerMove', ...to, modifiers);
    event('pointerUp', ...to, modifiers);
  };
  const unchanged = () => {
    const live = latest[0].getCurrentState().layers[LAYER_ID];
    expect(live.bitmap).toBe(source);
    expect(live.pos).toEqual(FRAME);
    expect(live.operations).toEqual([]);
    expect(Array.from(source.data)).toEqual(original);
    expect(source.close).not.toHaveBeenCalled();
  };
  return { env, event, drag, unchanged, target, now: () => latest[0].getCurrentState() };
}

function assertReplay(state: StoreData, expectedRows: readonly (readonly string[])[]) {
  // Read actual accepted legacy and durable histories at each cursor. This is replay verification,
  // not native UI keyboard/Undo coverage; no raster processor should run for selection-only edits.
  expect(state.history).toHaveLength(expectedRows.length);
  expect(state.historyIndex).toBe(expectedRows.length - 1);
  expect(state.history.slice(1).map(({ actionName }) => actionName)).toEqual(
    expectedRows.slice(1).map(() => SELECTION_ACTION)
  );
  expect(state.durableStatus, JSON.stringify(state.durableDiagnostics)).toBe('current');
  expect(state.durableDocument).toBeTruthy();
  const converted = legacyHistoryToDurable(state.history, { documentId: state.documentId });
  expect(converted.diagnostics).toEqual([]);
  const createLayer = vi.fn(() => {
    throw new Error('unexpected layer creation');
  });
  const applyRasterTool = vi.fn(() => {
    throw new Error('unexpected raster edit');
  });
  for (let cursor = 0; cursor < expectedRows.length; cursor++) {
    const legacy = replayHistory(state.history, cursor, SIZE, { createLayer, applyRasterTool }, FRAME);
    expect(legacy.diagnostics).toEqual([]);
    expect(effective(legacy)).toEqual(expectedRows[cursor]);
    expect(legacy.layers[LAYER_ID].bitmap).toBe(state.layers[LAYER_ID].bitmap);
    const durable = replayDurableDocument(state.durableDocument!, converted.legacyCursorToDurableCursor[cursor]!);
    expect(effective(durable.selections)).toEqual(expectedRows[cursor]);
    expect(durable.layers[LAYER_ID].operations).toEqual([]);
    expect(durable.layers[LAYER_ID].snapshot.pos).toEqual(FRAME);
  }
  expect(createLayer).not.toHaveBeenCalled();
  expect(applyRasterTool).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers();
  viewStateRef.current = { ...DEFAULT_VIEW_STATE };
  resetDocumentGestures();
  clearSelectionDragPreview();
  setTemporaryHandActive(false);
  toolOptions.style = 'normal';
  toolOptions.fixedRatio = 1;
  toolOptions.fixedWidth = 3;
  toolOptions.fixedHeight = 2;
});
afterEach(() => {
  cleanup();
  resetDocumentGestures();
  clearSelectionDragPreview();
  setTemporaryHandActive(false);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('secondary presses do not open a rectangle selection draft (PEWORK-2233)', () => {
  const secondary = (target: HTMLDivElement, type: 'pointerDown' | 'pointerUp', button: number) => {
    fireEvent[type](target, {
      clientX: 4 * SCALE,
      clientY: 4 * SCALE,
      pointerId: 99,
      pointerType: 'mouse',
      button,
      buttons: type === 'pointerUp' ? 0 : button === 2 ? 2 : 4,
    });
  };

  it.each([
    [1, false],
    [2, false],
    [1, true],
    [2, true],
  ] as const)(
    'ignores button %i with committed selection=%s, then accepts a fresh primary drag',
    (button, committed) => {
      const h = setup('rectangle');
      if (committed) h.drag([2, 2], [6, 6]);
      const before = h.now();
      const previousRows = committed ? A : empty;
      expect(before.selectionDraft.status).toBe('idle');
      vi.mocked(h.target.setPointerCapture).mockClear();
      vi.mocked(h.target.releasePointerCapture).mockClear();

      const assertUnchanged = () => {
        const current = h.now();
        expect(current.selectionDraft).toBe(before.selectionDraft);
        expect(current.selectionDraft.status).toBe('idle');
        expect(current.activeSelectionId).toBe(before.activeSelectionId);
        expect(current.selections).toBe(before.selections);
        expect(effective(current)).toEqual(previousRows);
        expect(current.history).toBe(before.history);
        expect(current.historyIndex).toBe(before.historyIndex);
        expect(current.documentRevision).toBe(before.documentRevision);
        expect(current.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
        expect(readDocumentGesture()).toBeNull();
        expect(readSelectionDragPreview()).toBeNull();
        expect(h.target.setPointerCapture).not.toHaveBeenCalled();
        expect(h.target.releasePointerCapture).not.toHaveBeenCalled();
        h.unchanged();
      };

      secondary(h.target, 'pointerDown', button);
      assertUnchanged();
      secondary(h.target, 'pointerUp', button);
      assertUnchanged();

      if (committed) {
        h.drag([4, 4], [6, 6], { shiftKey: true });
        expect(h.now().activeSelectionId).toBe(before.activeSelectionId);
        expect(effective(h.now())).toEqual(B);
        assertReplay(h.now(), [empty, A, B]);
      } else {
        h.drag([2, 2], [6, 6]);
        expect(effective(h.now())).toEqual(A);
        assertReplay(h.now(), [empty, A]);
      }
      expect(h.now().history).toHaveLength(before.history.length + 1);
      expect(h.now().selectionDraft.status).toBe('idle');
      expect(readDocumentGesture()).toBeNull();
      expect(readSelectionDragPreview()).toBeNull();
      h.unchanged();
    }
  );

  it.each([1, 2])('does not replace or cancel a pre-existing unrelated draft on button %i', (button) => {
    const h = setup('rectangle');
    act(() => latest[1]({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'freehand-lasso' } }));
    const before = h.now();
    expect(before.selectionDraft).toEqual({ status: 'draft', sourceTool: 'freehand-lasso' });
    secondary(h.target, 'pointerDown', button);
    expect(h.now().selectionDraft).toBe(before.selectionDraft);
    secondary(h.target, 'pointerUp', button);
    expect(h.now().selectionDraft).toBe(before.selectionDraft);
    expect(h.now().history).toBe(before.history);
    expect(h.now().historyIndex).toBe(before.historyIndex);
    expect(h.now().activeSelectionId).toBe(before.activeSelectionId);
    expect(readDocumentGesture()).toBeNull();
    expect(readSelectionDragPreview()).toBeNull();
    expect(h.target.setPointerCapture).not.toHaveBeenCalled();
    h.unchanged();
  });
});

describe('mounted current rectangle behavior at the real History boundary', () => {
  it('creates A then an overlapping B from outside: one edit per release, active B (not union), exact replay and no raster writes', () => {
    const h = setup('rectangle');
    h.event('pointerDown', 2, 2);
    h.event('pointerMove', 6, 6);
    expect(h.now().history).toHaveLength(1);
    expect(h.now().selectionDraft.status).toBe('draft');
    h.event('pointerUp', 6, 6);
    expect(effective(h.now())).toEqual(A);
    const oldId = h.now().activeSelectionId;
    h.event('pointerDown', 8, 8);
    h.event('pointerMove', 4, 4, { shiftKey: true });
    expect(h.now().history).toHaveLength(2);
    expect(effective(h.now())).toEqual(A);
    h.event('pointerUp', 4, 4, { shiftKey: true });
    expect(effective(h.now())).toEqual(B);
    expect(h.now().selections).toHaveLength(2);
    expect(h.now().selections[0]).toMatchObject({ id: oldId, isActive: false });
    expect(h.now().activeSelectionId).not.toBe(oldId);
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    expect(readSelectionDragPreview()).toBeNull();
    assertReplay(h.now(), [empty, A, B]);
    h.unchanged();
  });

  it('inside press with Shift still moves the active rectangle instead of beginning an add operation', () => {
    const h = setup('rectangle');
    h.drag([2, 2], [6, 6]);
    const oldId = h.now().activeSelectionId;
    h.event('pointerDown', 4, 4, { shiftKey: true });
    expect(h.now().selectionDraft.status).toBe('idle');
    h.event('pointerMove', 6, 6, { shiftKey: true });
    expect(effective(h.now())).toEqual(A);
    h.event('pointerUp', 6, 6, { shiftKey: true });
    expect(effective(h.now())).toEqual(B);
    expect(h.now().activeSelectionId).toBe(oldId);
    expect(h.now().selections).toHaveLength(1);
    assertReplay(h.now(), [empty, A, B]);
    h.unchanged();
  });

  it('cancelled B and a foreign release leave committed A and its history unchanged', () => {
    const h = setup('rectangle');
    h.drag([2, 2], [6, 6]);
    h.event('pointerDown', 8, 8);
    h.event('pointerMove', 4, 4, { altKey: true });
    h.event('pointerUp', 4, 4, {}, 99);
    expect(h.now().history).toHaveLength(2);
    expect(readDocumentGesture()).toMatchObject({ pointerId: 7 });
    h.event('pointerCancel', 4, 4);
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    expect(readSelectionDragPreview()).toBeNull();
    assertReplay(h.now(), [empty, A]);
    expect(effective(h.now())).toEqual(A);
    h.unchanged();
  });
});

describe('mounted modifier ordering currently controls geometry', () => {
  it.each(['rectangle', 'ellipse'] as const)(
    '%s samples Shift at release rather than latching combination mode at down',
    (kind) => {
      const h = setup(kind);
      h.event('pointerDown', 1, 1, { shiftKey: true });
      h.event('pointerMove', 5, 3, { shiftKey: true });
      expect(h.now().history).toHaveLength(1);
      h.event('pointerUp', 5, 3);
      const selection = getActiveSelection(h.now().selections, h.now().activeSelectionId);
      expect(selection).toBeTruthy();
      expect(kind === 'ellipse' ? contourBounds(selection!) : selection!.pos).toMatchObject({
        x: FRAME.x + 1,
        y: FRAME.y + 1,
        width: 4,
        height: 2,
      });
      expect(h.now().history).toHaveLength(2);
      expect(readDocumentGesture()).toBeNull();
      h.unchanged();
    }
  );

  it.each(['rectangle', 'ellipse'] as const)(
    '%s accepts Alt only at release as centered geometry, not subtract mode',
    (kind) => {
      const h = setup(kind);
      h.event('pointerDown', 4, 4);
      h.event('pointerMove', 6, 5);
      expect(h.now().history).toHaveLength(1);
      h.event('pointerUp', 6, 5, { altKey: true });
      const selection = getActiveSelection(h.now().selections, h.now().activeSelectionId);
      expect(selection).toBeTruthy();
      expect(kind === 'ellipse' ? contourBounds(selection!) : selection!.pos).toMatchObject(
        kind === 'ellipse'
          ? { x: FRAME.x + 3, y: FRAME.y + 3.5, width: 2, height: 1 }
          : { x: FRAME.x + 2, y: FRAME.y + 3, width: 4, height: 2 }
      );
      expect(h.now().history).toHaveLength(2);
      h.unchanged();
    }
  );
});

describe.each(['rectangle', 'ellipse'] as const)('mounted %s additional paths', (kind) => {
  it('uses fixed size on a press inside the document even with no drag', () => {
    toolOptions.style = 'fixed-size';
    toolOptions.fixedWidth = 4;
    toolOptions.fixedHeight = 2;
    const h = setup(kind);
    h.drag([4, 4], [4, 4]);
    const selection = getActiveSelection(h.now().selections, h.now().activeSelectionId);
    expect(selection).toBeTruthy();
    expect(kind === 'ellipse' ? contourBounds(selection!) : selection!.pos).toMatchObject({
      x: FRAME.x + 2,
      y: FRAME.y + 3,
      width: 4,
      height: 2,
    });
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(h.now().history).toHaveLength(2);
    h.unchanged();
  });

  it('uses fixed ratio on a non-square drag', () => {
    toolOptions.style = 'fixed-ratio';
    toolOptions.fixedRatio = 2;
    const h = setup(kind);
    h.drag([1, 1], [5, 2]);
    const selection = getActiveSelection(h.now().selections, h.now().activeSelectionId);
    expect(selection).toBeTruthy();
    const bounds = kind === 'ellipse' ? contourBounds(selection!) : selection!.pos;
    expect(bounds.width / bounds.height).toBeCloseTo(2);
    expect(h.now().history).toHaveLength(2);
    h.unchanged();
  });

  it('repositions the still-owned fresh gesture when temporary hand is active', () => {
    const h = setup(kind);
    h.event('pointerDown', 1, 1);
    h.event('pointerMove', 3, 3);
    // Test the marquee consumer of Space; the keyboard dispatcher itself is outside this harness.
    setTemporaryHandActive(true);
    h.event('pointerMove', 4, 5);
    expect(readDocumentGesture()).toMatchObject({ pointerId: 7 });
    expect(h.now().history).toHaveLength(1);
    setTemporaryHandActive(false);
    h.event('pointerUp', 4, 5);
    const selection = getActiveSelection(h.now().selections, h.now().activeSelectionId);
    expect(selection).toBeTruthy();
    expect(kind === 'ellipse' ? contourBounds(selection!) : selection!.pos).toMatchObject({
      x: FRAME.x + 2,
      y: FRAME.y + 3,
      width: 2,
      height: 2,
    });
    expect(h.now().history).toHaveLength(2);
    expect(readDocumentGesture()).toBeNull();
    h.unchanged();
  });

  it('does not make a new history entry on an outside zero-size Normal click', () => {
    const h = setup(kind);
    h.drag([2, 2], [6, 6]);
    const prior = effective(h.now());
    const id = h.now().activeSelectionId;
    expect(prior).not.toEqual(empty);
    h.drag([7, 7], [7, 7]);
    expect(h.now().activeSelectionId).toBe(id);
    expect(effective(h.now())).toEqual(prior);
    expect(h.now().history).toHaveLength(2);
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    h.unchanged();
  });
});

describe('mounted ellipse with a prior effective mask', () => {
  it('moves an inside press despite Alt, then cancels an outside create without changing history', () => {
    const h = setup('ellipse');
    h.drag([2, 2], [6, 6]);
    const initial = effective(h.now());
    const id = h.now().activeSelectionId;
    h.event('pointerDown', 4, 4, { altKey: true });
    expect(h.now().selectionDraft.status).toBe('idle');
    h.event('pointerMove', 5, 5, { altKey: true });
    expect(effective(h.now())).toEqual(initial);
    expect(h.now().history).toHaveLength(2);
    h.event('pointerUp', 5, 5, { altKey: true });
    const moved = effective(h.now());
    expect(moved).not.toEqual(initial);
    expect(count(moved)).toBe(count(initial));
    expect(h.now().activeSelectionId).toBe(id);
    h.event('pointerDown', 0, 0, { shiftKey: true, altKey: true });
    h.event('pointerMove', 3, 3, { shiftKey: true, altKey: true });
    h.event('pointerCancel', 3, 3, {}, 99);
    expect(readDocumentGesture()).toMatchObject({ pointerId: 7 });
    h.event('pointerCancel', 3, 3);
    expect(effective(h.now())).toEqual(moved);
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    expect(readSelectionDragPreview()).toBeNull();
    assertReplay(h.now(), [empty, initial, moved]);
    h.unchanged();
  });
});

describe.each(['rectangle', 'ellipse'] as const)('mounted %s edge and reverse-order qualification', (kind) => {
  it('uses Shift newly held at release to constrain a fresh drag to equal axes', () => {
    const h = setup(kind);
    h.event('pointerDown', 1, 1);
    h.event('pointerMove', 5, 3);
    h.event('pointerUp', 5, 3, { shiftKey: true });
    const selection = getActiveSelection(h.now().selections, h.now().activeSelectionId);
    expect(selection).toBeTruthy();
    const bounds = kind === 'ellipse' ? contourBounds(selection!) : selection!.pos;
    expect(bounds).toMatchObject({ x: FRAME.x + 1, y: FRAME.y + 1, width: 4, height: 4 });
    expect(h.now().history).toHaveLength(2);
    h.unchanged();
  });

  it('measures an over-edge release within the document frame', () => {
    const h = setup(kind);
    h.drag([4, 4], [9, 9]);
    const rows = effective(h.now());
    expect(rows).toEqual(
      kind === 'ellipse'
        ? ['........', '........', '........', '........', '.....###', '....####', '....####', '....####']
        : B
    );
    assertReplay(h.now(), [empty, rows]);
    h.unchanged();
  });
});
