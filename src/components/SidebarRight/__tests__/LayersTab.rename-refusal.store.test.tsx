/**
 * The name of a layer is edited in a contentEditable label, which React does not rewrite when the stored name did not
 * change. A rename the Store refuses must not stay on screen as a name the document does not have (PEWORK-1664).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '@/__tests__/fixtures/canvas.ts';
import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { StoreProvider, useStore } from '@/contexts/StoreContext.tsx';
import { claimDocumentGesture, resetDocumentGestures } from '@/hooks/document-gesture.ts';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '@/util/constants.ts';
import LayersTab from '../LayersTab.tsx';

vi.mock('@/contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({
    toolArgs: { toolName: 'move' },
    getToolArgs: () => ({ toolName: 'move' }),
    setToolArgs: () => undefined,
  }),
}));

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };

let api: ReturnType<typeof useStore>;
function Harness() {
  const current = useStore();
  useEffect(() => {
    api = current;
  });
  return <LayersTab />;
}

const live = () => api[0].getCurrentState();
const label = () => screen.getByTestId('layer-name');

function open() {
  render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  const layers = {
    a: {
      ...createMockLayer({ id: 'a', name: 'Sky', order: 0, isBedrock: false, pos: frame }),
      source: { kind: 'blank' as const, color: '#ffffff', opacity: 1, isBedrock: false as const, pos: frame },
    },
  };
  act(() =>
    api[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-rename',
        history: [
          { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'a',
          hasImage: true,
          totalSize: size,
          documentFrame: frame,
          fileName: 'a.png',
        },
      },
    })
  );
}

function type(name: string) {
  fireEvent.doubleClick(label());
  // The browser edits the text node in place, behind React.
  label().firstChild!.nodeValue = name;
}

const finish = () => fireEvent.blur(label());

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  vi.restoreAllMocks();
});

it('shows the stored name after a release refuses a rename, and takes the next one', () => {
  open();
  type('Sea');
  const raster = createMockImageBitmap(3, 3);
  const close = vi.mocked(raster.close).mockImplementation(() => void finish());
  act(() => {
    api[0].adoptLayerBitmaps([raster]);
    api[1]({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { layers: { a: { ...live().layers.a!, opacity: 0.5 } } },
        historyItem: { id: 'outer', actionName: SET_LAYER_OPACITY_ACTION, layerId: 'a', args: { opacity: 0.5 } },
      },
    });
  });
  expect(close).toHaveBeenCalledOnce();
  expect(live().layers.a?.name).toBe('Sky');
  expect(label().textContent).toBe('Sky');

  type('Sea');
  finish();
  expect(live().layers.a?.name).toBe('Sea');
  expect(label().textContent).toBe('Sea');
});

it('shows the stored name after an open document gesture refuses a rename', () => {
  open();
  type('Sea');
  expect(claimDocumentGesture('rectangular-selection', 1)).toBe(true);
  finish();
  expect(live().layers.a?.name).toBe('Sky');
  expect(label().textContent).toBe('Sky');
});

it('drops the spaces typed around an unchanged name', () => {
  open();
  type(' Sky ');
  finish();
  expect(live().history).toHaveLength(1);
  expect(label().textContent).toBe('Sky');
});
