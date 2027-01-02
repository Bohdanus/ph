// PEWORK-2301: a release that selects nothing new must leave the marquee where it was and write no History step.
// The real store and the real rectangle hook are mounted.
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useApp } from '../../../hooks/useApp.ts';
import { readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { useHistory } from '../../../contexts/useHistory.ts';
import { RectangularSelectionToolArea } from '../RectangularSelectionToolArea.tsx';

vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));

const probe = {} as {
  store: ReturnType<typeof useStore>[0];
  app: ReturnType<typeof useApp>;
  history: ReturnType<typeof useHistory>;
};
function Probe() {
  const [store] = useStore();
  const app = useApp();
  const history = useHistory();
  useLayoutEffect(() => {
    Object.assign(probe, { store, app, history });
  });
  return null;
}

const flush = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  });
const live = () => probe.store.getCurrentState();

type Point = [x: number, y: number];

describe('a marquee release that selects nothing new', () => {
  let area: HTMLElement;

  const pointer = (x: number, y: number, buttons = 1) => ({
    button: 0,
    buttons,
    pointerId: 1,
    clientX: x,
    clientY: y,
  });

  /** Press at the first point, travel through the rest, release at the last. */
  async function drag(...path: Point[]) {
    fireEvent.pointerDown(area, pointer(...path[0]));
    for (const point of path.slice(1)) {
      fireEvent.pointerMove(area, pointer(...point));
      await flush();
    }
    fireEvent.pointerUp(area, pointer(...path[path.length - 1], 0));
    await flush();
  }

  const cursorAt = (x: number, y: number) => {
    fireEvent.pointerMove(area, pointer(x, y, 0));
    fireEvent.pointerMove(area, pointer(x, y, 0));
    return area.style.cursor;
  };

  /** The edge handles of the square (10,10)-(30,30), which show a resize cursor only where the hook's frame is. */
  const handles = () => [cursorAt(10, 20), cursorAt(30, 20), cursorAt(20, 10), cursorAt(20, 30)];
  const AT_THE_SQUARE = ['ew-resize', 'ew-resize', 'ns-resize', 'ns-resize'];

  beforeEach(async () => {
    resetDocumentGestures();
    const view = render(
      <FileProvider>
        <StoreProvider>
          <CurrentToolProvider>
            <Probe />
            <RectangularSelectionToolArea className="marquee-under-test" />
          </CurrentToolProvider>
        </StoreProvider>
      </FileProvider>
    );
    await flush();
    act(() => {
      probe.app.setBlankImage({ color: '#ff0000', opacity: 1, size: { width: 100, height: 100 }, isBedrock: true });
    });
    await flush();
    area = view.container.querySelector<HTMLElement>('.marquee-under-test')!;
    // No workspace is mounted: the area itself stands in for the element pointer positions are measured against.
    (probe.store.containerRef as { current: HTMLElement | null }).current = area;
    vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100));
    Object.defineProperties(area, {
      clientWidth: { value: 100 },
      clientHeight: { value: 100 },
      offsetWidth: { value: 100 },
      offsetHeight: { value: 100 },
      setPointerCapture: { value: () => undefined },
      releasePointerCapture: { value: () => undefined },
      hasPointerCapture: { value: () => true },
    });
  });

  afterEach(cleanup);

  it('leaves no frame behind for a zero-area press on an image with no selection', async () => {
    const before = live();

    await drag([60, 20]);

    expect(live().selections).toBe(before.selections);
    expect(live().history).toBe(before.history);
    expect(live().selectionDraft.status).toBe('idle');
    expect(cursorAt(60, 20)).toBe('');
  });

  describe('with the square (10,10)-(30,30) selected', () => {
    beforeEach(async () => {
      await drag([10, 10], [30, 30]);
      expect(live().selections.map((selection) => selection.pos)).toEqual([{ x: 10, y: 10, width: 20, height: 20 }]);
      expect(handles()).toEqual(AT_THE_SQUARE);
    });

    const expectUntouched = (before: ReturnType<typeof live>) => {
      expect(live().selections).toBe(before.selections);
      expect(live().history).toBe(before.history);
      expect(live().historyIndex).toBe(before.historyIndex);
      expect(live().selectionDraft.status).toBe('idle');
      expect(readDocumentGesture()).toBeNull();
      expect(handles()).toEqual(AT_THE_SQUARE);
    };

    it.each<[string, Point[]]>([
      [
        'the right edge dragged onto the left one',
        [
          [30, 20],
          [10, 20],
        ],
      ],
      [
        'the bottom edge dragged onto the top one',
        [
          [20, 30],
          [20, 10],
        ],
      ],
      [
        'a width that rounds to nothing',
        [
          [30, 20],
          [10.2, 20],
        ],
      ],
      ['a press outside that never moves', [[60, 20]]],
      ['a click inside', [[20, 20]]],
      [
        'a drag out and back',
        [
          [20, 20],
          [45, 50],
          [20, 20],
        ],
      ],
      [
        'a move that rounds to the same place',
        [
          [20, 20],
          [20.3, 20.2],
        ],
      ],
      ['a handle released where it was pressed', [[30, 20]]],
    ])('keeps the selection, History and handles after %s', async (_name, path) => {
      const before = live();

      await drag(...path);

      expectUntouched(before);
    });

    it('keeps the redo step after a click inside', async () => {
      await drag([20, 20], [25, 20]);
      await act(async () => {
        await probe.history.undo();
      });
      await flush();
      const before = live();
      expect(before.history.length).toBeGreaterThan(before.historyIndex + 1);

      await drag([20, 20]);

      expect(live().history).toBe(before.history);
      expect(live().historyIndex).toBe(before.historyIndex);
    });

    it('still moves by one pixel as one History step', async () => {
      const before = live();

      await drag([20, 20], [21, 20]);

      expect(live().selections[0].pos).toEqual({ x: 11, y: 10, width: 20, height: 20 });
      expect(live().selections[0].metadata?.movedAtVersion).toBe(1);
      expect(live().history).toHaveLength(before.history.length + 1);
    });

    it('still resizes from the handle that refused a collapse', async () => {
      await drag([30, 20], [10, 20]);

      await drag([30, 20], [40, 20]);

      expect(live().selections[0].pos).toEqual({ x: 10, y: 10, width: 30, height: 20 });
    });
  });
});
