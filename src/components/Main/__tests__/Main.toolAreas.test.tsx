import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { KeyboardEventsProvider, useKeyDownShortcut } from '../../../hooks/useKeyboardEvents.tsx';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, markRefusedBeforePublication } from '../../../contexts/open-decode-lane.ts';
import type { PsdDocument } from '../../../contexts/psd-utils.ts';
import type { ImageUploadResponse } from '../../../contexts/useFile.tsx';
import Main, { SELECTION_INTERACTION_MODES } from '../Main.tsx';
import { DummyToolArea } from '../DummyToolArea.tsx';
import type { ToolArgs, ToolName } from '../../../contexts/tool-types.ts';
import type { ViewState } from '../../../contexts/view-state.ts';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { isTemporaryHandActive, setTemporaryHandActive } from '../../../hooks/temporary-hand.ts';

/**
 * Tool-area routing and drop handling. DummyToolArea is the real component so
 * the "no tool" branch is observable, every other tool area is replaced by a
 * marker component.
 */

/**
 * Every render of `Main` in this file goes through the REAL discard guard.
 *
 * `Main` calls `useUnsavedChanges()` on its drop handler, so the provider is mounted rather
 * than the context mocked: it reads `useStore`, which this file already mocks, and the guard
 * under test is then the production one — `hasDiscardableWork` over the store, the shared
 * `ConfirmDialog`, and the real resolve-from-the-answer promise. The drop rows below drive the
 * dialog itself instead of stubbing `window.confirm`, which no longer exists on this path.
 *
 * It renders no DOM of its own (a context provider, plus the dialog when one is open), so every
 * `container.querySelectorAll('canvas')` count below is unaffected.
 */
const GuardedMain = () => (
  <UnsavedChangesProvider>
    <Main />
  </UnsavedChangesProvider>
);

const setBlankImage = vi.hoisted(() => vi.fn());
const setImageFromUpload = vi.hoisted(() => vi.fn());
/** The module-level import revision of `useApp`, held by the test so a replacement can "begin" at a chosen moment. */
const importRevision = vi.hoisted(() => ({ current: 0 }));
const openLoadImageDialog = vi.hoisted(() => vi.fn());
const openNewImageDialog = vi.hoisted(() => vi.fn());
const drawAllLayers = vi.hoisted(() => vi.fn());
const loadDocumentFile = vi.hoisted(() => vi.fn());
const themeState = vi.hoisted(() => ({ theme: 'light' as 'light' | 'dark' }));
const devicePixelRatioHarness = vi.hoisted(() => ({ value: 1 }));
const fitScaleHarness = vi.hoisted(() => ({ value: 1 }));

const storeState = vi.hoisted(
  () =>
    ({
      canvasRef: { current: null },
      containerRef: { current: null },
      toolOverlayRef: { current: null },
      rectOverlayRef: { current: null },
      selectionAntsOverlayRef: { current: null },
      hasImage: true,
      hasUnsavedChanges: false,
      currentArgs: { current: { toolName: 'brush' } as ToolArgs },
      // Read by `UnsavedChangesProvider` as `previewLayers.current`, so it has to be a REF like
      // `currentArgs` above: the guard counts the keys of `.current`, and a plain `{}` would
      // throw inside the predicate instead of describing the document. Empty means "no live tool
      // transaction", which is the default state of a document at rest.
      previewLayers: { current: {} },
      isWorkspaceShell: () => false,
      // The drop's approval (PEWORK-601) re-reads the store after the decode.
      getCurrentState: () => storeState,
      layers: {},
      selections: [],
      documentId: 'document-1',
      documentRevision: 0,
      toolName: 'reposition' as ToolName,
      viewState: {
        zoom: 1,
        fitScaleCompensation: 1,
        rotation: 0,
        panX: 0,
        panY: 0,
        fitToScreen: true,
        scrubbyZoomEnabled: true,
        showPixelGrid: true,
      },
      viewStateRef: { current: { zoom: 1, fitScaleCompensation: 1, rotation: 0, panX: 0, panY: 0, fitToScreen: true } },
      setViewState: vi.fn(),
      totalSize: { width: 640, height: 480 },
      documentFrame: { x: 0, y: 0, width: 640, height: 480 },
    }) as Record<string, unknown>
);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [storeState, vi.fn()],
}));

vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => ({ setBlankImage, setImageFromUpload }),
  documentImportRevision: () => importRevision.current,
}));
// The drop's decode custody is the real one (PEWORK-1504), over the mocked decoder.
const openLane = vi.hoisted(() => ({
  current: null as null | import('../../../contexts/open-decode-lane.ts').OpenDecodeLane,
}));
const decodeForOpen = vi.hoisted(
  () =>
    (
      file: File,
      isWanted: () => boolean,
      reservation?: import('../../../contexts/open-decode-lane.ts').OpenReservation | null
    ) =>
      openLane.current!.enter(file, isWanted, reservation)
);
const reserveOpen = vi.hoisted(() => () => openLane.current!.reserve());
vi.mock('../../../contexts/useFile.tsx', () => ({
  useFile: () => ({ openLoadImageDialog, openNewImageDialog, decodeForOpen, reserveOpen }),
}));
vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ drawAllLayers }) }));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => fitScaleHarness.value }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => devicePixelRatioHarness.value }));
const marker = vi.hoisted(() => {
  return (name: string) => {
    const Component = ({ className }: { className?: string }) =>
      createElement('div', { className, 'data-testid': `tool-area-${name}` });
    Component.displayName = name;
    return Component;
  };
});

/**
 * The in-place type editor, mocked in the same style as its siblings and with one deliberate
 * difference: its test id is OUTSIDE the `tool-area-` namespace.
 *
 * `TextEditOverlay` is not one of the routing table's `else if` branches — `Main` renders it
 * beside the area, gated on the text mode — so putting it in `TOOL_AREA_IDS` would make the
 * "exactly one tool area" count two for the text tool. A `text-edit-overlay-marker` id is
 * readable by neither the count nor `toolAreaTestId()`, so the count for `'text'` stays 1 and
 * the overlay's own presence is still observable. The real component is what throws here: it
 * calls `useCurrentTool()`, and this file mounts no `CurrentToolProvider`.
 */
const overlayMarker = vi.hoisted(() => {
  const Component = () => createElement('div', { 'data-testid': 'text-edit-overlay-marker' });
  Component.displayName = 'TextEditOverlay';
  return Component;
});

vi.mock('../../../contexts/ThemeContext.tsx', () => ({ useTheme: () => themeState }));
vi.mock('../../../contexts/image-load-save-utils.ts', () => ({ loadDocumentFile }));

vi.mock('../MoveToolArea.tsx', () => ({ MoveToolArea: marker('move') }));
vi.mock('../CropToolArea.tsx', () => ({ CropToolArea: marker('crop') }));
vi.mock('../DrawToolArea.tsx', () => ({ DrawToolArea: marker('draw') }));
vi.mock('../ShapeToolArea.tsx', () => ({ ShapeToolArea: marker('shape') }));
vi.mock('../TextToolArea.tsx', () => ({ TextToolArea: marker('text') }));
vi.mock('../PolygonClickToolArea.tsx', () => ({ PolygonClickToolArea: marker('lasso') }));
vi.mock('../FeatherMagneticLassoToolArea.tsx', () => ({
  FeatherMagneticLassoToolArea: marker('feather-magnetic-lasso'),
}));
vi.mock('../MagicWandToolArea.tsx', () => ({ MagicWandToolArea: marker('magic-wand') }));
vi.mock('../RectangularSelectionToolArea.tsx', () => ({
  RectangularSelectionToolArea: marker('rectangular-selection'),
}));
vi.mock('../EllipticalSelectionToolArea.tsx', () => ({
  EllipticalSelectionToolArea: marker('elliptical-selection'),
}));
vi.mock('../QuickSelectionToolArea.tsx', () => ({ QuickSelectionToolArea: marker('quick-selection') }));
// Its own area, not `DrawToolArea`: the Color Replacement is a click-to-sample followed by a
// drag, and it commits to the ACTIVE layer rather than creating one.
vi.mock('../ColorReplacementToolArea.tsx', () => ({ ColorReplacementToolArea: marker('color-replacement') }));
vi.mock('../EyedropperToolArea.tsx', () => ({ EyedropperToolArea: marker('eyedropper') }));
vi.mock('../EraserToolArea.tsx', () => ({ EraserToolArea: marker('eraser') }));
vi.mock('../CloneStampToolArea.tsx', () => ({ CloneStampToolArea: marker('clone-stamp') }));
vi.mock('../SharpenToolArea.tsx', () => ({ SharpenToolArea: marker('sharpen') }));
vi.mock('../SmudgeToolArea.tsx', () => ({ SmudgeToolArea: marker('smudge') }));
vi.mock('../DodgeToolArea.tsx', () => ({ DodgeToolArea: marker('dodge') }));
vi.mock('../BurnToolArea.tsx', () => ({ BurnToolArea: marker('burn') }));
vi.mock('../SpongeToolArea.tsx', () => ({ SpongeToolArea: marker('sponge') }));
vi.mock('../FillToolArea.tsx', () => ({ FillToolArea: marker('fill') }));
vi.mock('../GradientToolArea.tsx', () => ({ GradientToolArea: marker('gradient') }));
vi.mock('../ViewToolArea.tsx', () => ({ ViewToolArea: marker('view') }));
vi.mock('../SpotHealingToolArea.tsx', () => ({ SpotHealingToolArea: marker('spot-healing') }));
vi.mock('../HealingBrushToolArea.tsx', () => ({ HealingBrushToolArea: marker('healing-brush') }));
vi.mock('../PatchToolArea.tsx', () => ({ PatchToolArea: marker('patch') }));
vi.mock('../TextEditOverlay.tsx', () => ({ TextEditOverlay: overlayMarker }));

