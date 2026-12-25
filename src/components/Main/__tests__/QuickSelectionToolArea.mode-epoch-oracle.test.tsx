// Goes in: src/components/Main/__tests__/QuickSelectionToolArea.mode-epoch-oracle.test.tsx (new file under src/, no registration needed).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { Point } from '../../../contexts/general-types.ts';
import { QuickSelectionToolArea } from '../QuickSelectionToolArea.tsx';
import { createQuickSelectionAccumulator, growAlongStroke } from '../../../tools/quickSelection.ts';
import { appendBrushDabCenters, createBrushDabCenterSampler } from '../../../util/brush-engine.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';

/**
 * A real drag through the mounted tool, with Alt and Shift pressed and released mid-stroke, must select exactly what a
 * cache-free ordered oracle selects: every seed of every dab, in order, in the mode of the event that produced it.
 * It must still end in one undoable commit.
 */

const SIZE = { width: 50, height: 50 };

const dispatchMock = vi.hoisted(() => vi.fn());
// The tool refuses a press when the store's selections are a different array from the one it rendered with.
const noSelections = vi.hoisted(() => [] as never[]);
const createQuickSelectionPolygonMock = vi.hoisted(() => vi.fn());
const sourceCanvas = vi.hoisted(() => document.createElement('canvas'));
const pointerState = vi.hoisted(() => ({ activePointerId: null as number | null }));
const at = vi.hoisted(() => ({ point: { x: 0, y: 0 } }));
const toolState = vi.hoisted(
  (): {
    toolArgs: { size: number; tolerance: number; mode: 'add' | 'subtract'; alpha: number; toolName: 'quick-selection' };
  } => ({
    toolArgs: { size: 3, tolerance: 0, mode: 'add', alpha: 1, toolName: 'quick-selection' },
  })
);

vi.mock('../../../tools/quickSelection.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../tools/quickSelection.ts')>(
    '../../../tools/quickSelection.ts'
  );
  createQuickSelectionPolygonMock.mockImplementation(actual.createQuickSelectionPolygon);
  return { ...actual, createQuickSelectionPolygon: createQuickSelectionPolygonMock, rasterizeSelectionState: vi.fn() };
});

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      canvasRef: { current: sourceCanvas },
      containerRef: { current: document.createElement('div') },
      getCurrentState: () => ({
        documentId: 'doc',
        documentRevision: 0,
        history: [],
        historyIndex: 0,
        branchRevision: 0,
        activeSelectionId: null,
        selections: noSelections,
        totalSize: SIZE,
        documentFrame: null,
      }),
      selections: noSelections,
      activeSelectionId: null,
      selectionCleared: null,
      totalSize: SIZE,
      documentFrame: null,
      history: [],
      documentId: 'doc',
      documentRevision: 0,
      historyIndex: 0,
      branchRevision: 0,
      renderSelector: { source: 'legacy' },
    },
    dispatchMock,
  ],
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: (name: string) => (name === 'quick-selection' ? toolState.toolArgs : null) }),
}));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointerId !== null) return false;
      pointerState.activePointerId = event.pointerId;
      return true;
    }),
    isPointerMoveValid: vi.fn(() => true),
    isPointerUpValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointerId !== event.pointerId) return false;
      pointerState.activePointerId = null;
      return true;
    }),
    releasePointer: vi.fn(() => void (pointerState.activePointerId = null)),
    getLocalCoords: () => at.point,
    isMouseDown: { current: false },
  }),
}));

let state = 1;
const random = () => (state = (Math.imul(state, 48271) >>> 0) % 0x7fffffff) / 0x7fffffff;
const below = (n: number) => Math.floor(random() * n);

function paletteImage(kind: number): ImageData {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let y = 0; y < SIZE.height; y++) {
    for (let x = 0; x < SIZE.width; x++) {
      const red = kind === 0 ? (Math.floor(y / 7) * 8 + Math.floor(x / 7)) * 5 : kind === 1 ? below(4) * 60 : x * 5;
      data.set([red, kind === 2 ? y * 5 : 0, 0, 255], (y * SIZE.width + x) * 4);
    }
  }
  return { data, width: SIZE.width, height: SIZE.height, colorSpace: 'srgb' } as ImageData;
}

type Mode = 'add' | 'subtract';
type Event = { point: Point; alt: boolean; shift: boolean };

/** The tool's rule: Shift alone adds, Alt alone subtracts, both or neither keep the tool's own mode. */
const modeOf = (event: Event, base: Mode): Mode =>
  event.shift && !event.alt ? 'add' : event.alt && !event.shift ? 'subtract' : base;

