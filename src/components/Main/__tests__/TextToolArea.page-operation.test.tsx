/**
 * The Text tool's box press while a semantic command holds the page, in any of its states: waiting behind an optional holder, holding, or
 * released and still draining a child (PEWORK-1672, PEMSG-11355). The real tool area, the real document claim and the real page scope;
 * only the rectangle tracking and the store are mocked, as in the tool area's own test.
 *
 * A press is claimed before `useRect` sees it. A held page refuses it (and says so once) before any box is placed, resized or rotated and
 * before an existing text layer is entered; a drag in flight keeps the claim until the hook has nothing pressed, so a command asked for
 * meanwhile is refused and a stale release cannot land over it; and the release itself gives the claim back before the implicit commit
 * it may cause, which refuses while a gesture is open.
 */
import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  beginHeavyResource,
  openPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type RefusalReason,
} from '../../../contexts/open-physical-scope.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  readDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
  holdsDocumentGesture,
} from '../../../hooks/document-gesture.ts';
import type { UseRectProps } from '../../../hooks/useRect.ts';
import { TextToolArea } from '../TextToolArea.tsx';

type TextArgs = {
  align: 'left';
  bold: boolean;
  color: string;
  fontFamily: string;
  fontSize: number;
  italic: boolean;
  lineHeight: number;
  text?: string;
  rect: { x1: number; y1: number; x2: number; y2: number } | null;
  toolName: 'text';
};

const h = vi.hoisted(() => ({
  setToolArgs: vi.fn(),
  setActiveLayer: vi.fn(),
  beginTextLayerEdit: vi.fn(),
  requestTextEditFocus: vi.fn(),
  commitDirtyTool: vi.fn(),
  rectPointerDown: vi.fn(),
  rectPointerMove: vi.fn(),
  rectPointerUp: vi.fn(),
  rectPointerCancel: vi.fn(),
  accepts: true,
  isMouseDown: { current: false },
  currentEdgeRef: { current: null as string | null },
  useRectProps: { current: null as UseRectProps | null },
  layers: {} as Record<string, unknown>,
}));

const makeArgs = (overrides: Partial<TextArgs> = {}): TextArgs => ({
  align: 'left',
  bold: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 16,
  italic: false,
  lineHeight: 1.2,
  rect: null,
  toolName: 'text',
  ...overrides,
});
let toolArgs: TextArgs = makeArgs();

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      toolOverlayRef: { current: document.createElement('canvas') },
      color: '#000000',
      get layers() {
        return h.layers;
      },
      activeLayerId: null,
      documentFrame: documentFrameFromSize({ width: 100, height: 100 }),
      totalSize: { width: 100, height: 100 },
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    get toolArgs() {
      return toolArgs;
    },
    setToolArgs: h.setToolArgs,
    requestTextEditFocus: h.requestTextEditFocus,
    isDocumentBacked: false,
  }),
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    commitDirtyTool: h.commitDirtyTool,
    setActiveLayer: h.setActiveLayer,
    beginTextLayerEdit: h.beginTextLayerEdit,
    publishSmallCapsTextDraftPreview: vi.fn(() => 'rendered'),
    clearSmallCapsTextDraftPreview: vi.fn(),
  }),
}));
vi.mock('../../../util/rect.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../util/rect.ts')>('../../../util/rect.ts');
  return { ...actual, calculateNewRect: vi.fn((args: { rect: unknown }) => args.rect) };
});
vi.mock('../../../hooks/useRect.ts', () => ({
  useRect: (props: UseRectProps) => {
    h.useRectProps.current = props;
    return {
      // The hook's own bookkeeping, reduced to what the claim reads: an accepted press leaves the pointer pressed until a release or
      // cancel, and a refused one leaves nothing pressed. The release runs the owner's `onChangeEnd` before it lets go, as the hook does.
      pointerHandlers: {
        onPointerDown: (event: { button?: number }) => {
          h.rectPointerDown(event);
          if (h.accepts && event.button === 0 && !h.isMouseDown.current) h.isMouseDown.current = true;
        },
        onPointerMove: h.rectPointerMove,
        onPointerUp: (event: unknown) => {
          h.rectPointerUp(event);
          if (h.isMouseDown.current) props.onChangeEnd?.({ x1: 30, y1: 30, x2: 60, y2: 50 });
          h.isMouseDown.current = false;
        },
        onPointerCancel: (event: unknown) => {
          h.rectPointerCancel(event);
          h.isMouseDown.current = false;
        },
      },
      rectHandles: { redraw: vi.fn(), clearSelection: vi.fn(), edgeAtPoint: () => null },
      pointerState: {
        currentEdgeRef: h.currentEdgeRef,
        isMouseDown: h.isMouseDown,
        getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
      },
    };
  },
}));