/**
 * Every mocked tool area, in the order the routing table names them. `toolAreaTestId` walks this
 * list, so an area mounted by a tool the table does not expect is still detected rather than
 * passing as "no tool area at all".
 */
const TOOL_AREA_IDS = [
  'move',
  'crop',
  'draw',
  'shape',
  'text',
  'lasso',
  'feather-magnetic-lasso',
  'magic-wand',
  'rectangular-selection',
  'elliptical-selection',
  'quick-selection',
  'eyedropper',
  'eraser',
  'clone-stamp',
  'sharpen',
  'smudge',
  'dodge',
  'burn',
  'sponge',
  'fill',
  'color-replacement',
  'gradient',
  'view',
  'spot-healing',
  'healing-brush',
  'patch',
] as const;

const toolAreaTestId = () => {
  return TOOL_AREA_IDS.map((id) => screen.queryByTestId(`tool-area-${id}`)).findIndex((el) => el !== null);
};

/**
 * The index the routing table expects, so a routing row can assert WHICH area mounted.
 *
 * `toolAreaTestId()` returns the FIRST index in `TOOL_AREA_IDS` whose marker is mounted, so
 * comparing it with this one pins WHICH marker came first: a router that sent a tool to some other
 * area yields that area's index, and a tool that fell through to the hidden dummy yields `-1`,
 * which is no row's index. The presence of the expected marker rides on the same comparison — an
 * absent marker can only produce another index or `-1`, neither of which is this row's — so a row
 * needs no second query to ask it.
 *
 * What it does NOT pin is the COUNT. `findIndex` reports the first hit, so a second, DIFFERENT
 * area mounted BESIDE the expected one leaves that first hit where it is and this comparison still
 * passes — which is the half of the old claim that was false. A duplicate of the SAME marker is
 * the one doubled case that surfaces, and it surfaces as `queryByTestId` refusing to choose
 * between two elements rather than as a comparison failing; the `.toBeTruthy()` on a
 * `screen.getByTestId` result this replaced could not report even that, because the query throws
 * before its matcher runs. The count is the neighbouring
 * `it('mounts exactly one tool area for every tool that has one')` test's claim, and leaving it
 * there is what keeps this assertion about identity; `magic-eraser` is the one routed tool absent
 * from that test's list, so its count is pinned nowhere.
 */
const expectedToolAreaIndex = (name: string) => TOOL_AREA_IDS.findIndex((id) => id === name);

const canvases = (container: HTMLElement) => Array.from(container.querySelectorAll('canvas'));

beforeEach(() => {
  setTemporaryHandActive(false);
  vi.clearAllMocks();
  themeState.theme = 'light';
  storeState.hasImage = true;
  storeState.hasUnsavedChanges = false;
  storeState.previewLayers = { current: {} };
  storeState.documentId = 'document-1';
  storeState.documentRevision = 0;
  storeState.toolName = 'reposition';
  devicePixelRatioHarness.value = 1;
  fitScaleHarness.value = 1;
  storeState.totalSize = { width: 640, height: 480 };
  storeState.documentFrame = { x: 0, y: 0, width: 640, height: 480 };
  storeState.viewState = {
    zoom: 1,
    fitScaleCompensation: 1,
    rotation: 0,
    panX: 0,
    panY: 0,
    fitToScreen: true,
    scrubbyZoomEnabled: true,
    showPixelGrid: true,
  };
  storeState.viewStateRef = { current: { ...(storeState.viewState as ViewState) } };
  storeState.setViewState = vi.fn();
  storeState.currentArgs = { current: { toolName: 'brush' } as ToolArgs };
  loadDocumentFile.mockResolvedValue({ fileName: 'photo.png' });
  const silent = () => {};
  openLane.current = createOpenDecodeLane(loadDocumentFile, {
    started: silent,
    dropped: silent,
    busy: silent,
    idle: silent,
  });
  setImageFromUpload.mockResolvedValue(undefined);
  setBlankImage.mockImplementation(() => {});
});

afterEach(() => {
  setTemporaryHandActive(false);
  vi.restoreAllMocks();
});

