/** PEWORK-1305: current adapter characterization only, not a native modifier contract or new selection algebra. */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { createRef, type Ref, type RefObject, useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../../../contexts/StoreContext.tsx';
import { legacyHistoryToDurable } from '../../../contexts/history-adapter.ts';
import { replayDurableDocument } from '../../../contexts/durable-replay.ts';
import { replayHistory } from '../../../contexts/history-replay.ts';
import type { Selection } from '../../../contexts/general-types.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { createMockCanvasContext } from '../../../test/setup.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../../../contexts/view-state.ts';
import { OPEN_DOCUMENT_ACTION, SELECTION_ACTION } from '../../../util/constants.ts';
import { getActiveSelection, getSelectionAbsolutePoints, isPointInSelection } from '../../../util/selection.ts';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import { readSelectionDragPreview, clearSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
import { readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { PolygonClickToolArea } from '../PolygonClickToolArea.tsx';
import { FeatherMagneticLassoToolArea } from '../FeatherMagneticLassoToolArea.tsx';

type Kind = 'polygonal-lasso' | 'freehand-lasso' | 'feather-magnetic-lasso';
const args = vi.hoisted(() => ({
  toolName: 'freehand-lasso' as Kind,
  mode: 'outline',
  featherRadius: 0,
  antiAlias: false,
  magneticWidth: 6,
  edgeContrast: 30,
  frequency: 0,
  snapStrength: 1,
  smoothing: 0,
  previewFeather: false,
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => ({ toolArgs: args }) }));

// Expand each logical mask cell to 8x8 real pixels. The two-cell margin keeps the
// reverse B start inside the hit-test surface, unlike an exact document-edge press.
const SIZE = { width: 80, height: 80 };
const FRAME = { x: 30, y: 40, ...SIZE };
const SCALE = 4;
const LAYER = 'unchanged-raster';
const EMPTY = Array.from({ length: 10 }, () => '..........');
const A = [
  '..........',
  '..........',
  '..####....',
  '..####....',
  '..####....',
  '..####....',
  '..........',
  '..........',
  '..........',
  '..........',
];
const B = [
  '..........',
  '..........',
  '..........',
  '..........',
  '....####..',
  '....####..',
  '....####..',
  '....####..',
  '..........',
  '..........',
];
const UNION = [
  '..........',
  '..........',
  '..####....',
  '..####....',
  '..######..',
  '..######..',
  '....####..',
  '....####..',
  '..........',
  '..........',
];
const SUBTRACT = [
  '..........',
  '..........',
  '..####....',
  '..####....',
  '..##......',
  '..##......',
  '..........',
  '..........',
  '..........',
  '..........',
];
const INTERSECTION = [
  '..........',
  '..........',
  '..........',
  '..........',
  '....##....',
  '....##....',
  '..........',
  '..........',
  '..........',
  '..........',
];
type XY = readonly [number, number];
const PATH_A: readonly XY[] = [
  [16, 16],
  [48, 16],
  [48, 48],
  [16, 48],
];
const PATH_B: readonly XY[] = [
  [64, 64],
  [32, 64],
  [32, 32],
  [64, 32],
];
const count = (rows: readonly string[]) => rows.join('').split('#').length - 1;
const expand = (rows: readonly string[]) =>
  rows.flatMap((row) => Array.from({ length: 8 }, () => [...row].map((c) => c.repeat(8)).join('')));
const coverage = (selection: Selection | null) =>
  Array.from({ length: SIZE.height }, (_row, y) =>
    Array.from({ length: SIZE.width }, (_col, x) =>
      selection && isPointInSelection({ x: FRAME.x + x + 0.5, y: FRAME.y + y + 0.5 }, selection) ? '#' : '.'
    ).join('')
  );
const active = (state: { selections: readonly Selection[]; activeSelectionId: string | null }) =>
  getActiveSelection([...state.selections], state.activeSelectionId);
const effective = (state: Parameters<typeof active>[0]) => coverage(active(state));
const pixelOracle = (predicate: (x: number, y: number) => boolean) =>
  Array.from({ length: SIZE.height }, (_row, y) =>
    Array.from({ length: SIZE.width }, (_col, x) => (predicate(x + 0.5, y + 0.5) ? '#' : '.')).join('')
  );
const points = (selection: Selection) =>
  getSelectionAbsolutePoints(selection).map(({ x, y }) => [x - FRAME.x, y - FRAME.y]);

type Modifier = { shiftKey?: boolean; altKey?: boolean };
let serial = 0;
function Harness({
  api,
  overlay,
}: {
  api: Ref<ReturnType<typeof useStore>>;
  overlay: RefObject<CanvasRenderingContext2D | null>;
}) {
  const current = useStore();
  const [{ containerRef, toolOverlayRef, hasImage }] = current;
  useImperativeHandle(api, () => current, [current]);
  return (
    <div ref={containerRef}>
      <canvas ref={toolOverlayRef} width={SIZE.width} height={SIZE.height} />
      {hasImage &&
        (args.toolName === 'feather-magnetic-lasso' ? (
          <FeatherMagneticLassoToolArea className="fixture-lasso" overlayCtxRef={overlay} />
        ) : (
          <PolygonClickToolArea className="fixture-lasso" overlayCtxRef={overlay} />
        ))}
    </div>
  );
}
function setup(kind: Kind) {
  args.toolName = kind;
  const api = createRef<ReturnType<typeof useStore>>();
  const overlay: RefObject<CanvasRenderingContext2D | null> = { current: null };
  const env = render(
    <StoreProvider>
      <KeyboardEventsProvider>
        <Harness api={api} overlay={overlay} />
      </KeyboardEventsProvider>
    </StoreProvider>
  );
  const element = api.current![0].containerRef.current!;
  const canvas = api.current![0].toolOverlayRef.current!;
  const css = SIZE.width * SCALE;
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: css, height: css }));
  Object.defineProperties(element, {
    clientWidth: { value: css },
    clientHeight: { value: css },
    offsetWidth: { value: css },
    offsetHeight: { value: css },
  });
  overlay.current = createMockCanvasContext(canvas);
  vi.spyOn(canvas, 'getContext').mockReturnValue(overlay.current);
  // Synthetic presentation bitmap over a durable blank source; only identity, placement,
  // operation list and sentinel bytes are asserted, not actual browser raster rendering.
  const bitmap = {
    ...SIZE,
    close: vi.fn(),
    data: Uint8ClampedArray.from({ length: SIZE.width * SIZE.height * 4 }, (_, i) => (i * 13 + 19) % 256),
  };
  const original = Array.from(bitmap.data);
  const layer = createMockLayer({
    id: LAYER,
    name: LAYER,
    pos: FRAME,
    bitmap: bitmap as unknown as ImageBitmap,
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: FRAME },
  });
  const layers = { [LAYER]: layer };
  act(() =>
    api.current![1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: `lasso-fixture-${++serial}`,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: LAYER,
            documentSource: { layers, size: SIZE, frame: FRAME },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: SIZE, documentFrame: FRAME, activeLayerId: LAYER, hasImage: true },
      },
    })
  );
  const target = env.container.querySelector('.fixture-lasso') as HTMLDivElement;
  expect(target).toBeTruthy();
  target.setPointerCapture = vi.fn();
  target.releasePointerCapture = vi.fn();
  const now = () => api.current![0].getCurrentState();
  const event = (
    type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerLeave' | 'pointerCancel',
    at: XY,
    modifiers: Modifier = {},
    pointerId = 7
  ) => {
    fireEvent[type](target, {
      clientX: at[0] * SCALE,
      clientY: at[1] * SCALE,
      pointerId,
      pointerType: 'mouse',
      button: 0,
      buttons: type === 'pointerUp' || type === 'pointerCancel' ? 0 : 1,
      ...modifiers,
    });
  };
  const click = (at: XY, mods: Modifier = {}) => {
    event('pointerDown', at, mods);
    event('pointerUp', at, mods);
  };
  const key = (keyName: string, down = true, mods: Modifier = {}) =>
    fireEvent[down ? 'keyDown' : 'keyUp'](document, { key: keyName, ...mods });
  const draw = (path: readonly XY[], mods: Modifier = {}) => {
    if (kind === 'freehand-lasso') {
      event('pointerDown', path[0], mods);
      path.slice(1).forEach((p) => event('pointerMove', p, mods));
      event('pointerUp', path.at(-1)!, mods);
    } else {
      path.forEach((p) => click(p, mods));
      key('Enter');
    }
  };
  const useVerticalEdge = () => {
    const source = document.createElement('canvas');
    source.width = SIZE.width;
    source.height = SIZE.height;
    const pixels = Uint8ClampedArray.from({ length: SIZE.width * SIZE.height * 4 }, (_, i) =>
      i % 4 === 3 || Math.floor(i / 4) % SIZE.width >= 40 ? 255 : 0
    );
    const data = { data: pixels, width: SIZE.width, height: SIZE.height, colorSpace: 'srgb' } as ImageData;
    const getImageData = vi.fn(() => data);
    const ctx = Object.assign(createMockCanvasContext(source), { getImageData });
    vi.spyOn(source, 'getContext').mockReturnValue(ctx);
    api.current![0].canvasRef.current = source;
    return getImageData;
  };
  const unchanged = () => {
    const live = now().layers[LAYER];
    expect(live.bitmap).toBe(bitmap);
    expect(live.pos).toEqual(FRAME);
    expect(live.operations).toEqual([]);
    expect(Array.from(bitmap.data)).toEqual(original);
    expect(bitmap.close).not.toHaveBeenCalled();
  };
  return { now, event, click, key, draw, unchanged, useVerticalEdge };
}

