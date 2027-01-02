/**
 * The Crop tool's box press and its window Escape while a semantic command holds the page, in any of its states: waiting behind an
 * optional holder, holding, or released and still draining a child (PEWORK-1672, PEMSG-11355, PEMSG-11356). The real tool area, the real
 * document claim and the real page scope; only the rectangle tracking and the store are mocked, as in the tool area's own test.
 *
 * A press is claimed before `useRect` sees it: a held page refuses it (and says so once) before anything is tracked, captured or
 * previewed, and a drag in flight keeps the claim until the hook has nothing pressed, so a command asked for meanwhile is refused and
 * a stale release cannot land over it.
 */
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  beginHeavyResource,
  openPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type RefusalReason,
} from '../../../contexts/open-physical-scope.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  readDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
  holdsDocumentGesture,
} from '../../../hooks/document-gesture.ts';
import { CropToolArea } from '../CropToolArea.tsx';

const setToolArgsMock = vi.hoisted(() => vi.fn());
const pressed = vi.hoisted(() => ({ current: false }));
const hook = vi.hoisted(() => ({ accepts: true }));
const handlers = vi.hoisted(() => ({
  onPointerDown: vi.fn(),
  onPointerMove: vi.fn(),
  onPointerUp: vi.fn(),
  onPointerCancel: vi.fn(),
}));
const cropArgs = vi.hoisted(() => ({
  toolArgs: {
    toolName: 'crop' as const,
    rect: { x1: 10, y1: 10, x2: 200, y2: 120 } as { x1: number; y1: number; x2: number; y2: number } | null,
    preRatioRect: null as null,
    aspectRatio: null as null,
  },
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      toolOverlayRef: { current: document.createElement('canvas') },
      canvasRef: { current: document.createElement('canvas') },
      totalSize: { width: 800, height: 600 },
      viewState: { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0 },
      documentFrame: { x: 0, y: 0, width: 800, height: 600 },
      layers: {},
      history: [],
      historyIndex: 0,
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: cropArgs.toolArgs, setToolArgs: setToolArgsMock }),
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  MAX_DOCUMENT_FRAME_AREA: 16_777_216,
  MAX_DOCUMENT_FRAME_SIDE: 4096,
  useLayers: () => ({ applyDocumentCrop: vi.fn(() => true) }),
}));
vi.mock('../../../contexts/layer-renderer.ts', () => ({ drawLayersToCanvas: vi.fn((): boolean => false) }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));
vi.mock('../../../hooks/useRect.ts', () => ({
  ROTATE_HANDLE_OFFSET: 36,
  computeOverlayColor: vi.fn(() => 'rgba(255, 255, 255, 0.8)'),
  drawCropOverlay: vi.fn(),
  // The hook's own bookkeeping, reduced to what the claim reads: an accepted press leaves the pointer pressed until a release or cancel
  // that names the pointer it tracks, and a refused one leaves nothing pressed.
  useRect: () => ({
    pointerHandlers: {
      onPointerDown: (event: { button?: number }) => {
        handlers.onPointerDown(event);
        if (hook.accepts && event.button === 0 && !pressed.current) pressed.current = true;
      },
      onPointerMove: handlers.onPointerMove,
      onPointerUp: (event: unknown) => {
        handlers.onPointerUp(event);
        pressed.current = false;
      },
      onPointerCancel: (event: unknown) => {
        handlers.onPointerCancel(event);
        pressed.current = false;
      },
    },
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
      isMouseDown: pressed,
    },
  }),
}));

beforeEach(() => {
  setToolArgsMock.mockClear();
  for (const fn of Object.values(handlers)) fn.mockClear();
  pressed.current = false;
  hook.accepts = true;
  cropArgs.toolArgs.rect = { x1: 10, y1: 10, x2: 200, y2: 120 };
});

afterEach(() => {
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
});

type Phase = 'waiting behind an optional holder' | 'holding the page' | 'draining a child after it was released';

/** Puts the page into the phase, and answers what ends it. */
function enter(phase: Phase) {
  const scope = openPhysicalScope();
  const earlier =
    phase === 'waiting behind an optional holder'
      ? scope.holdHeavy('background presentation', { optional: true })
      : null;
  const taken = scope.holdOperation('undo');
  if (!('held' in taken)) throw new Error(`the operation was refused: ${taken.refused}`);
  const operation = taken.held;
  if (phase === 'draining a child after it was released') {
    const child = beginHeavyResource(operation.owner);
    if (!child) throw new Error('the child was not attached');
    child.start();
    operation.release();
    return () => child.finish();
  }
  return () => {
    operation.release();
    earlier?.();
  };
}

const mount = () => {
  const view = render(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);
  return { ...view, area: view.container.firstElementChild as HTMLDivElement };
};