describe('Main tool-area routing', () => {
  it('keeps Space native for focused text and controls while allowing canvas Hand', () => {
    storeState.toolName = 'brush';
    const { unmount } = render(
      <KeyboardEventsProvider>
        <GuardedMain />
      </KeyboardEventsProvider>
    );
    const editable = document.createElement('span');
    editable.setAttribute('contenteditable', 'true');
    const button = document.createElement('button');
    const canvasSurface = screen.getByTestId('workspace-container');
    document.body.append(editable, button);

    const dispatchSpace = (target: HTMLElement) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Space' });
      act(() => target.dispatchEvent(event));
      return event;
    };

    editable.focus();
    expect(document.activeElement).toBe(editable);
    const editableEvent = dispatchSpace(editable);
    expect(editableEvent.defaultPrevented).toBe(false);
    expect(isTemporaryHandActive()).toBe(false);

    button.focus();
    expect(document.activeElement).toBe(button);
    const buttonEvent = dispatchSpace(button);
    expect(buttonEvent.defaultPrevented).toBe(false);
    expect(isTemporaryHandActive()).toBe(false);

    canvasSurface.focus();
    expect(document.activeElement).toBe(canvasSurface);
    expect(fireEvent.keyDown(canvasSurface, { code: 'Space', repeat: true })).toBe(true);
    expect(isTemporaryHandActive()).toBe(false);
    fireEvent.keyUp(button, { code: 'Space' });
    // Releasing Control first must not turn a modified press into Hand.
    fireEvent.keyDown(canvasSurface, { code: 'Space', ctrlKey: true });
    fireEvent.keyUp(canvasSurface, { key: 'Control', code: 'ControlLeft' });
    expect(fireEvent.keyDown(canvasSurface, { code: 'Space', repeat: true })).toBe(true);
    expect(isTemporaryHandActive()).toBe(false);
    fireEvent.keyUp(canvasSurface, { code: 'Space' });

    const canvasEvent = dispatchSpace(canvasSurface);
    expect(canvasEvent.defaultPrevented).toBe(true);
    expect(isTemporaryHandActive()).toBe(true);
    expect(fireEvent.keyDown(canvasSurface, { code: 'Space', repeat: true })).toBe(false);
    expect(isTemporaryHandActive()).toBe(true);

    const keyUp = new KeyboardEvent('keyup', { bubbles: true, code: 'Space' });
    act(() => canvasSurface.dispatchEvent(keyUp));
    expect(isTemporaryHandActive()).toBe(false);

    dispatchSpace(canvasSurface);
    expect(isTemporaryHandActive()).toBe(true);
    act(() => window.dispatchEvent(new Event('blur')));
    expect(isTemporaryHandActive()).toBe(false);

    dispatchSpace(canvasSurface);
    expect(isTemporaryHandActive()).toBe(true);
    unmount();
    expect(isTemporaryHandActive()).toBe(false);
    editable.remove();
    button.remove();
  });

  it('ends a held command on same-ID replacement even when the workspace retains focus', () => {
    const onKeyDown = vi.fn();
    function Repeat() {
      useKeyDownShortcut({ key: ']', repeat: true, onKeyDown });
      return null;
    }
    const view = () => (
      <KeyboardEventsProvider>
        <GuardedMain />
        <Repeat />
      </KeyboardEventsProvider>
    );
    const { rerender } = render(view());
    const workspace = screen.getByTestId('workspace-container');
    workspace.focus();
    fireEvent.keyDown(workspace, { key: ']' });
    fireEvent.keyDown(workspace, { key: ']', repeat: true });
    expect(onKeyDown).toHaveBeenCalledTimes(2);
    storeState.documentRevision = 1;
    rerender(view());
    expect(workspace).toHaveFocus();
    fireEvent.keyDown(workspace, { key: ']', repeat: true });
    expect(onKeyDown).toHaveBeenCalledTimes(2);
    fireEvent.keyUp(workspace, { key: ']' });
    fireEvent.keyDown(workspace, { key: ']' });
    expect(onKeyDown).toHaveBeenCalledTimes(3);
  });

  it('returns a vacated page to a newly opened image and preserves explicit focus', () => {
    const view = () => (
      <>
        <GuardedMain />
        <button>Other control</button>
      </>
    );
    const { rerender } = render(view());
    const control = screen.getByText('Other control');
    control.focus();
    storeState.documentId = 'document-2';
    rerender(view());
    expect(control).toHaveFocus();
    control.blur();
    rerender(view());
    expect(document.body).toHaveFocus();
    storeState.documentId = 'document-3';
    rerender(view());
    expect(screen.getByTestId('workspace-container')).toHaveFocus();
  });

  it('keeps touch-action suppression on the active tool surface, outside the editable text overlay', () => {
    storeState.toolName = 'text';

    const { container } = render(<GuardedMain />);

    expect(screen.getByTestId('tool-area-text')).toHaveClass('touch-none');
    expect(container.querySelector('.zoom-container')).not.toHaveStyle({ touchAction: 'none' });
    expect(screen.getByTestId('text-edit-overlay-marker')).toBeInTheDocument();
  });

  it('does not apply touch-none to view tools (hand, zoom, rotate-view)', () => {
    for (const toolName of ['hand', 'zoom', 'rotate-view'] as const) {
      storeState.toolName = toolName;
      const { container, unmount } = render(<GuardedMain />);

      // View tools use ViewToolArea which does NOT have touch-none
      expect(container.querySelector('[data-testid="tool-area-view"]')).not.toHaveClass('touch-none');
      expect(container.querySelector('.zoom-container')).not.toHaveStyle({ touchAction: 'none' });
      unmount();
    }
  });

  it('applies touch-none to EventHandler wrapper for non-view tools including text', () => {
    for (const toolName of ['reposition', 'brush', 'crop', 'shape', 'eraser', 'text'] as const) {
      storeState.toolName = toolName;
      const { container, unmount } = render(<GuardedMain />);

      // All non-view tools use EventHandler with touch-none
      const eventHandler = container.querySelector('[data-testid^="tool-area-"]');
      expect(eventHandler).toHaveClass('touch-none');
      unmount();
    }
  });

  it('applies touch-none only to the text tool area, not the zoom container', () => {
    storeState.toolName = 'text';
    const { container } = render(<GuardedMain />);

    const toolArea = screen.getByTestId('tool-area-text');
    const zoomContainer = container.querySelector('.zoom-container');

    expect(toolArea).toHaveClass('touch-none');
    expect(zoomContainer).not.toHaveClass('touch-none');
    expect(zoomContainer).not.toHaveStyle({ touchAction: 'none' });
  });

  it('applies touch-none to the EventHandler wrapper for text tool', () => {
    storeState.toolName = 'text';
    const { container } = render(<GuardedMain />);

    const eventHandler = container.querySelector('[data-testid="tool-area-text"]');
    expect(eventHandler).toHaveClass('touch-none');
  });

  it.each([
    ['reposition', 'move'],
    ['hand', 'view'],
    ['zoom', 'view'],
    ['rotate-view', 'view'],
    ['crop', 'crop'],
    ['draw', 'draw'],
    ['brush', 'draw'],
    ['pencil', 'draw'],
    // Not `draw`: the Color Replacement has a click-to-sample step `DrawToolArea` has no place
    // for, and it commits to the ACTIVE layer instead of creating one.
    ['color-replacement', 'color-replacement'],
    ['shape', 'shape'],
    ['rectangle', 'shape'],
    ['ellipse', 'shape'],
    ['triangle', 'shape'],
    ['polygon', 'shape'],
    ['line', 'shape'],
    ['text', 'text'],
    ['polygonal-lasso', 'lasso'],
    ['freehand-lasso', 'lasso'],
    ['feather-magnetic-lasso', 'feather-magnetic-lasso'],
    ['magic-wand', 'magic-wand'],
    ['rectangular-selection', 'rectangular-selection'],
    ['elliptical-selection', 'elliptical-selection'],
    // Each of the new tools got its own tool area rather than sharing the `draw` one, so each
    // row below pins a DISTINCT area: a tool accidentally pointed at a neighbour's component
    // would render that neighbour's marker and fail here. The eraser is a drag area that is NOT
    // `DrawToolArea`, so it gets its own mode too. The two fill tools share one area because
    // they differ only in what their processor writes into the fill mask.
    ['quick-selection', 'quick-selection'],
    ['eyedropper', 'eyedropper'],
    ['eraser', 'eraser'],
    ['clone-stamp', 'clone-stamp'],
    ['sharpen', 'sharpen'],
    ['smudge', 'smudge'],
    ['dodge', 'dodge'],
    ['burn', 'burn'],
    // The Sponge gets its OWN area rather than `Tonal`'s pair, and this row pins that it
    // still resolves: a tool the routing table forgot falls through to the hidden dummy,
    // which renders no marker and would otherwise pass as a working area.
    ['sponge', 'sponge'],
    ['spot-healing', 'spot-healing'],
    ['healing-brush', 'healing-brush'],
    ['patch', 'patch'],
    ['magic-eraser', 'fill'],
    ['paint-bucket', 'fill'],
    ['gradient', 'gradient'],
  ])('routes the %s tool to the %s tool area', (toolName, expected) => {
    storeState.toolName = toolName;

    render(<GuardedMain />);

    // The one claim: the FIRST marker `Main` mounted is the one this row names, so a router that
    // pointed this tool at a neighbour fails. Presence is carried by the same comparison rather
    // than by a query of its own — an absent marker can only produce another index or `-1`, and
    // this row's index is neither — and the COUNT is the neighbouring test's claim.
    expect(toolAreaTestId(), toolName).toBe(expectedToolAreaIndex(expected));
  });

  it('remounts the selected tool area when the document is replaced with the same id', () => {
    storeState.toolName = 'polygonal-lasso';
    const { rerender } = render(<GuardedMain />);
    const outgoingSurface = screen.getByTestId('tool-area-lasso');

    storeState.documentRevision = 1;
    rerender(<GuardedMain />);

    expect(screen.getByTestId('tool-area-lasso')).not.toBe(outgoingSurface);
  });

  it('remounts the view surface when the document is replaced with the same id, discarding its held gesture', () => {
    storeState.toolName = 'hand';
    const { rerender } = render(<GuardedMain />);
    const outgoingSurface = screen.getByTestId('tool-area-view');

    storeState.documentRevision = 1;
    rerender(<GuardedMain />);

    expect(screen.getByTestId('tool-area-view')).not.toBe(outgoingSurface);
  });

  it('mounts exactly one tool area for every tool that has one', () => {
    // The routing table above checks the expected marker is present, which would still pass
    // if `Main` rendered a SECOND area alongside it. Every tool-area branch is an `else if`
    // over a single `interactionMode`, so one is the only correct number.
    const routed = [
      'reposition',
      'hand',
      'zoom',
      'rotate-view',
      'crop',
      'draw',
      'brush',
      'pencil',
      'color-replacement',
      'shape',
      'rectangle',
      'ellipse',
      'triangle',
      'polygon',
      'line',
      'text',
      'polygonal-lasso',
      'freehand-lasso',
      'feather-magnetic-lasso',
      'magic-wand',
      'rectangular-selection',
      'elliptical-selection',
      'quick-selection',
      'eyedropper',
      'eraser',
      'clone-stamp',
      'sharpen',
      'smudge',
      'dodge',
      'burn',
      'sponge',
      'spot-healing',
      'healing-brush',
      'patch',
      'paint-bucket',
      'gradient',
    ] as const;

    for (const toolName of routed) {
      storeState.toolName = toolName;
      const { container, unmount } = render(<GuardedMain />);

      const mounted = TOOL_AREA_IDS.map((id) => container.querySelector(`[data-testid="tool-area-${id}"]`)).filter(
        (element) => element !== null
      );
      expect(mounted, toolName).toHaveLength(1);
      unmount();
    }
  });

  it('mounts the in-place type editor for the text tool and for no other tool', () => {
    storeState.toolName = 'text';
    const { rerender } = render(<GuardedMain />);

    // BESIDE the area rather than instead of it: the editor is the text tool's second mounted
    // surface, so the count in the test above is still 1 for `'text'` and this is not a claim that
    // it replaced the area. Asserting both is what keeps that reading available — a change that
    // swapped the area for the editor would fail here rather than silently satisfying either test.
    expect(screen.getByTestId('tool-area-text')).toBeInTheDocument();
    expect(screen.getAllByTestId('text-edit-overlay-marker')).toHaveLength(1);

    // The absence half is the load-bearing one. `Main` gates the editor on the text mode because
    // it reads `useCurrentTool`, and nothing else about it is tool-specific: it derives its box
    // from the current args, so mounting it for another tool would put an editable box over that
    // tool's gesture surface, reading args that are not text.
    for (const toolName of ['reposition', 'brush', 'crop', 'shape', 'zoom'] as const) {
      storeState.toolName = toolName;
      rerender(<GuardedMain />);

      expect(screen.queryByTestId('text-edit-overlay-marker'), toolName).toBeNull();
    }

    // And back: the gate is on the tool, not on a one-way trip through it.
    storeState.toolName = 'text';
    rerender(<GuardedMain />);

    expect(screen.getAllByTestId('text-edit-overlay-marker')).toHaveLength(1);
  });

  it.each([
    'custom-shape',
    'transform',
    // These are the only tools left with no tool area at all: `custom-shape` is still a placeholder
    // panel, and `transform` is a
    // one-shot operation the canvas route drives rather than a gesture surface. The eleven
    // Photoshop tools that used to sit in this list have each left it for a real area, so
    // this table is the deliberate allow-list of what may still fall through to the dummy.
    'pen',
    'freeform-pen',
    'curvature-pen',
    'add-anchor-point',
    'delete-anchor-point',
    'convert-point',
  ] as const)('falls back to the hidden dummy area for %s', (toolName) => {
    storeState.toolName = toolName;

    render(<GuardedMain />);

    // The only assertion here that says anything. It reads the whole marker list, so a fall-through
    // that mounted SOME area rather than none would still be caught — which is the half of the
    // old assertion below that was load-bearing. The other half was not: the produced
    // `div[style*="display: none"]` is byte-identical for `SharpenToolArea` and `DummyToolArea`,
    // so it could not tell a hidden area from the hidden one, and would have passed identically
    // if the router had sent some other tool to `SharpenToolArea`. `SharpenToolArea`'s rendered
    // surface is pinned directly in the describe below.
    expect(toolAreaTestId()).toBe(-1);
  });

  /**
   * The two components this file could not tell apart, compared directly.
   *
   * `SharpenToolArea` (`../SharpenToolArea.tsx:46`) renders
   * `<div className={className} style={{ display: 'none' }} />` and `DummyToolArea`
   * (`../DummyToolArea.tsx:11-18`) renders the same element, so the DOM is byte-identical and
   * every `style`-shaped query matched both. The identity is the DESIGN — Sharpen is a one-shot
   * filter with no gesture, and its area is "the documented ABSENCE of one" — so this asserts the
   * identity rather than reporting it as a duplication.
   *
   * The inertness is the load-bearing half, and the reason is spelled out in `SharpenToolArea`'s
   * own JSDoc: `Main` mounts the area with `className="absolute inset-0 h-full w-full"`, i.e. over
   * the whole document. A pointer handler there would swallow every pointer event over the canvas
   * without doing anything with any of them, and a drag would select text or scrub the layers
   * panel instead of being inert. `toBeInTheDocument`-style assertions cannot see that, so the
   * props React attached to the DOM node are read instead.
   */
  it('mounts SharpenToolArea as the same inert surface as DummyToolArea, with no pointer handler at all', async () => {
    // This file mocks every tool area, so the real `SharpenToolArea` is unreachable through a
    // normal import; `importActual` is the route that bypasses the mock without lifting it for
    // the routing table, which needs the marker.
    const { SharpenToolArea: ActualSharpenToolArea } =
      await vi.importActual<typeof import('../SharpenToolArea.tsx')>('../SharpenToolArea.tsx');

    const { container: dummyContainer } = render(<DummyToolArea className="probe" />);
    const { container: sharpenContainer } = render(
      <ActualSharpenToolArea className="probe" overlayCtxRef={{ current: null }} />
    );

    expect(sharpenContainer.innerHTML).toBe(dummyContainer.innerHTML);
    expect(sharpenContainer.innerHTML).not.toBe('');

    // The detector has to be shown to work, or "no handler names" is indistinguishable from
    // "the probe found nothing". React DOM stores the props it attached to every host node under
    // a `__reactProps$<key>` property (`updateFiberProps`), which is the only place an event
    // handler is observable from the outside — React never reflects one onto a DOM attribute.
    const reactProps = (element: Element): Record<string, unknown> => {
      // React's internal prop key is an expando, so it is absent from the DOM's own typing and
      // has to be read through an index signature.
      const host = element as unknown as Record<string, unknown>;
      const key = Object.keys(host).find((candidate) => candidate.startsWith('__reactProps$'));
      if (!key) throw new Error('React attached no props to the element, so this probe proves nothing');

      return host[key] as Record<string, unknown>;
    };
    const handlerNames = (element: Element): string[] =>
      Object.keys(reactProps(element)).filter((name) => /^on[A-Z]/.test(name));

    const control = render(<div className="probe" onPointerDown={() => undefined} />).container
      .firstElementChild as Element;
    expect(handlerNames(control)).toEqual(['onPointerDown']);

    const sharpen = sharpenContainer.firstElementChild as Element;
    expect(handlerNames(sharpen)).toEqual([]);
  });

  it('never mounts any tool area while no image is open', () => {
    storeState.hasImage = false;
    storeState.toolName = 'brush';

    render(<GuardedMain />);

    expect(screen.getByTestId('start-page')).toBeVisible();
    expect(toolAreaTestId()).toBe(-1);
    // The empty state is not just non-empty of tool areas: its one affordance is a LIVE control.
    // The three click paths on this button are already driven further down by
    // `opens a file through the dialog and uploads it`, `does not upload when the file dialog is
    // dismissed` and `reports the failure through console.error when the file dialog rejects`, so
    // the claim kept here is the one none of them makes — the control is not disabled, which is
    // what a `disabled` empty state would satisfy `.toBeTruthy()` on just as well.
    expect(screen.getByRole('button', { name: 'Open image' })).toBeEnabled();
  });

  it('hides the canvas stack while no image is open', () => {
    storeState.hasImage = false;
    const { container } = render(<GuardedMain />);
    const stack = container.querySelector('main > div') as HTMLElement;

    expect(stack.style.display).toBe('none');
  });

  it('shows the pixel grid only above 500% physical magnification and scales its lines for HiDPI', () => {
    devicePixelRatioHarness.value = 2;
    const viewStateRef = storeState.viewStateRef as { current: ViewState };
    const syncViewStateRef = () => {
      viewStateRef.current = { ...(storeState.viewState as ViewState) };
    };
    fitScaleHarness.value = 0.75;
    storeState.viewState = { ...(storeState.viewState as object), zoom: 3.3, showPixelGrid: true };
    syncViewStateRef();
    const { container, rerender } = render(<GuardedMain />);
    const overlay = container.querySelector('[data-testid="pixel-grid-overlay"]') as HTMLDivElement;

    expect(overlay.style.display).toBe('none');

    storeState.viewState = { ...(storeState.viewState as object), zoom: 10 / 3 };
    syncViewStateRef();
    rerender(<GuardedMain />);
    expect(overlay.style.display).toBe('none');

    const zoomJustAbove500 = 2.778;
    const fitScaleCompensation = 1.2;
    const physicalMagnification =
      zoomJustAbove500 * fitScaleHarness.value * fitScaleCompensation * devicePixelRatioHarness.value;
    expect(physicalMagnification).toBeGreaterThan(5);
    expect(physicalMagnification).toBeLessThan(5.01);
    storeState.viewState = {
      ...(storeState.viewState as object),
      zoom: zoomJustAbove500,
      fitScaleCompensation,
      panX: 20,
      panY: -10,
      rotation: 90,
      showPixelGrid: true,
    };
    syncViewStateRef();
    rerender(<GuardedMain />);
    expect(overlay.style.display).toBe('block');
    expect(overlay.style.width).toBe('480px');
    expect(overlay.style.height).toBe('360px');
    expect(overlay.style.backgroundSize).toBe('0.75px 0.75px');
    const lineWidth = /transparent\s+([0-9.]+)px/.exec(overlay.style.backgroundImage)?.[1];
    expect(lineWidth).toBeDefined();
    expect(Number(lineWidth)).toBeCloseTo(
      1 / (zoomJustAbove500 * fitScaleCompensation * devicePixelRatioHarness.value),
      3
    );
    expect(overlay.parentElement?.style.transform).toBe(
      `translate(20px, -10px) scale(${zoomJustAbove500 * fitScaleCompensation}) rotate(90deg)`
    );

    storeState.viewState = { ...(storeState.viewState as object), showPixelGrid: false };
    syncViewStateRef();
    rerender(<GuardedMain />);
    expect(overlay.style.display).toBe('none');
  });

  it('captures touch navigation above the tool surface on the shared viewport root', () => {
    storeState.toolName = 'zoom';
    const { container } = render(<GuardedMain />);
    const gestureRoot = container.querySelector('[data-testid="canvas-gesture-root"]') as HTMLDivElement;
    const surface = container.querySelector('[data-testid="tool-area-view"]') as HTMLDivElement;
    gestureRoot.setPointerCapture = vi.fn();
    gestureRoot.hasPointerCapture = vi.fn().mockReturnValue(true);
    gestureRoot.releasePointerCapture = vi.fn();

    fireEvent.pointerDown(surface, { button: 0, pointerId: 1, pointerType: 'touch', clientX: 200, clientY: 180 });
    fireEvent.pointerDown(surface, { button: 0, pointerId: 2, pointerType: 'touch', clientX: 300, clientY: 180 });

    expect(gestureRoot.setPointerCapture).toHaveBeenCalledWith(1);
    expect(gestureRoot.setPointerCapture).toHaveBeenCalledWith(2);
  });

  it('shows the tool overlay for interactive tools and hides it for zoom', () => {
    storeState.toolName = 'reposition';
    const { container, rerender } = render(<GuardedMain />);
    const [, toolOverlay, rectOverlay] = canvases(container);

    expect(toolOverlay.style.display).toBe('block');
    expect(rectOverlay.style.display).toBe('block');

    storeState.toolName = 'zoom';
    rerender(<GuardedMain />);

    expect(canvases(container)[1].style.display).toBe('none');
    expect(canvases(container)[2].style.display).toBe('none');
  });

  it('keeps the rect overlay hidden for every non reposition tool', () => {
    storeState.toolName = 'brush';
    const { container } = render(<GuardedMain />);

    expect(canvases(container)[1].style.display).toBe('block');
    expect(canvases(container)[2].style.display).toBe('none');
  });

  it('keeps the eraser OFF the overlay canvas, which structurally cannot preview an erase', () => {
    // The eraser previews by mutating the active layer through `tempUpdateLayer`
    // (`EraserToolArea.tsx`), not by drawing into the overlay. It used to draw into the overlay
    // with `composite: 'destination-out'`, and that can never produce a visible pixel: the
    // overlay is cleared to fully transparent each frame and `destination-out` computes
    // `da' = da * (1 - sa)`, so `da = 0` gives `0` for every pixel. The stroke was therefore
    // invisible for the whole gesture and appeared only on pointer-up, and this list entry is
    // what kept the empty canvas stacked over the document. Listing it here again would
    // reintroduce the dead-looking tool.
    storeState.toolName = 'eraser';
    const { container } = render(<GuardedMain />);

    expect(canvases(container)[1].style.display).toBe('none');
  });

  it('keeps the tool overlay hidden for the fill and eyedropper tools', () => {
    // Both commit on the click itself and never draw a preview, so the overlay has nothing to
    // show — and showing it would leave a stale overlay from an earlier tool on the document.
    for (const toolName of ['paint-bucket', 'magic-eraser', 'eyedropper'] as const) {
      storeState.toolName = toolName;
      const { container, unmount } = render(<GuardedMain />);

      expect(canvases(container)[1].style.display).toBe('none');
      unmount();
    }
  });

  it('leaves the workspace canvas to the CSS box and to useApp, never sizing it from the document', () => {
    // `Main`'s `useLayoutEffect` sizes the overlays from `totalSize`. The workspace canvas is
    // deliberately absent from it: the drawing surface is CSS-sized to its container
    // (`h-full w-full object-contain`) and `useApp` owns its backing store, so a `resizeCanvas`
    // call here would fight that and resize a buffer nothing reads.
    //
    // The guard is relational on purpose. The old form asserted `[300, 150]`, which is jsdom's
    // default and a value no one in this app chose — it would pin an environment artefact as
    // though it were a product decision, and it would only say anything at all because `Main`
    // happens not to write those attributes. So instead: the workspace canvas's backing store
    // must not follow the document size, and the overlays are asserted to have followed it, which
    // is what stops "unchanged" from passing merely because the sizing effect never ran.
    const { rerender } = render(<GuardedMain />);
    // The selection-ants canvas is appended LAST, so these three indices are unchanged by it —
    // which is the reason it is appended last, and this destructuring is where that is load-bearing.
    const [workspace, toolOverlay, rectOverlay] = canvases(document.body);
    const ants = document.body.querySelector('[data-testid="selection-ants-canvas"]') as HTMLCanvasElement;
    const untouched = [workspace.width, workspace.height];

    storeState.totalSize = { width: 800, height: 600 };
    rerender(<GuardedMain />);

    expect([workspace.width, workspace.height]).toEqual(untouched);
    expect([toolOverlay.width, toolOverlay.height]).toEqual([800, 600]);
    expect([rectOverlay.width, rectOverlay.height]).toEqual([800, 600]);
    // A canvas that is never sized paints a selection border at the document's own resolution
    // into a buffer of the previous one, which is the "cached canvas box addresses a different
    // pixel after a tool switch" class this suite already files for the other overlays.
    expect([ants.width, ants.height]).toEqual([800, 600]);
  });

  it('shows ants for selection tools and keeps committed selections visible with other tools', () => {
    storeState.toolName = 'polygonal-lasso';
    const { container, rerender } = render(<GuardedMain />);
    const ants = () => container.querySelector('[data-testid="selection-ants-canvas"]') as HTMLCanvasElement;

    expect(ants().style.display).toBe('block');

    // Every selection tool in the rail, by its tool name. The list is exhaustive over
    // `ToolIconName` rather than over the interaction modes, so a new selection tool that nobody
    // added here shows up as a failure here instead of as a tool with no border.
    //
    // It used to name three of the eight and exclude the rest: `rectangular-selection` because
    // `useRect` stroked that border with handles, and the elliptical and quick selection tools
    // because they are not in `POLYGON_SELECTION_MODES` and so kept the static
    // `drawSelectionOutline`. Both exclusions are defects rather than facts — a border is a
    // border, whichever canvas draws it — and `useRect`'s `borderMode` is what retires the first:
    // the marquee gets the border from the ants, one canvas up, and `useRect` stops drawing a
    // second outline of the same rectangle.
    for (const toolName of [
      'freehand-lasso',
      'feather-magnetic-lasso',
      'magic-wand',
      'quick-selection',
      'elliptical-selection',
      'single-row-marquee',
      'single-column-marquee',
      'rectangular-selection',
    ] as const) {
      storeState.toolName = toolName;
      rerender(<GuardedMain />);

      expect(ants().style.display, `${toolName} is a selection tool and must own the ants canvas`).toBe('block');
    }

    // A committed selection remains visible after switching to supported operations or safe
    // non-destructive tools.
    storeState.selections = [
      {
        id: 'selection-1',
        isActive: true,
        points: [],
        pos: { x: 0, y: 0, width: 5, height: 5 },
      },
    ];
    //
    // `GuardedMain`, not a bare `Main`: this branch's base predates the unsaved-changes provider,
    // and main added `useUnsavedChanges` under `Main`, so rendering the raw component here throws
    // "must be used within an UnsavedChangesProvider" before the assertion runs at all. Every other
    // rerender in this file already goes through the guard for the same reason.
    for (const toolName of [
      'paint-bucket',
      'magic-eraser',
      'eraser',
      'clone-stamp',
      'patch',
      'reposition',
      'text',
      'zoom',
      'eyedropper',
    ] as const) {
      storeState.toolName = toolName;
      rerender(<GuardedMain />);

      expect(ants().style.display, `${toolName} must keep an existing selection visible`).toBe('block');
    }

    storeState.toolName = 'crop';
    rerender(<GuardedMain />);
    expect(ants().style.display, 'crop does not yet preserve or consume selections').toBe('none');

    for (const toolName of ['brush', 'pencil'] as const) {
      storeState.toolName = toolName;
      rerender(<GuardedMain />);

      expect(ants().style.display, `${toolName} keeps the active paint selection visible`).toBe('block');
    }

    // With no committed selection and no selection tool draft, the overlay and its animation are
    // both parked. This keeps the canvas gate from starting a hidden loop.
    storeState.selections = [];
    storeState.toolName = 'paint-bucket';
    rerender(<GuardedMain />);
    expect(ants().style.display).toBe('none');
  });

  it('names every selection interaction mode in the exported gate, and nothing else', () => {
    // The list in `Main.tsx` and the assertion above are the same rule stated twice, so the test
    // asserts the export rather than a copy of it. A tool name that routes to a mode the gate
    // does not list is a selection tool with no border, and this is where it is caught.
    const modesOfSelectionTools: Record<string, string> = {
      'polygonal-lasso': 'lasso',
      'freehand-lasso': 'lasso',
      'feather-magnetic-lasso': 'feather-magnetic-lasso',
      'magic-wand': 'magic-wand',
      'quick-selection': 'quick-selection',
      'elliptical-selection': 'elliptical-selection',
      'single-row-marquee': 'single-row-column-marquee',
      'single-column-marquee': 'single-row-column-marquee',
      'rectangular-selection': 'rectangular-selection',
    };

    for (const mode of Object.values(modesOfSelectionTools)) {
      expect(SELECTION_INTERACTION_MODES.has(mode), `${mode} must own the ants canvas`).toBe(true);
    }

    // Two interaction modes, both `useRect`, and neither a selection: the Move tool repositions
    // a LAYER and Crop frames the document. Marching either would animate a layer outline and a
    // crop frame as if they were selections.
    for (const mode of ['reposition', 'crop']) {
      expect(SELECTION_INTERACTION_MODES.has(mode), `${mode} is not a selection`).toBe(false);
    }
  });

  it('repaints every layer when the document frame changes', () => {
    const { rerender } = render(<GuardedMain />);
    drawAllLayers.mockClear();
    const previousFrame = storeState.documentFrame;

    storeState.documentFrame = { x: 0, y: 0, width: 800, height: 600 };
    rerender(<GuardedMain />);

    // `Main` calls `drawAllLayers()` from a `[documentFrame, drawAllLayers, layers]` effect, so
    // the repaint is triggered BY THE FRAME and carries no argument of its own. The bare
    // `toHaveBeenCalled()` accepted any argument list and any number of repaints; this names the
    // zero-argument call and the single repaint a frame change owes the document.
    expect(drawAllLayers).toHaveBeenCalledExactlyOnceWith();
    storeState.documentFrame = previousFrame;
  });

  it('applies the dark chessboard class for the dark theme', () => {
    themeState.theme = 'dark';
    const { container } = render(<GuardedMain />);
    const stack = container.querySelector('main > div') as HTMLElement;

    expect(stack.className).toContain('chessboard-dark');
  });
});