/** Every seed of every dab, in order, with no cache at all, grown into one accumulator. */
function oracleMask(events: Event[], base: Mode, size: number, image: ImageData, tolerance: number): Uint8Array {
  const centers = createBrushDabCenterSampler(size, 25);
  const accumulator = createQuickSelectionAccumulator(SIZE, null);
  const offsets =
    size < 2
      ? [[0, 0]]
      : [
          [0, 0],
          [0.4, 0],
          [-0.4, 0],
          [0, 0.4],
          [0, -0.4],
          [0.28, 0.28],
          [0.28, -0.28],
          [-0.28, 0.28],
          [-0.28, -0.28],
        ];
  events.forEach((event, index) => {
    const seeds = appendBrushDabCenters(centers, [event.point], index === events.length - 1).flatMap((center) =>
      offsets.map(([dx, dy]) => ({ x: center.x + size * dx!, y: center.y + size * dy! }))
    );
    growAlongStroke(accumulator, image, seeds, { tolerance, mode: modeOf(event, base) });
  });
  return accumulator.mask;
}

function randomEvents(count: number, modifiers: 'flips' | 'noise' | 'none', base: Mode): Event[] {
  const events: Event[] = [];
  let point = { x: random() * 50, y: random() * 50 };
  for (let i = 0; i < count; i++) {
    point =
      below(3) === 0
        ? { x: random() * 50, y: random() * 50 }
        : { x: point.x + (random() - 0.5) * 14, y: point.y + (random() - 0.5) * 14 };
    // `noise` presses the key that names the tool's own mode (Shift for Add, Alt for Subtract): the consumed mode never
    // changes. `flips` presses either, and sometimes both, which falls back to the tool's own mode.
    const noisy = below(2) === 0;
    const [alt, shift] =
      modifiers === 'flips'
        ? [below(3) === 0, below(3) === 0]
        : modifiers === 'noise'
          ? [base === 'subtract' && noisy, base === 'add' && noisy]
          : [false, false];
    events.push({ point: { ...point }, alt, shift });
  }
  return events;
}

describe('QuickSelectionToolArea against a cache-free ordered oracle', () => {
  beforeEach(() => {
    resetDocumentGestures();
    dispatchMock.mockReset();
    createQuickSelectionPolygonMock.mockClear();
    pointerState.activePointerId = null;
    sourceCanvas.width = SIZE.width;
    sourceCanvas.height = SIZE.height;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetDocumentGestures();
  });

  it('selects what the oracle selects, and commits once, for strokes with Alt and Shift pressed and released mid-drag', () => {
    state = 20261225;
    const results = { strokes: 0, flipped: 0, committed: 0, mismatches: [] as string[] };
    for (let run = 0; run < 96; run++) {
      const image = paletteImage(run % 3);
      const base: Mode = run % 2 ? 'subtract' : 'add';
      const size = [1, 3, 9][run % 3]!;
      const tolerance = [0, 0, 40][run % 3]!;
      const modifiers = (['flips', 'flips', 'noise', 'none'] as const)[(run >> 1) % 4]!;
      toolState.toolArgs = { size, tolerance, mode: base, alpha: 1, toolName: 'quick-selection' };
      vi.spyOn(sourceCanvas, 'getContext').mockReturnValue({
        getImageData: vi.fn(() => image),
      } as unknown as CanvasRenderingContext2D);
      dispatchMock.mockReset();
      createQuickSelectionPolygonMock.mockClear();
      pointerState.activePointerId = null;
      resetDocumentGestures();

      // A subtract tool with nothing selected has nothing to take away until Shift or a later epoch adds something.
      const events = randomEvents(3 + below(8), modifiers, base);
      const view = render(<QuickSelectionToolArea overlayCtxRef={{ current: null }} className="area" />);
      const area = view.container.firstElementChild as HTMLDivElement;
      events.forEach((event, index) => {
        at.point = event.point;
        const init = { pointerId: 1, button: 0, altKey: event.alt, shiftKey: event.shift };
        if (index === 0) fireEvent.pointerDown(area, init);
        else if (index === events.length - 1) fireEvent.pointerUp(area, init);
        else fireEvent.pointerMove(area, init);
      });
      view.unmount();

      const expected = oracleMask(events, base, size, image, tolerance);
      const called = createQuickSelectionPolygonMock.mock.calls.at(-1)?.[0] as Uint8Array | undefined;
      const actual = called ?? new Uint8Array(SIZE.width * SIZE.height);
      const commits = dispatchMock.mock.calls.filter(
        ([action]) => (action as { type: string }).type === 'COMMIT_DOCUMENT_EDIT'
      ).length;
      const selected = expected.some((value) => value === 1);

      results.strokes++;
      if (events.some((event, i) => i > 0 && modeOf(event, base) !== modeOf(events[i - 1]!, base))) results.flipped++;
      if (commits === 1) results.committed++;
      if (Buffer.compare(Buffer.from(actual), Buffer.from(expected)) !== 0)
        results.mismatches.push(
          `run ${run} (${modifiers}, ${base}, size ${size}, tolerance ${tolerance}): masks differ`
        );
      if (commits !== (selected ? 1 : 0))
        results.mismatches.push(`run ${run}: ${commits} commits for a ${selected ? 'non-empty' : 'empty'} selection`);
    }
    expect(results.mismatches.slice(0, 4)).toEqual([]);
    // Not vacuous: plenty of real mode reversals and plenty of strokes that selected something.
    expect(results.strokes).toBe(96);
    expect(results.flipped).toBeGreaterThan(25);
    expect(results.committed).toBeGreaterThan(30);
  });
});
