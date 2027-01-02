// PEWORK-2233: a right or middle press with the marquee starts no gesture, so it must not leave a selection draft that no
// release will ever finish. The real store and the real rectangle hook are mounted.
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useApp } from '../../../hooks/useApp.ts';
import { readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { RectangularSelectionToolArea } from '../RectangularSelectionToolArea.tsx';

vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));

const probe = {} as {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  app: ReturnType<typeof useApp>;
};
function Probe() {
  const [store, dispatch] = useStore();
  const app = useApp();
  useLayoutEffect(() => {
    Object.assign(probe, { store, dispatch, app });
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

describe('a marquee press that is not the primary button', () => {
  let area: HTMLElement;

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
      probe.app.setBlankImage({ color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true });
    });
    await flush();
    area = view.container.querySelector<HTMLElement>('.marquee-under-test')!;
    // No workspace is mounted: the area itself stands in for the element pointer positions are measured against.
    (probe.store.containerRef as { current: HTMLElement | null }).current = area;
    vi.spyOn(area, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 50, 40));
    Object.defineProperties(area, {
      clientWidth: { value: 50 },
      clientHeight: { value: 40 },
      offsetWidth: { value: 50 },
      offsetHeight: { value: 40 },
      // Without capture the hook refuses every press, the primary one included.
      setPointerCapture: { value: () => undefined },
      releasePointerCapture: { value: () => undefined },
      hasPointerCapture: { value: () => true },
    });
  });

  afterEach(cleanup);

  it.each([
    ['right', 2],
    ['middle', 1],
  ])('leaves the draft, the claim and the history alone for a %s press', async (_name, button) => {
    const before = live();

    fireEvent.pointerDown(area, { button, pointerId: 1, clientX: 5, clientY: 5 });

    expect(live().selectionDraft).toBe(before.selectionDraft);
    expect(live().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
    fireEvent.pointerUp(area, { button, pointerId: 1, clientX: 5, clientY: 5 });
    await flush();
    expect(live().selectionDraft.status).toBe('idle');
    expect(live().history).toBe(before.history);
    expect(live().selections).toBe(before.selections);
  });

  it('keeps another tool’s draft exactly as it was', () => {
    act(() => probe.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'freehand-lasso' } }));
    const draft = live().selectionDraft;

    fireEvent.pointerDown(area, { button: 2, pointerId: 1, clientX: 5, clientY: 5 });

    expect(live().selectionDraft).toBe(draft);
  });

  it('still drafts for the primary press that follows and accepts one selection', async () => {
    fireEvent.pointerDown(area, { button: 2, pointerId: 1, clientX: 5, clientY: 5 });
    fireEvent.pointerUp(area, { button: 2, pointerId: 1, clientX: 5, clientY: 5 });

    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 5, clientY: 5 });
    expect(live().selectionDraft.status).toBe('draft');
    fireEvent.pointerMove(area, { button: 0, buttons: 1, pointerId: 1, clientX: 25, clientY: 20 });
    await flush();
    fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 25, clientY: 20 });
    await flush();

    expect(live().selections).toHaveLength(1);
    expect(live().selectionDraft.status).toBe('idle');
    expect(readDocumentGesture()).toBeNull();
  });
});
