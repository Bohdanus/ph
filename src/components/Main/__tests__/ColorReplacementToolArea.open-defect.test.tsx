// FOLLOWUP: fails on purpose against the current implementation (each case is written as `it.fails`, so this file passes
// while the defect exists and goes red the day it is fixed; then change `it.fails` to `it`).
// Goes to: src/components/Main/__tests__/ColorReplacementToolArea.open-defect.test.tsx (a new file under src/: no registration entry is needed).
//
// Defect: the notice is stamped with the scope of the render that handles the pointer-up, not with the layer that was refused.
// A Color Replacement drag begun on an over-cap layer keeps its own layer (`gesture.layerId`) if the active layer changes before
// the release (a keyboard shortcut, say). The release then refuses the OLD layer, but the notice is raised under the NEW
// active layer's scope, so it says "this layer is larger" over a small layer that the user is looking at.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import { ColorReplacementToolArea } from '../ColorReplacementToolArea.tsx';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { fieldOf, stubPixelOffscreenCanvas } from '../../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = 8;

const storeState = vi.hoisted((): { layers: LayersRecord; activeLayerId: string | null } => ({
  layers: {},
  activeLayerId: null,
}));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: SIZE, height: SIZE },
      get layers() {
        return storeState.layers;
      },
      color: '#ff0000',
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      documentId: 'defect-document',
      documentRevision: 0,
      historyIndex: 0,
      branchRevision: 0,
      getCurrentState: () => ({
        color: '#ff0000',
        layers: storeState.layers,
        activeLayerId: storeState.activeLayerId,
        documentId: 'defect-document',
        documentRevision: 0,
        historyIndex: 0,
        branchRevision: 0,
        totalSize: { width: SIZE, height: SIZE },
        documentFrame: null,
      }),
      documentFrame: null,
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool: updates }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs, patchToolArgs: vi.fn() }),
}));
const mouseDown = { current: false };
// A STABLE function, as the real hook's is: a new one per render would make the area abandon its gesture on every re-render.
const releaseMockPointer = () => {
  mouseDown.current = false;
};
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => {
      mouseDown.current = true;
      return true;
    },
    isPointerMoveValid: () => true,
    isPointerUpValid: () => {
      mouseDown.current = false;
      return true;
    },
    releasePointer: releaseMockPointer,
    isMouseDown: mouseDown,
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const layerOfSize = (width: number, height: number, id: string) =>
  ({
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width, height, pixels: fieldOf(SIZE, [200, 200, 10]).data },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width, height },
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: { x: 0, y: 0, width, height } },
    operations: [],
  }) as unknown as Layer;

beforeEach(() => {
  resetDocumentGestures();
  stubPixelOffscreenCanvas();
  updates.mockClear();
  mouseDown.current = false;
});
afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Color Replacement notice scope (open defect)', () => {
  it.fails(
    'does not tell the user that the small active layer is too large when the drag began on another layer',
    () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const big = layerOfSize(3000, 3000, 'big');
      const small = layerOfSize(SIZE, SIZE, 'small');
      storeState.layers = { big, small };
      storeState.activeLayerId = 'big';
      toolState.toolArgs = {
        ...defaultSettings['color-replacement'],
        sampleColor: { r: 200, g: 200, b: 10, a: 255 },
        lineWidth: 4,
        smoothness: 0,
        limits: 'discontinuous',
      };
      const { container, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
      const area = container.firstElementChild as HTMLElement;

      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerMove(area, { clientX: 5, clientY: 5 });
      storeState.activeLayerId = 'small';
      rerender(<ColorReplacementToolArea className="area" />);
      fireEvent.pointerUp(area, { clientX: 5, clientY: 5 });

      expect(updates).not.toHaveBeenCalled();
      // Either no notice, or one that belongs to 'big'; never one over the small layer the user is looking at.
      expect(queryByRole('status')).toBeNull();
    }
  );
});