beforeEach(() => {
  for (const fn of [
    h.setToolArgs,
    h.setActiveLayer,
    h.beginTextLayerEdit,
    h.requestTextEditFocus,
    h.commitDirtyTool,
    h.rectPointerDown,
    h.rectPointerMove,
    h.rectPointerUp,
    h.rectPointerCancel,
  ])
    fn.mockReset();
  h.accepts = true;
  h.isMouseDown.current = false;
  h.currentEdgeRef.current = null;
  h.layers = {};
  toolArgs = makeArgs();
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
  const view = render(<TextToolArea overlayCtxRef={{ current: null }} />);
  return { ...view, area: view.container.firstElementChild as HTMLDivElement };
};

const existingTextLayer = () => ({
  id: 'text-1',
  name: 'Text 1',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 1,
  pos: { x: 0, y: 0, width: 40, height: 20 },
  presentationBounds: null,
  source: { kind: 'tool', args: makeArgs({ text: 'existing text', rect: { x1: 0, y1: 0, x2: 40, y2: 20 } }) },
  operations: [],
});

describe.each([
  'waiting behind an optional holder',
  'holding the page',
  'draining a child after it was released',
] as const)('a Text press while a command is %s', (phase) => {
  it('places no box: the hook never sees the press, nothing is written, no claim is opened, and it is said once', () => {
    const { area } = mount();
    const end = enter(phase);
    const told: Array<RefusalReason | undefined> = [];
    const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));

    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 20, clientY: 10 });

    expect(h.rectPointerDown).not.toHaveBeenCalled();
    expect(h.setToolArgs).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it('does not enter an existing text layer either: no layer is chosen, no edit begun, no focus asked for', () => {
    h.layers = { 'text-1': existingTextLayer() };
    const { area } = mount();
    const end = enter(phase);

    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 12, clientY: 8 });

    expect(h.setActiveLayer).not.toHaveBeenCalled();
    expect(h.beginTextLayerEdit).not.toHaveBeenCalled();
    expect(h.requestTextEditFocus).not.toHaveBeenCalled();
    expect(h.setToolArgs).not.toHaveBeenCalled();
    end();
  });

  it('is accepted by a fresh press once the command is over', () => {
    const { area } = mount();
    const end = enter(phase);
    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    expect(h.rectPointerDown).not.toHaveBeenCalled();
    end();

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });

    expect(h.rectPointerDown).toHaveBeenCalledTimes(1);
    expect(readDocumentGesture()).toEqual({ kind: 'text-box', pointerId: 7 });
  });
});

describe('a Text press that is not a press', () => {
  it('is left to the hook while a command holds the page: a context-menu click is neither claimed nor refused aloud', () => {
    const { area } = mount();
    const end = enter('holding the page');
    const told: Array<RefusalReason | undefined> = [];
    const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));

    fireEvent.pointerDown(area, { button: 2, pointerId: 7 });

    expect(told).toHaveLength(0);
    expect(h.rectPointerDown, 'the hook answers it, as it always did').toHaveBeenCalledTimes(1);
    stop();
    end();
  });
});