describe.each([
  'waiting behind an optional holder',
  'holding the page',
  'draining a child after it was released',
] as const)('a Crop press while a command is %s', (phase) => {
  it('reaches nothing of the rectangle tracking, opens no claim, and says so once', () => {
    const { area } = mount();
    const end = enter(phase);
    const told: Array<RefusalReason | undefined> = [];
    const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));

    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 20, clientY: 10 });

    expect(handlers.onPointerDown, 'the hook never saw the press').not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it('is accepted by a fresh press once the command is over', () => {
    const { area } = mount();
    const end = enter(phase);
    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    expect(handlers.onPointerDown).not.toHaveBeenCalled();
    end();

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });

    expect(handlers.onPointerDown).toHaveBeenCalledTimes(1);
    expect(readDocumentGesture()).toEqual({ kind: 'crop-box', pointerId: 7 });
  });

  it('leaves the draft, and the key, alone when Escape arrives: it is the command\u2019s cancel, not the Crop\u2019s', () => {
    mount();
    const end = enter(phase);
    const reached = vi.fn();
    document.addEventListener('keydown', reached);

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => void document.body.dispatchEvent(event));

    expect(setToolArgsMock, 'the draft was not cleared').not.toHaveBeenCalled();
    expect(event.defaultPrevented, 'the key was not swallowed').toBe(false);
    expect(reached, 'it went on to whoever cancels the command').toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', reached);
    end();
  });
});

describe('a Crop drag', () => {
  it('holds the document claim from the accepted press to its release, and a gesture asked for meanwhile is refused', () => {
    const { area } = mount();

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    expect(readDocumentGesture()).toEqual({ kind: 'crop-box', pointerId: 7 });
    expect(claimDocumentGesture('paint-stroke', 9), 'first wins: nothing else starts over a live drag').toBe(false);

    fireEvent.pointerUp(area, { button: 0, pointerId: 7 });
    expect(isDocumentGestureOpen()).toBe(false);
    expect(claimDocumentGesture('paint-stroke', 9)).toBe(true);
    releaseDocumentGesture('paint-stroke', 9);
  });

  it('is refused when another gesture already holds the document, and never reaches the hook', () => {
    const { area } = mount();
    expect(claimDocumentGesture('rectangular-selection', 3)).toBe(true);

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });

    expect(handlers.onPointerDown).not.toHaveBeenCalled();
    expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 3 });
  });

  it.each([
    ['is cancelled', (area: HTMLElement) => fireEvent.pointerCancel(area, { pointerId: 7 })],
    ['loses its pointer capture', (area: HTMLElement) => fireEvent.lostPointerCapture(area, { pointerId: 7 })],
  ])('gives the claim back when it %s', (_name, end) => {
    const { area } = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    expect(isDocumentGestureOpen()).toBe(true);

    end(area);

    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('gives the claim back when the tool area unmounts mid-drag', () => {
    const { area, unmount } = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    expect(isDocumentGestureOpen()).toBe(true);

    unmount();

    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('gives the claim back for a press the hook refused, so the keyboard is not left dead', () => {
    const { area } = mount();
    hook.accepts = false;

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });

    expect(handlers.onPointerDown).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('claims nothing for a press that is not the primary button', () => {
    const { area } = mount();

    fireEvent.pointerDown(area, { button: 2, pointerId: 7 });

    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('keeps its claim through the events of a second pointer, which is not its own', () => {
    const { area } = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });

    fireEvent.pointerDown(area, { button: 0, pointerId: 8 });

    expect(readDocumentGesture()).toEqual({ kind: 'crop-box', pointerId: 7 });
    expect(handlers.onPointerDown, 'the hook answers the second pointer, as before').toHaveBeenCalledTimes(2);
  });
});

describe('a Crop press that is not a press', () => {
  it('is left to the hook while a command holds the page: a context-menu click is neither claimed nor refused aloud', () => {
    const { area } = mount();
    const end = enter('holding the page');
    const told: Array<RefusalReason | undefined> = [];
    const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));

    fireEvent.pointerDown(area, { button: 2, pointerId: 7 });

    expect(told).toHaveLength(0);
    expect(handlers.onPointerDown, 'the hook answers it, as it always did').toHaveBeenCalledTimes(1);
    stop();
    end();
  });
});

describe('Crop Escape when no command holds the page', () => {
  it('still clears the draft and takes the key, as before', () => {
    mount();

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => void document.body.dispatchEvent(event));

    expect(setToolArgsMock).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('a Crop drag whose claim was taken from it', () => {
  it.each([
    ['move', (area: HTMLElement) => fireEvent.pointerMove(area, { pointerId: 7 })],
    ['release', (area: HTMLElement) => fireEvent.pointerUp(area, { button: 0, pointerId: 7 })],
  ])('answers its %s as a cancellation and leaves the successor alone', (_name, report) => {
    const { area } = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    resetDocumentGestures();
    const successor = { current: null };
    claimDocumentGesture('crop-box', 7, successor);

    report(area);

    expect(handlers.onPointerMove).not.toHaveBeenCalled();
    expect(handlers.onPointerUp).not.toHaveBeenCalled();
    expect(handlers.onPointerCancel).toHaveBeenCalledTimes(1);
    expect(holdsDocumentGesture(successor.current)).toBe(true);
  });
});
