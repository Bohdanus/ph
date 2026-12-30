import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import Crop from '../../components/ToolbarsRight/Crop/Crop.tsx';
import { CropToolArea } from '../../components/Main/CropToolArea.tsx';
import type { CropToolArgs } from '../crop.ts';

/** Delete Cropped Pixels as the user meets it: one commit for the panel's Apply and for Enter on the canvas. */
const RECT = { x1: 10, y1: 20, x2: 110, y2: 220 };

const apply = vi.hoisted(() => vi.fn<(...args: unknown[]) => boolean>());
const setToolArgs = vi.hoisted(() => vi.fn());
const tool = vi.hoisted(() => ({ toolArgs: {} as CropToolArgs }));
const store = vi.hoisted(() => ({
  containerRef: { current: null },
  toolOverlayRef: { current: null },
  canvasRef: { current: null },
  totalSize: { width: 800, height: 600 },
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  documentId: 'photo',
  layers: {} as Record<string, unknown>,
  history: [],
  historyIndex: 0,
  viewState: { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0 },
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [store, vi.fn()] }));
vi.mock('../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: tool.toolArgs, setToolArgs }),
}));
vi.mock('../../contexts/useLayer.ts', () => ({
  MAX_DOCUMENT_FRAME_AREA: 16_777_216,
  MAX_DOCUMENT_FRAME_SIDE: 4096,
  useLayers: () => ({ applyDocumentCrop: apply }),
}));
vi.mock('../../contexts/layer-renderer.ts', () => ({ drawLayersToCanvas: vi.fn(() => false) }));
vi.mock('../../hooks/useRect.ts', () => ({
  ROTATE_HANDLE_OFFSET: 36,
  computeOverlayColor: vi.fn(() => '#fff'),
  drawCropOverlay: vi.fn(),
  useRect: () => ({
    pointerHandlers: {},
    rectHandles: { redraw: vi.fn() },
    pointerState: {
      dimensionsRef: {
        current: {
          innerWidth: 800,
          innerHeight: 600,
          outerWidth: 800,
          outerHeight: 600,
          offsetX: 0,
          offsetY: 0,
          scale: 1,
        },
      },
      isMouseDown: { current: false },
    },
  }),
}));

const overlayCtxRef = { current: null };
const Both = () => (
  <>
    <Crop />
    <main data-keyboard-canvas="" tabIndex={-1}>
      <CropToolArea className="surface" overlayCtxRef={overlayCtxRef} />
    </main>
  </>
);

const pressEnter = (target: EventTarget = window) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
const clickApply = () => fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
const checkbox = () => screen.getByRole('checkbox', { name: 'Delete Cropped Pixels' });
const reason = () => screen.queryByTestId('crop-refusal')?.textContent ?? null;

let documents = 0;

beforeEach(() => {
  // A reported refusal outlives a render, so each test has its own document.
  store.documentId = `photo-${(documents += 1)}`;
  tool.toolArgs = { toolName: 'crop', rect: { ...RECT }, preRatioRect: null, aspectRatio: null };
  store.layers = {};
  store.historyIndex = 0;
  setToolArgs.mockReset();
  apply.mockReset();
  apply.mockReturnValue(true);
});

describe('Delete Cropped Pixels in the Crop tool', () => {
  it('is off until ticked, and ticking it publishes only that', () => {
    render(<Both />);
    expect(checkbox()).not.toBeChecked();

    fireEvent.click(checkbox());

    expect(setToolArgs).toHaveBeenCalledExactlyOnceWith({ ...tool.toolArgs, deleteCroppedPixels: true });
  });

  it.each([
    ['Apply', clickApply],
    ['Enter', pressEnter],
  ])('passes the option from %s and drops the draft once applied', (_, commit) => {
    tool.toolArgs.deleteCroppedPixels = true;
    render(<Both />);

    commit();

    expect(apply).toHaveBeenCalledExactlyOnceWith(RECT, 0, { deleteCropped: true, onRefused: expect.any(Function) });
    expect(setToolArgs).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rect: null, preRatioRect: null, deleteCroppedPixels: true })
    );
  });

  it.each([
    ['Apply', clickApply],
    ['Enter', pressEnter],
  ])('shows why %s was refused, keeps the draft, and forgets it with the next draft', (_, commit) => {
    tool.toolArgs.deleteCroppedPixels = true;
    apply.mockImplementation((...args) => {
      (args[2] as { onRefused: (text: string) => void }).onRefused('Finish the current edit.');
      return false;
    });
    const { rerender } = render(<Both />);
    expect(reason()).toBeNull();

    commit();

    expect(reason()).toBe('Finish the current edit.');
    expect(setToolArgs).not.toHaveBeenCalled();

    store.historyIndex = 1;
    rerender(<Both />);
    expect(reason()).toBeNull();
  });

  it('names a blocking layer before anything is pressed, only while the option is on', () => {
    store.layers = {
      a: { name: 'Sky', operations: [{ kind: 'layer-operation', args: { toolName: 'levels' } }] },
    };
    const { rerender } = render(<Both />);
    expect(reason()).toBeNull();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();

    tool.toolArgs = { ...tool.toolArgs, deleteCroppedPixels: true };
    rerender(<Both />);

    expect(reason()).toContain('"Sky"');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  it('reserves Enter for the crop surface while leaving the checkbox and other inputs alone', () => {
    render(
      <>
        <Both />
        <input aria-label="other" />
      </>
    );

    pressEnter(screen.getByLabelText('other'));
    expect(apply).not.toHaveBeenCalled();

    checkbox().focus();
    pressEnter(checkbox());
    expect(apply).not.toHaveBeenCalled();
    const canvas = screen.getByRole('main');
    canvas.focus();
    pressEnter(canvas);
    expect(apply).toHaveBeenCalledOnce();
  });
});