function assertReplay(state: StoreData, expected: readonly (readonly string[])[]) {
  expect(state.history).toHaveLength(expected.length);
  expect(state.historyIndex).toBe(expected.length - 1);
  expect(effective(state)).toEqual(expected.at(-1));
  expect(state.history.slice(1).map((x) => x.actionName)).toEqual(expected.slice(1).map(() => SELECTION_ACTION));
  expect(state.durableStatus, JSON.stringify(state.durableDiagnostics)).toBe('current');
  const converted = legacyHistoryToDurable(state.history, { documentId: state.documentId });
  expect(converted.diagnostics).toEqual([]);
  const createLayer = vi.fn(() => {
    throw Error('unexpected layer creation');
  });
  const applyRasterTool = vi.fn(() => {
    throw Error('unexpected raster edit');
  });
  expected.forEach((mask, cursor) => {
    const legacy = replayHistory(state.history, cursor, SIZE, { createLayer, applyRasterTool }, FRAME);
    expect(legacy.diagnostics).toEqual([]);
    expect(effective(legacy)).toEqual(mask);
    expect(legacy.layers[LAYER].bitmap).toBe(state.layers[LAYER].bitmap);
    const durable = replayDurableDocument(state.durableDocument!, converted.legacyCursorToDurableCursor[cursor]!);
    expect(effective(durable.selections)).toEqual(mask);
    expect(durable.layers[LAYER].operations).toEqual([]);
    expect(durable.layers[LAYER].snapshot.pos).toEqual(FRAME);
  });
  expect(createLayer).not.toHaveBeenCalled();
  expect(applyRasterTool).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  viewStateRef.current = { ...DEFAULT_VIEW_STATE };
  resetDocumentGestures();
  clearSelectionDragPreview();
});
afterEach(() => {
  cleanup();
  resetDocumentGestures();
  clearSelectionDragPreview();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('exact hard-mask acceptance oracle, not runtime mode implementation', () => {
  it('distinguishes all modes and every actual pixel including the surrounding margin', () => {
    const a = expand(A),
      b = expand(B);
    expect(count(a)).toBe(16 * 64);
    expect(count(b)).toBe(16 * 64);
    for (const [name, fn, expected, n] of [
      ['new', (_a: boolean, bv: boolean) => bv, B, 16],
      ['add', (av: boolean, bv: boolean) => av || bv, UNION, 28],
      ['subtract', (av: boolean, bv: boolean) => av && !bv, SUBTRACT, 12],
      ['intersect', (av: boolean, bv: boolean) => av && bv, INTERSECTION, 4],
    ] as const) {
      const result = a.map((row, y) => [...row].map((c, x) => (fn(c === '#', b[y][x] === '#') ? '#' : '.')).join(''));
      expect(result, name).toEqual(expand(expected));
      expect(count(result), name).toBe(n * 64);
    }
  });
});

describe.each(['freehand-lasso', 'polygonal-lasso'] as const)('mounted %s with prior active mask', (kind) => {
  it.each([{}, { shiftKey: true }, { altKey: true }, { shiftKey: true, altKey: true }])(
    'refuses outside creation with modifiers %j while A is active',
    (mods) => {
      const h = setup(kind);
      h.draw(PATH_A);
      const id = h.now().activeSelectionId;
      expect(effective(h.now())).toEqual(expand(A));
      h.event('pointerDown', PATH_B[0], mods);
      expect(h.now().selectionDraft.status).toBe('idle');
      expect(readDocumentGesture()).toBeNull();
      h.event('pointerUp', PATH_B[0], mods);
      h.draw(PATH_B, mods);
      expect(h.now().activeSelectionId).toBe(id);
      expect(h.now().selections).toHaveLength(1);
      expect(h.now().selectionDraft.status).toBe('idle');
      expect(readDocumentGesture()).toBeNull();
      assertReplay(h.now(), [expand(EMPTY), expand(A)]);
      h.unchanged();
    }
  );
  it('moves an inside press even with combination modifiers, with one accepted history transition', () => {
    const h = setup(kind);
    h.draw(PATH_A);
    const id = h.now().activeSelectionId;
    h.event('pointerDown', [32, 32], { shiftKey: true, altKey: true });
    expect(readDocumentGesture()).toMatchObject({ kind: 'polygon-selection', pointerId: 7 });
    h.event('pointerMove', [48, 48], { shiftKey: true, altKey: true });
    expect(effective(h.now())).toEqual(expand(A));
    expect(h.now().history).toHaveLength(2);
    h.event('pointerUp', [48, 48], {}, 99);
    expect(h.now().history).toHaveLength(2);
    h.event('pointerUp', [48, 48], { shiftKey: true, altKey: true });
    expect(h.now().activeSelectionId).toBe(id);
    expect(h.now().selections).toHaveLength(1);
    expect(readSelectionDragPreview()).toBeNull();
    expect(readDocumentGesture()).toBeNull();
    assertReplay(h.now(), [expand(EMPTY), expand(A), expand(B)]);
    h.unchanged();
  });
  it('owning pointer cancel discards an inside move; foreign cancel cannot consume it', () => {
    const h = setup(kind);
    h.draw(PATH_A);
    h.event('pointerDown', [32, 32]);
    h.event('pointerMove', [40, 40], { altKey: true });
    expect(readSelectionDragPreview()).toMatchObject({ kind: 'follow' });
    h.event('pointerCancel', [40, 40], {}, 99);
    expect(readDocumentGesture()).toMatchObject({ pointerId: 7 });
    h.event('pointerCancel', [40, 40]);
    expect(readSelectionDragPreview()).toBeNull();
    expect(readDocumentGesture()).toBeNull();
    expect(h.now().selectionDraft.status).toBe('idle');
    assertReplay(h.now(), [expand(EMPTY), expand(A)]);
    h.unchanged();
  });
});

describe('mounted freehand path and modifier ordering', () => {
  it.each(['none', 'held-before-down', 'pressed-after-down', 'held-through-up'] as const)(
    '%s keeps sampling freehand; no temporary straight-segment latch',
    (timing) => {
      const h = setup('freehand-lasso');
      const path: readonly XY[] = [
        [16, 16],
        [32, 24],
        [48, 16],
        [48, 48],
        [16, 48],
      ];
      const heldAtDown = timing === 'held-before-down' || timing === 'held-through-up';
      if (heldAtDown) h.key('Alt', true, { altKey: true });
      h.event('pointerDown', path[0], { altKey: heldAtDown });
      if (timing === 'pressed-after-down') h.key('Alt', true, { altKey: true });
      path.slice(1, 3).forEach((p) => h.event('pointerMove', p, { altKey: timing !== 'none' }));
      if (timing !== 'none' && timing !== 'held-through-up') h.key('Alt', false);
      path.slice(3).forEach((p) => h.event('pointerMove', p, { altKey: timing === 'held-through-up' }));
      expect(h.now().history).toHaveLength(1);
      expect(h.now().selectionDraft.status).toBe('draft');
      h.event('pointerUp', path.at(-1)!, { altKey: timing === 'held-through-up' });
      if (timing === 'held-through-up') h.key('Alt', false);
      const selection = active(h.now())!;
      expect(points(selection)).toEqual(path);
      expect(selection.metadata).toMatchObject({ featherRadius: 0, antiAlias: false });
      const expected = pixelOracle((x, y) => x >= 16 && x < 48 && y >= 16 + Math.min(x - 16, 48 - x) / 2 && y < 48);
      expect(effective(h.now())).toEqual(expected);
      assertReplay(h.now(), [expand(EMPTY), expected]);
      expect(h.now().selectionDraft.status).toBe('idle');
      expect(readDocumentGesture()).toBeNull();
      h.unchanged();
    }
  );
  it('commits on pointerleave and ignores possible reentry/late release from that same stroke', () => {
    const h = setup('freehand-lasso');
    h.event('pointerDown', [16, 16]);
    h.event('pointerMove', [48, 16]);
    h.event('pointerMove', [48, 48]);
    h.event('pointerLeave', [-4, 48]);
    const expected = pixelOracle((x, y) => y >= 16 && y < 48 && x >= 16 - (y - 16) / 2 && x < 48);
    expect(points(active(h.now())!)).toEqual([
      [16, 16],
      [48, 16],
      [48, 48],
      [0, 48],
    ]);
    expect(effective(h.now())).toEqual(expected);
    expect(h.now().history).toHaveLength(2);
    expect(readDocumentGesture()).toBeNull();
    h.event('pointerMove', [60, 60]);
    h.event('pointerUp', [60, 60]);
    assertReplay(h.now(), [expand(EMPTY), expected]);
    h.unchanged();
  });
  it('owning cancellation or Escape of a fresh stroke leaves no committed mask or history', () => {
    const h = setup('freehand-lasso');
    h.event('pointerDown', PATH_A[0]);
    h.event('pointerMove', PATH_A[1]);
    h.event('pointerMove', PATH_A[2]);
    h.event('pointerCancel', PATH_A[2], {}, 99);
    expect(readDocumentGesture()).toMatchObject({ pointerId: 7 });
    h.event('pointerCancel', PATH_A[2]);
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    h.event('pointerDown', PATH_A[0]);
    h.event('pointerMove', PATH_A[1]);
    h.event('pointerMove', PATH_A[2]);
    h.key('Escape');
    h.event('pointerUp', PATH_A[3]);
    assertReplay(h.now(), [expand(EMPTY)]);
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    h.unchanged();
  });
});

describe('mounted polygonal closure and temporary segment controls', () => {
  it('Alt-held moves remain preview only; Shift click is not angle constrained', () => {
    const h = setup('polygonal-lasso');
    h.click([16, 16]);
    h.key('Alt', true, { altKey: true });
    h.event('pointerMove', [25, 20], { altKey: true });
    h.event('pointerMove', [32, 24], { altKey: true });
    h.key('Alt', false);
    h.click([48, 24], { shiftKey: true });
    h.click([48, 48]);
    h.click([16, 48]);
    expect(h.now().history).toHaveLength(1);
    h.key('Enter');
    expect(points(active(h.now())!)).toEqual([
      [16, 16],
      [48, 24],
      [48, 48],
      [16, 48],
    ]);
    const expected = pixelOracle((x, y) => x >= 16 && x < 48 && y >= 16 + (x - 16) / 4 && y < 48);
    expect(effective(h.now())).toEqual(expected);
    assertReplay(h.now(), [expand(EMPTY), expected]);
    h.unchanged();
  });
  it('return to starting vertex alone does not close classic polygon; Enter closes once', () => {
    const h = setup('polygonal-lasso');
    PATH_A.forEach((p) => h.click(p));
    vi.setSystemTime(1400);
    h.click(PATH_A[0]);
    expect(h.now().history).toHaveLength(1);
    expect(h.now().selectionDraft.status).toBe('draft');
    h.key('Enter');
    expect(points(active(h.now())!)).toEqual([...PATH_A, PATH_A[0]]);
    h.key('Enter');
    assertReplay(h.now(), [expand(EMPTY), expand(A)]);
    h.unchanged();
  });
  it.each(['Backspace', 'Delete'])(
    '%s removes only the last draft anchor; its replacement does not double-click close',
    (key) => {
      const h = setup('polygonal-lasso');
      PATH_A.forEach((p) => h.click(p));
      h.key(key);
      vi.setSystemTime(1050);
      h.click([16, 47]);
      expect(h.now().history).toHaveLength(1);
      h.key('Enter');
      expect(points(active(h.now())!)).toEqual([...PATH_A.slice(0, 3), [16, 47]]);
      const expected = pixelOracle((x, y) => x >= 16 && x < 48 && y >= 16 && y < 47 + (x - 16) / 32);
      expect(effective(h.now())).toEqual(expected);
      assertReplay(h.now(), [expand(EMPTY), expected]);
      h.unchanged();
    }
  );
  it('real double click closes once without appending the second click; Escape cancels a fresh draft', () => {
    const h = setup('polygonal-lasso');
    PATH_A.slice(0, 3).forEach((p) => h.click(p));
    h.key('Escape');
    expect(h.now().selectionDraft.status).toBe('idle');
    PATH_A.forEach((p) => h.click(p));
    vi.setSystemTime(1100);
    h.click([17, 48]);
    expect(points(active(h.now())!)).toEqual(PATH_A);
    h.key('Enter');
    assertReplay(h.now(), [expand(EMPTY), expand(A)]);
    h.unchanged();
  });
});

describe('mounted feather/magnetic lasso is a separate adapter', () => {
  it('without an edge map, Alt straight segments create B even while prior A is active; not subtract', () => {
    const h = setup('feather-magnetic-lasso');
    h.draw(PATH_A, { altKey: true });
    const oldId = h.now().activeSelectionId;
    expect(effective(h.now())).toEqual(expand(A));
    PATH_B.forEach((p) => h.click(p, { altKey: true }));
    expect(h.now().history).toHaveLength(2);
    h.key('Enter');
    expect(h.now().activeSelectionId).not.toBe(oldId);
    expect(h.now().selections[0]).toMatchObject({ id: oldId, isActive: false });
    assertReplay(h.now(), [expand(EMPTY), expand(A), expand(B)]);
    expect(h.now().selectionDraft.status).toBe('idle');
    h.unchanged();
  });
  it('Escape cancels the draft and queued preview frame over a prior selection', () => {
    const h = setup('feather-magnetic-lasso');
    h.draw(PATH_A, { altKey: true });
    h.click(PATH_B[0]);
    h.event('pointerMove', PATH_B[1], { altKey: true });
    expect(h.now().selectionDraft.status).toBe('draft');
    h.key('Escape');
    act(() => vi.advanceTimersByTime(40));
    h.key('Enter');
    assertReplay(h.now(), [expand(EMPTY), expand(A)]);
    expect(h.now().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    h.unchanged();
  });
});

describe('mounted magnetic edge-map positive and negative controls', () => {
  it.each([true, false])('samples a real synthetic edge map and bypasses snapping for Alt=%s', (altKey) => {
    const h = setup('feather-magnetic-lasso');
    const readback = h.useVerticalEdge();
    h.click([16, 16], { altKey: true });
    h.event('pointerMove', [36, 16], { altKey });
    act(() => vi.advanceTimersByTime(20));
    h.click([36, 16], { altKey });
    h.key('Alt', true, { altKey: true });
    h.click([36, 48], { altKey: true });
    h.click([16, 48], { altKey: true });
    h.key('Alt', false);
    expect(h.now().history).toHaveLength(1);
    h.key('Enter');
    expect(readback).toHaveBeenCalledTimes(1);
    expect(readback).toHaveBeenCalledWith(0, 0, SIZE.width, SIZE.height);
    const contour = points(active(h.now())!);
    expect(contour[0]).toEqual([16, 16]);
    expect(contour).toContainEqual([altKey ? 36 : 39, 16]);
    expect(contour).toContainEqual([36, 48]);
    expect(contour).toContainEqual([16, 48]);
    if (altKey) {
      const expected = pixelOracle((x, y) => x >= 16 && x < 36 && y >= 16 && y < 48);
      expect(effective(h.now())).toEqual(expected);
      assertReplay(h.now(), [expand(EMPTY), expected]);
    } else {
      // The snapped path is an actual edge-aware route; this only qualifies its
      // observed endpoint and continuity, not native edge routing equivalence.
      expect(contour.some(([x]) => x === 39)).toBe(true);
      assertReplay(h.now(), [expand(EMPTY), effective(h.now())]);
    }
    for (let i = 1; i < contour.length; i++)
      expect(Math.hypot(contour[i][0] - contour[i - 1][0], contour[i][1] - contour[i - 1][1])).toBeLessThanOrEqual(4);
    h.unchanged();
  });
});

describe('separate anchor and edge event controls', () => {
  it('polygonal committed anchor press takes precedence over combination modifiers', () => {
    const h = setup('polygonal-lasso');
    h.draw(PATH_A);
    const id = h.now().activeSelectionId;
    h.event('pointerDown', PATH_A[0], { altKey: true, shiftKey: true });
    h.event('pointerMove', [8, 8], { altKey: true, shiftKey: true });
    expect(h.now().history).toHaveLength(2);
    expect(effective(h.now())).toEqual(expand(A));
    h.event('pointerUp', [8, 8], { altKey: true, shiftKey: true });
    expect(h.now().activeSelectionId).toBe(id);
    expect(points(active(h.now())!)).toEqual([[8, 8], ...PATH_A.slice(1)]);
    expect(h.now().selections).toHaveLength(1);
    assertReplay(h.now(), [expand(EMPTY), expand(A), effective(h.now())]);
    expect(readDocumentGesture()).toBeNull();
    expect(readSelectionDragPreview()).toBeNull();
    h.unchanged();
  });
  it('freehand move outside then reenter without a leave event keeps the same draft and clamps the sample', () => {
    const h = setup('freehand-lasso');
    h.event('pointerDown', [16, 16]);
    h.event('pointerMove', [48, 16]);
    h.event('pointerMove', [85, 32]);
    h.event('pointerMove', [48, 48]);
    h.event('pointerMove', [16, 48]);
    expect(h.now().history).toHaveLength(1);
    expect(readDocumentGesture()).toMatchObject({ pointerId: 7 });
    h.event('pointerUp', [16, 48]);
    expect(points(active(h.now())!)).toEqual([
      [16, 16],
      [48, 16],
      [80, 32],
      [48, 48],
      [16, 48],
    ]);
    const expected = pixelOracle((x, y) => y >= 16 && y < 48 && x >= 16 && x < 80 - 2 * Math.abs(y - 32));
    expect(effective(h.now())).toEqual(expected);
    assertReplay(h.now(), [expand(EMPTY), expected]);
    expect(readDocumentGesture()).toBeNull();
    h.unchanged();
  });
  it('magnetic first-anchor click closes once, unlike classic polygonal lasso', () => {
    const h = setup('feather-magnetic-lasso');
    PATH_A.forEach((p) => h.click(p, { altKey: true }));
    expect(h.now().history).toHaveLength(1);
    h.click(PATH_A[0], { altKey: true });
    expect(h.now().history).toHaveLength(2);
    h.key('Enter');
    assertReplay(h.now(), [expand(EMPTY), expand(A)]);
    expect(h.now().selectionDraft.status).toBe('idle');
    h.unchanged();
  });
});
