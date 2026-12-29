// PEWORK-1836: what the mounted filter dialog does when its commit rejects instead of answering. `submit` marks the
// dialog busy and awaits `ok()` with nothing to catch a rejection, so before publication OK and Cancel stay disabled and
// nothing says what happened. After publication the session finds itself stale and closes itself with the accepted
// pixels kept. The dialog cannot tell the two apart from the error, so, as the recovered PEWORK-1240 cases beside this
// file have it, it must not commit again and must ask the user to check the document.
//
// The real dialog, session and store run. The fault is injected at `updateLayerByTool`, the port the commit publishes
// through, and the GPU is stubbed present (jsdom has none). The `it.fails` cases pin the defect; drop `.fails` once the
// dialog handles the rejection. A hook that throws also satisfies `it.fails`, and the ordinary cases share each hook.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { forgetFilterDialogParamsForTests } from '../../../hooks/useFilterDialog.ts';
import { toolProcessors } from '../../../tools/toolProcessors.ts';
import FilterDialog from '../FilterDialog.tsx';

vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const fault = vi.hoisted(() => ({ at: null as 'before publication' | 'after publication' | null }));

vi.mock('../../../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useLayer.ts')>();
  return {
    ...actual,
    useLayers: () => {
      const layers = actual.useLayers();
      return {
        ...layers,
        updateLayerByTool: async (...args: Parameters<typeof layers.updateLayerByTool>) => {
          if (fault.at === 'before publication') throw new Error(fault.at);
          const published = await layers.updateLayerByTool(...args);
          if (fault.at === 'after publication') throw new Error(fault.at);
          return published;
        },
      };
    },
  };
});

vi.mock('../../../hooks/useFilterDialog.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/useFilterDialog.ts')>();
  return {
    ...actual,
    useFilterDialog: (options: Parameters<typeof actual.useFilterDialog>[0]) =>
      actual.useFilterDialog({ ...options, gpuAvailable: () => true, gpuMaxSide: () => 16384 }),
  };
});

const SIZE = { width: 16, height: 12 };

type Editor = { store: ReturnType<typeof useStore>[0]; layers: ReturnType<typeof useLayers> };

function Shell({ open, onClose, editorRef }: { open: boolean; onClose: () => void; editorRef: { current: Editor } }) {
  const [store] = useStore();
  const layers = useLayers();
  const [closed, setClosed] = useState(false);
  useLayoutEffect(() => {
    editorRef.current = { store, layers };
  });
  if (!open || closed) return null;
  return (
    <FilterDialog
      type="blur.gaussian"
      onClose={() => {
        onClose();
        setClosed(true);
      }}
    />
  );
}

let editorRef: { current: Editor };
let spy: MockInstance;
let rejected: unknown[];
const onRejection = (reason: unknown) => void rejected.push(reason);

/** Leaks other than the injected fault: none may hide behind the listener. */
const strays = () => rejected.filter((reason) => !(reason instanceof Error && reason.message.endsWith('publication')));
const history = () => editorRef.current.store.history.length;
const okButton = () => screen.getByTestId('filter-dialog-ok');
const cancelButton = () => screen.getByTestId('filter-dialog-cancel');
const dialog = () => screen.queryByRole('dialog');

async function press(element: Element) {
  await act(async () => {
    fireEvent.click(element);
    // Long enough for the commit to settle and for the process to report a rejection nobody handled.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
}

/** A white background under one black layer, that layer active, and Gaussian Blur opened on it. */
beforeEach(() => {
  fault.at = null;
  rejected = [];
  // Holding a listener keeps the runner from failing the whole run on the leak the cases below observe.
  process.on('unhandledRejection', onRejection);
  forgetFilterDialogParamsForTests();
  spy = vi
    .spyOn(toolProcessors.filter, 'imageProcessor')
    .mockImplementation(() => () => [new OffscreenCanvas(SIZE.width, SIZE.height)]);

  editorRef = { current: null as unknown as Editor };
  const onClose = vi.fn();
  const view = render(
    <StoreProvider>
      <Shell open={false} onClose={onClose} editorRef={editorRef} />
    </StoreProvider>
  );
  act(() => {
    editorRef.current.store.canvasRef.current = document.createElement('canvas');
    editorRef.current.store.toolOverlayRef.current = document.createElement('canvas');
    editorRef.current.store.previewLayers.current = {};
  });
  act(() => {
    editorRef.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  const background = Object.keys(editorRef.current.store.layers)[0]!;
  act(() => {
    editorRef.current.layers.createBlankLayer(
      { color: '#000000', opacity: 1, pos: { x: 0, y: 0, ...SIZE } },
      false,
      background
    );
  });
  act(() => {
    editorRef.current.layers.setActiveLayer(
      Object.keys(editorRef.current.store.layers).find((id) => id !== background)!
    );
  });
  view.rerender(
    <StoreProvider>
      <Shell open onClose={onClose} editorRef={editorRef} />
    </StoreProvider>
  );
  expect(okButton()).toBeEnabled();
});

afterEach(() => {
  process.off('unhandledRejection', onRejection);
  spy.mockRestore();
});

describe('a filter commit that answers', () => {
  it('records one History entry and closes', async () => {
    const before = history();

    await press(okButton());

    expect([history() - before, dialog(), rejected]).toEqual([1, null, []]);
  });
});

describe('a filter commit that rejects before publishing', () => {
  let before: number;

  beforeEach(async () => {
    before = history();
    fault.at = 'before publication';
    await press(okButton());
    expect([history() - before, dialog() !== null]).toEqual([0, true]);
  });

  it('records nothing and still closes on Escape', () => {
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    expect([history() - before, dialog(), strays()]).toEqual([0, null, []]);
  });

  it.fails('handles the rejection', () => {
    expect(rejected).toEqual([]);
  });

  it('cannot commit a second time from the same dialog', async () => {
    fault.at = null;

    await press(okButton());

    expect(history() - before).toBe(0);
  });

  it.fails('gives Cancel back', async () => {
    await press(cancelButton());

    expect(dialog()).toBeNull();
  });

  it.fails('asks the user to check the document', () => {
    expect(screen.getByTestId('filter-dialog-status').textContent).toMatch(/check.*document/i);
  });
});

describe('a filter commit that rejects after publishing', () => {
  let before: number;

  beforeEach(async () => {
    before = history();
    fault.at = 'after publication';
    await press(okButton());
  });

  // The commit moved the History index, so the session finds itself stale and closes: no retry is possible.
  it('keeps the one accepted entry, and the dialog closes', () => {
    expect([history() - before, dialog(), strays()]).toEqual([1, null, []]);
  });

  it.fails('handles the rejection', () => {
    expect(rejected).toEqual([]);
  });
});