describe('Main empty-document actions', () => {
  beforeEach(() => {
    storeState.hasImage = false;
  });

  it('opens a file through the dialog and uploads it', async () => {
    const data = { fileName: 'photo.png' };
    openLoadImageDialog.mockResolvedValue(data);
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await vi.waitFor(() =>
      expect(setImageFromUpload).toHaveBeenCalledExactlyOnceWith(data, {
        startedAtRevision: 0,
        callerIsLive: expect.any(Function),
        runAsOwner: expect.any(Function),
      })
    );
    expect(setBlankImage).not.toHaveBeenCalled();
  });

  describe('against a document replacement that begins while the picked file is still decoding', () => {
    beforeEach(() => {
      importRevision.current = 7;
    });

    afterEach(() => {
      importRevision.current = 0;
    });

    it('hands the import the revision observed when Open image was clicked, not the one at the decode', async () => {
      let settle!: (value: { fileName: string }) => void;
      openLoadImageDialog.mockReturnValueOnce(
        new Promise((resolve) => {
          settle = resolve;
        })
      );
      render(<GuardedMain />);

      fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
      await vi.waitFor(() => expect(openLoadImageDialog).toHaveBeenCalledTimes(1));
      // A drop, a New or a recovery committed while this file decodes.
      importRevision.current = 8;
      settle({ fileName: 'slow.png' });

      // `setImageFromUpload` compares the token with its live counter and opens nothing, so the newer document stays.
      await vi.waitFor(() => expect(setImageFromUpload).toHaveBeenCalledTimes(1));
      expect(setImageFromUpload).toHaveBeenCalledWith(
        { fileName: 'slow.png' },
        { startedAtRevision: 7, callerIsLive: expect.any(Function), runAsOwner: expect.any(Function) }
      );
    });
  });

  it('does not upload when the file dialog is dismissed', async () => {
    openLoadImageDialog.mockResolvedValue(null);
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    // The click opens the dialog and nothing else: its one argument says whether the file is still wanted
    // (PEWORK-1504), never a path, a filter or the click event.
    await vi.waitFor(() =>
      expect(openLoadImageDialog).toHaveBeenCalledExactlyOnceWith({
        isWanted: expect.any(Function),
        reservation: expect.anything(),
      })
    );

    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('reports the failure through console.error when the file dialog rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    openLoadImageDialog.mockRejectedValue(new Error('no access'));
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    // The failure is also shown, so the visitor is not left with a button that silently did nothing. Awaiting the
    // alert is what lets the state update it causes land inside the test's act scope.
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the image. Please try again.');
    // The dialog threw before it could name a file, so the upload must not have been attempted:
    // the console report and the untouched document are the whole of the failure now that the
    // modal is gone, and the second half is what keeps a handler that still called
    // `setImageFromUpload` on the error path from passing this.
    // The Error is the SECOND argument, not an interpolation: passing it through is what leaves the
    // stack in the console, and a single interpolated string would fail this on arity alone.
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledWith('Failed to open file:', expect.any(Error)));
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('passes a non-Error rejection through to the console unchanged', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    openLoadImageDialog.mockRejectedValue({ code: 'EACCES' });
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    // The failure is also shown, so the visitor is not left with a button that silently did nothing. Awaiting the
    // alert is what lets the state update it causes land inside the test's act scope.
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the image. Please try again.');

    // This is the whole point of the two-argument form. Stringified, a rejection that is not an
    // `Error` collapses to `[object Object]` and the reason is gone; passed through, the console
    // prints the object. So the assertion names the exact raw value, and it cannot pass against the
    // interpolated call it replaced.
    await vi.waitFor(() =>
      expect(consoleError).toHaveBeenCalledExactlyOnceWith('Failed to open file:', { code: 'EACCES' })
    );
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('creates a blank document from the new image dialog', async () => {
    const size = { width: 10, height: 10 };
    openNewImageDialog.mockResolvedValue(size);
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    await vi.waitFor(() => expect(setBlankImage).toHaveBeenCalledExactlyOnceWith(size));
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('does not create a document when the new image dialog is dismissed', async () => {
    openNewImageDialog.mockResolvedValue(null);
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    // The mirror of the load dialog above: `const data = await openNewImageDialog();`, one
    // argument-less call for one click.
    await vi.waitFor(() => expect(openNewImageDialog).toHaveBeenCalledExactlyOnceWith());

    expect(setBlankImage).not.toHaveBeenCalled();
  });

  it('reports the failure through console.error when the new image dialog rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    openNewImageDialog.mockRejectedValue(new Error('canceled'));
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    // The failure is also shown, so the visitor is not left with a button that silently did nothing. Awaiting the
    // alert is what lets the state update it causes land inside the test's act scope.
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not create the document. Please try again.');
    // A rejected dialog yields no size, so no blank document may be created from it — the
    // console report and an unchanged document are the whole of the failure.
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledWith('Failed to create document:', expect.any(Error)));
    expect(setBlankImage).not.toHaveBeenCalled();
  });

  it('passes a non-Error rejection from the new image dialog through unchanged', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    openNewImageDialog.mockRejectedValue('plain failure');
    render(<GuardedMain />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    // The failure is also shown, so the visitor is not left with a button that silently did nothing. Awaiting the
    // alert is what lets the state update it causes land inside the test's act scope.
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not create the document. Please try again.');

    // Stringified, this would arrive as `Failed to create document: plain failure` — the reason
    // survives by accident for a string, but only because `String(x)` on a string is `x`; an
    // object reason does not get that. The raw value is the contract.
    await vi.waitFor(() =>
      expect(consoleError).toHaveBeenCalledExactlyOnceWith('Failed to create document:', 'plain failure')
    );
    expect(setBlankImage).not.toHaveBeenCalled();
  });
});

describe('Main file drop', () => {
  const file = new File(['image'], 'photo.png', { type: 'image/png' });
  const dropOnMain = (target: HTMLElement, files: File[] = [file], types: string[] = ['Files']) => {
    fireEvent.dragOver(target, { dataTransfer: { types, files } });
    fireEvent.drop(target, { dataTransfer: { types, files } });
  };

  beforeEach(() => {
    storeState.hasImage = true;
  });

  it('highlights the drop target only for file drags', () => {
    const { container } = render(<GuardedMain />);
    const main = container.querySelector('main') as HTMLElement;

    fireEvent.dragOver(main, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(main.className).not.toContain('border-dashed');

    fireEvent.dragOver(main, { dataTransfer: { types: ['Files'], files: [] } });
    expect(main.className).toContain('border-dashed');

    fireEvent.dragLeave(main);
    expect(main.className).not.toContain('border-dashed');
  });

  it('opens a dropped file', async () => {
    render(<GuardedMain />);
    const main = screen.getByRole('main');

    dropOnMain(main);

    await waitFor(() =>
      expect(setImageFromUpload).toHaveBeenCalledWith(
        { fileName: 'photo.png' },
        {
          startedAtRevision: 0,
          approval: expect.any(Object),
          callerIsLive: expect.any(Function),
          runAsOwner: expect.any(Function),
          receipt: expect.any(Object),
        }
      )
    );
    expect(loadDocumentFile).toHaveBeenCalledExactlyOnceWith(file, expect.any(Function));
    expect(main.className).not.toContain('border-dashed');
    // A document at rest has nothing to discard, so `confirmDiscard` resolves `true` without
    // ever mounting a widget. Asserted after the load rather than instead of it: the load is
    // the claim, and this is what keeps a guard that prompted for an empty document from
    // passing by resolving `true` anyway.
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
  });

  describe('a dropped layered file whose import throws (PEWORK-1672, PEMSG-7422)', () => {
    /** A decoded layered document with one private canvas, so whether the lane freed it can be seen. */
    const decodedDocument = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 20;
      canvas.height = 10;
      const layer = { id: 'only', bitmap: canvas } as unknown as PsdDocument['layers'][string];
      const data: ImageUploadResponse = {
        fileName: 'layers.psd',
        document: { size: { width: 20, height: 10 }, warnings: [], layers: { only: layer } },
      };
      return { canvas, data };
    };

    it('frees the decoded canvas when the importer says it failed before publishing, and reports the original error', async () => {
      const { canvas, data } = decodedDocument();
      loadDocumentFile.mockResolvedValueOnce(data);
      const failure = new Error('second layer refused');
      markRefusedBeforePublication(failure, data);
      setImageFromUpload.mockRejectedValueOnce(failure);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        render(<GuardedMain />);
        dropOnMain(screen.getByRole('main'));

        await waitFor(() => expect(logged).toHaveBeenCalledExactlyOnceWith('Failed to open file:', failure));
        expect(canvas.width).toBe(0);
      } finally {
        logged.mockRestore();
      }
    });

    it('leaves the decoded canvas alone when the failure is not known to be before publication', async () => {
      const { canvas, data } = decodedDocument();
      loadDocumentFile.mockResolvedValueOnce(data);
      const failure = new Error('failed somewhere');
      setImageFromUpload.mockRejectedValueOnce(failure);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        render(<GuardedMain />);
        dropOnMain(screen.getByRole('main'));

        await waitFor(() => expect(logged).toHaveBeenCalledExactlyOnceWith('Failed to open file:', failure));
        expect(canvas.width).toBe(20);
      } finally {
        logged.mockRestore();
      }
    });
  });

  describe('against a document replacement that begins while the drop is still working (PEWORK-600, PEWORK-601)', () => {
    /** A promise the test settles by hand, so the moment the decode finishes is the test's choice. */
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    beforeEach(() => {
      importRevision.current = 7;
    });

    afterEach(() => {
      importRevision.current = 0;
    });

    it('hands the revision observed at the drop to the import, so a replacement during the decode overtakes it', async () => {
      const decode = deferred<{ fileName: string }>();
      loadDocumentFile.mockReturnValueOnce(decode.promise);
      render(<GuardedMain />);

      dropOnMain(screen.getByRole('main'));
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
      // New B commits while A is still decoding: the revision moves on.
      importRevision.current = 8;
      decode.resolve({ fileName: 'a.png' });

      await waitFor(() => expect(setImageFromUpload).toHaveBeenCalledTimes(1));
      // The token is the one observed BEFORE the first await (7), not the current one (8): `setImageFromUpload`
      // compares it with its live counter and opens nothing, so B stays.
      expect(setImageFromUpload).toHaveBeenCalledWith(
        { fileName: 'a.png' },
        {
          startedAtRevision: 7,
          approval: expect.any(Object),
          callerIsLive: expect.any(Function),
          runAsOwner: expect.any(Function),
          receipt: expect.any(Object),
        }
      );
    });

    it('lets the first of two overlapping drops win and refuses the second before it does anything', async () => {
      const first = deferred<{ fileName: string }>();
      loadDocumentFile.mockReturnValueOnce(first.promise);
      render(<GuardedMain />);
      const main = screen.getByRole('main');

      dropOnMain(main);
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
      dropOnMain(main);
      await act(async () => {
        await Promise.resolve();
      });
      // PEWORK-1642: the second is refused at once, with nothing decoded for it and nothing for the first revoked.
      expect(loadDocumentFile).toHaveBeenCalledTimes(1);
      first.resolve({ fileName: 'first.png' });
      await waitFor(() => expect(setImageFromUpload).toHaveBeenCalledTimes(1));
      expect(loadDocumentFile).toHaveBeenCalledTimes(1);

      expect(setImageFromUpload).toHaveBeenCalledExactlyOnceWith(
        { fileName: 'first.png' },
        {
          startedAtRevision: 7,
          approval: expect.any(Object),
          callerIsLive: expect.any(Function),
          runAsOwner: expect.any(Function),
          receipt: expect.any(Object),
        }
      );
    });

    it('still opens an approved drop when a later drop is dropped while its prompt is open', async () => {
      storeState.hasUnsavedChanges = true;
      render(<GuardedMain />);
      const main = screen.getByRole('main');

      dropOnMain(main);
      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
      // A second drop while the first prompt is unanswered is refused by the guard, so it cannot supersede the first.
      dropOnMain(main);
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));

      await waitFor(() => expect(setImageFromUpload).toHaveBeenCalledTimes(1));
      expect(loadDocumentFile).toHaveBeenCalledTimes(1);
    });

    it('still opens an approved, decoding drop when a later drop is refused before it asks anything', async () => {
      storeState.hasUnsavedChanges = true;
      const first = deferred<{ fileName: string }>();
      loadDocumentFile.mockReturnValueOnce(first.promise);
      render(<GuardedMain />);
      const main = screen.getByRole('main');

      dropOnMain(main);
      fireEvent.click(await screen.findByTestId('confirm-dialog-confirm-button'));
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
      dropOnMain(main);
      await act(async () => {
        await Promise.resolve();
      });
      // PEWORK-1642: the later drop took no custody, so it asked nothing and revoked nothing.
      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
      expect(loadDocumentFile).toHaveBeenCalledTimes(1);
      first.resolve({ fileName: 'first.png' });

      await waitFor(() => expect(setImageFromUpload).toHaveBeenCalledTimes(1));
      expect(setImageFromUpload).toHaveBeenCalledWith(
        { fileName: 'first.png' },
        {
          startedAtRevision: 7,
          approval: expect.any(Object),
          callerIsLive: expect.any(Function),
          runAsOwner: expect.any(Function),
          receipt: expect.any(Object),
        }
      );
    });

    it('does not decode at all when a replacement began while the discard prompt was open', async () => {
      storeState.hasUnsavedChanges = true;
      render(<GuardedMain />);

      dropOnMain(screen.getByRole('main'));
      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
      // A New document committed from elsewhere while the prompt is on screen; the user then accepts the discard.
      importRevision.current = 8;
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));

      await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
      expect(loadDocumentFile).not.toHaveBeenCalled();
      expect(setImageFromUpload).not.toHaveBeenCalled();
    });

    it('opens nothing and logs one failure when the decode rejects after a replacement', async () => {
      const decode = deferred<{ fileName: string }>();
      loadDocumentFile.mockReturnValueOnce(decode.promise);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      render(<GuardedMain />);

      dropOnMain(screen.getByRole('main'));
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
      importRevision.current = 8;
      decode.reject(new Error('unsupported'));

      await waitFor(() => expect(logged).toHaveBeenCalledWith('Failed to open file:', new Error('unsupported')));
      expect(setImageFromUpload).not.toHaveBeenCalled();
      logged.mockRestore();
    });
  });

  it('ignores a drop that carries no files', () => {
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'), []);

    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('ignores a drop that carries no files even after the discard guard has answered', async () => {
    // The existing "no files" test asserts synchronously, but the handler awaits `confirmDiscard` before it decodes, so
    // a handler that lost its `if (!file) return` would only call the decoder one microtask later and still pass it.
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'), []);
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });

    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('reports a failure of the import itself through console.error, exactly like a decode failure', async () => {
    // `setImageFromUpload` can reject after a good decode (bitmap creation, pixel budget). The drop awaits it inside the
    // try, so that rejection is logged once instead of escaping the handler as an unhandled rejection.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setImageFromUpload.mockRejectedValueOnce(new Error('bitmap failed'));
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'));

    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledExactlyOnceWith('Failed to open file:', new Error('bitmap failed'))
    );
    expect(setImageFromUpload).toHaveBeenCalledOnce();
  });

  it('ignores a drop whose data transfer has no Files type', () => {
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'), [file], ['text/plain']);

    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it('asks for confirmation before discarding unsaved changes', async () => {
    storeState.hasUnsavedChanges = true;
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'));

    // The prompt is an in-app modal now, so there is no `window.confirm` left to spy on and
    // the claim has to be made against the widget the user actually sees: the drop reached the
    // replacement guard and asked first. The copy is carried over verbatim, which is what lets
    // the dialog's accessible description stand in for the old `toHaveBeenCalledWith` — the
    // message paragraph is what `aria-describedby` points at, i.e. the text a screen reader
    // announces with the dialog, so asserting through it pins the wording AND the wiring.
    expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-dialog')).toHaveAccessibleDescription(
      'Discard unsaved changes and open another file?'
    );

    // Declining is what the old `confirm` stub returning `false` expressed, and it is only
    // observable through the answer: the dialog must come down AND the document must be
    // untouched, so a handler that loaded before asking would fail on the second half.
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());

    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('asks for confirmation when the text tool holds uncommitted text', async () => {
    storeState.currentArgs = { current: { toolName: 'text', text: 'hi', rect: { x: 0, y: 0, width: 5, height: 5 } } };
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'));

    // `hasUnsavedChanges` is FALSE on this row, so the prompt can only have come from
    // `hasPendingText` — which is the point of the row now that the predicate is shared with
    // five other call sites. EXACTLY ONE dialog is the old `toHaveBeenCalledTimes(1)`: a guard
    // that asked twice, or stacked a second prompt behind the first, would still pass a bare
    // presence check, and only the count rules that out.
    await screen.findByTestId('confirm-dialog');
    expect(screen.getAllByTestId('confirm-dialog')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });

  it('does not ask when the text tool holds text without a rectangle', async () => {
    storeState.currentArgs = { current: { toolName: 'text', text: 'hi', rect: null } };
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'));

    // The old shape was `expect(globalThis.confirm).not.toHaveBeenCalled()`. With a widget there
    // is nothing to spy on, so the claim becomes the observable one: the load went all the way
    // through, and no prompt is mounted at the end of it. Checking only after the load is enough
    // because nothing else dismisses that dialog — one that had appeared would still be up.
    // The payload is what the drop actually publishes: `setImageFromUpload(await loadDocumentFile(file))`,
    // and the decoder resolves the document `beforeEach` installed, so a handler that published
    // the `File`, a name string or the frame instead would fail here.
    await waitFor(() =>
      expect(setImageFromUpload).toHaveBeenCalledExactlyOnceWith(
        { fileName: 'photo.png' },
        {
          startedAtRevision: 0,
          approval: expect.any(Object),
          callerIsLive: expect.any(Function),
          runAsOwner: expect.any(Function),
          receipt: expect.any(Object),
        }
      )
    );
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
  });

  it('opens the file after the discard confirmation is accepted', async () => {
    storeState.hasUnsavedChanges = true;
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'));

    // The load is blocked on the answer, so the affirmative button is the ONLY route to it —
    // this is the old `confirm(...) === true` path, driven through the widget the product
    // renders rather than through a stub that answered before anything was asked.
    await screen.findByTestId('confirm-dialog');
    expect(screen.getAllByTestId('confirm-dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    // The published payload is the decoded document, not the dropped `File`: accepting the prompt
    // unblocks one `setImageFromUpload(await loadDocumentFile(file))`, so one drop publishes once.
    await waitFor(() =>
      expect(setImageFromUpload).toHaveBeenCalledExactlyOnceWith(
        { fileName: 'photo.png' },
        {
          startedAtRevision: 0,
          approval: expect.any(Object),
          callerIsLive: expect.any(Function),
          runAsOwner: expect.any(Function),
          receipt: expect.any(Object),
        }
      )
    );
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
  });

  it('reports the failure through console.error when a dropped file cannot be decoded', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    loadDocumentFile.mockRejectedValue(new Error('corrupt'));
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'));

    // The decode is the last thing the drop handler does before it publishes, so a rejection
    // leaves the open document exactly as it was — the assertion that matters now that the
    // native dialog is gone. The Error is the second argument, so the stack survives into the log.
    await waitFor(() => expect(consoleError).toHaveBeenCalledWith('Failed to open file:', expect.any(Error)));
    expect(setImageFromUpload).not.toHaveBeenCalled();
    // The replacement prompt is raised in front of the decode, so reaching the decoder at all is
    // also what shows the clean document was never asked about: no prompt is mounted on this path.
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
  });

  it('passes a non-Error decode rejection through to the console unchanged', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    loadDocumentFile.mockRejectedValue({ code: 'ENODATA' });
    render(<GuardedMain />);

    dropOnMain(screen.getByRole('main'));

    // A decoder that rejects with a reason object is the realistic shape here, and under the
    // interpolated log it read `Failed to open file: [object Object]`. The assertion names the
    // exact object, so it fails against that and passes only against the two-argument call.
    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledExactlyOnceWith('Failed to open file:', { code: 'ENODATA' })
    );
    expect(setImageFromUpload).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
  });
});

describe('DummyToolArea', () => {
  it('renders an invisible div that keeps the shared className', () => {
    const { container } = render(<DummyToolArea className="absolute inset-0" />);
    const el = container.firstElementChild as HTMLElement;

    expect(el.tagName).toBe('DIV');
    expect(el.className).toBe('absolute inset-0');
    expect(el.style.display).toBe('none');
    expect(el.children).toHaveLength(0);
  });

  it('renders without a className', () => {
    const { container } = render(<DummyToolArea />);

    expect((container.firstElementChild as HTMLElement).className).toBe('');
  });
});