describe('a Text drag', () => {
  it('holds the document claim from the accepted press to its release, and a gesture asked for meanwhile is refused', () => {
    const { area } = mount();

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    expect(readDocumentGesture()).toEqual({ kind: 'text-box', pointerId: 7 });
    expect(claimDocumentGesture('paint-stroke', 9), 'first wins: nothing else starts over a live drag').toBe(false);

    fireEvent.pointerUp(area, { button: 0, pointerId: 7 });
    expect(isDocumentGestureOpen()).toBe(false);
    expect(claimDocumentGesture('paint-stroke', 9)).toBe(true);
    releaseDocumentGesture('paint-stroke', 9);
  });

  it('gives the claim back before its release commits an open draft, because that commit refuses while a gesture is open', () => {
    toolArgs = makeArgs({ text: 'Typed', rect: { x1: 0, y1: 0, x2: 20, y2: 10 } });
    let openDuringCommit: boolean | null = null;
    h.commitDirtyTool.mockImplementation(() => {
      openDuringCommit = isDocumentGestureOpen();
      return {};
    });
    const { area } = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 50, clientY: 50 });
    expect(isDocumentGestureOpen()).toBe(true);

    fireEvent.pointerUp(area, { button: 0, pointerId: 7, clientX: 55, clientY: 52 });

    expect(h.commitDirtyTool, 'placing a second box commits the open draft first').toHaveBeenCalledTimes(1);
    expect(openDuringCommit, 'and the drag\u2019s own claim did not refuse it').toBe(false);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('is refused when another gesture already holds the document, and never reaches the hook', () => {
    const { area } = mount();
    expect(claimDocumentGesture('rectangular-selection', 3)).toBe(true);

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });

    expect(h.rectPointerDown).not.toHaveBeenCalled();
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

  it('gives the claim back for a press that only entered an existing text layer, which no release will follow', () => {
    h.layers = { 'text-1': existingTextLayer() };
    h.setActiveLayer.mockReturnValue(true);
    const { area } = mount();

    fireEvent.pointerDown(area, { button: 0, pointerId: 7, clientX: 12, clientY: 8 });

    expect(h.beginTextLayerEdit).toHaveBeenCalledWith('text-1');
    expect(h.rectPointerDown).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('gives the claim back for a press the hook refused, so the keyboard is not left dead', () => {
    const { area } = mount();
    h.accepts = false;

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });

    expect(h.rectPointerDown).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('claims nothing for a press that is not the primary button, and keeps its claim through a second pointer', () => {
    const { area } = mount();
    fireEvent.pointerDown(area, { button: 2, pointerId: 7 });
    expect(isDocumentGestureOpen()).toBe(false);

    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    fireEvent.pointerDown(area, { button: 0, pointerId: 8 });

    expect(readDocumentGesture()).toEqual({ kind: 'text-box', pointerId: 7 });
  });
});

describe('a second finger or button during a Text press (PEWORK-2234)', () => {
  const placedKind = () => (h.setToolArgs.mock.calls.at(-1)![0] as { kind?: string }).kind;

  it.each([
    ['a far second finger does not turn a click into a paragraph', 0, 1, 40, 'point'],
    ['a second finger near the release does not turn a drag into a click', 0, 15, 15, 'paragraph'],
  ] as const)('%s', (_name, press, release, second, kind) => {
    const { area } = mount();

    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: press, clientY: 0 });
    fireEvent.pointerDown(area, { button: 0, pointerId: 2, clientX: second, clientY: 0 });
    fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: release, clientY: 0 });

    expect(placedKind()).toBe(kind);
  });

  it.each([
    ['a second finger', { button: 0, pointerId: 2 }],
    ['another button', { button: 2, pointerId: 1 }],
  ])('%s on committed text neither selects nor edits it', (_name, pointer) => {
    h.layers = { 'text-1': existingTextLayer() };
    const { area } = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 80, clientY: 80 });

    fireEvent.pointerDown(area, { ...pointer, clientX: 10, clientY: 10 });

    expect(h.setActiveLayer).not.toHaveBeenCalled();
    expect(h.beginTextLayerEdit).not.toHaveBeenCalled();
    expect(h.requestTextEditFocus).not.toHaveBeenCalled();
  });
});

describe('a Text drag whose claim was taken from it', () => {
  it.each([
    ['move', (area: HTMLElement) => fireEvent.pointerMove(area, { pointerId: 7 })],
    ['release', (area: HTMLElement) => fireEvent.pointerUp(area, { button: 0, pointerId: 7 })],
  ])('answers its %s as a cancellation and leaves the successor alone', (_name, report) => {
    const { area } = mount();
    fireEvent.pointerDown(area, { button: 0, pointerId: 7 });
    resetDocumentGestures();
    const successor = { current: null };
    claimDocumentGesture('text-box', 7, successor);

    report(area);

    expect(h.rectPointerMove).not.toHaveBeenCalled();
    expect(h.rectPointerUp).not.toHaveBeenCalled();
    expect(h.rectPointerCancel).toHaveBeenCalledTimes(1);
    expect(holdsDocumentGesture(successor.current)).toBe(true);
  });
});
