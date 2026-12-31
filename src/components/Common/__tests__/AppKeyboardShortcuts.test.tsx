import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the opt-in tool cycle in this legacy shortcut suite.
vi.hoisted(() => {
  vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', 'true');
});
import { AppKeyboardShortcuts } from '../AppKeyboardShortcuts.tsx';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import type { ToolArgs, ToolName } from '../../../contexts/tool-types.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../../../hooks/document-gesture.ts';

/**
 * These tests use the real KeyboardEventsProvider, so the guard conditions
 * (enabled flag, modifier matching, editable-target suppression, preventDefault)
 * come from production rather than from a mocked shortcut registry.
 */

const goToTool = vi.hoisted(() => vi.fn());
const patchToolArgs = vi.hoisted(() => vi.fn());
const copyActiveSelection = vi.hoisted(() => vi.fn());
const pasteSelectionClipboard = vi.hoisted(() => vi.fn());
const pasteSystemClipboardImage = vi.hoisted(() => vi.fn());
const layerViaCopy = vi.hoisted(() => vi.fn());
const arrangeLayer = vi.hoisted(() => vi.fn());
const nudgeLayerByKeyboard = vi.hoisted(() => vi.fn(() => true));
const nudgeSelection = vi.hoisted(() => vi.fn());
const undo = vi.hoisted(() => vi.fn());
const redo = vi.hoisted(() => vi.fn());
const canUndo = vi.hoisted(() => vi.fn(() => false));
const canRedo = vi.hoisted(() => vi.fn(() => false));
/** `openSaveImageDialog` resolves an `ImageSaveResponse`, and `null` for a cancelled dialog. */
const openSaveImageDialog = vi.hoisted(() =>
  vi.fn<() => Promise<{ fileName: string; format: string } | null>>(() =>
    Promise.resolve({ fileName: 'saved.png', format: 'image/png' })
  )
);
const handleImageSave = vi.hoisted(() => vi.fn());
const commitDirtyTool = vi.hoisted(() => vi.fn(() => ({ committed: 'layer' })));
const toggleLayersVisibility = vi.hoisted(() => vi.fn());

const storeState = vi.hoisted(
  () =>
    ({
      fileName: 'untitled.png',
      documentId: 'document-1',
      documentRevision: 0,
      selectionClipboard: null as unknown,
      totalSize: { width: 800, height: 600 },
      documentFrame: { x: 0, y: 0, width: 800, height: 600 },
      hasImage: true,
      toolName: 'brush' as ToolName,
      activeLayerId: 'layer-1' as string | null,
      viewState: {
        panX: 0,
        panY: 0,
        zoom: 1,
        fitScaleCompensation: 1,
        rotation: 0,
        fitToScreen: true,
      },
      setViewState: vi.fn(),
      layers: {
        'layer-1': {
          id: 'layer-1',
          pos: { x: 20, y: 30 },
          isBedrock: false,
          locked: false,
        },
      } as Record<string, { id: string; pos: { x: number; y: number }; isBedrock: boolean; locked: boolean }>,
    }) as {
      fileName: string;
      documentId: string;
      documentRevision: number;
      selectionClipboard: unknown;
      totalSize: { width: number; height: number };
      documentFrame: { x: number; y: number; width: number; height: number };
      hasImage: boolean;
      toolName: ToolName;
      activeLayerId: string | null;
      viewState: {
        panX: number;
        panY: number;
        zoom: number;
        fitScaleCompensation: number;
        rotation: number;
        fitToScreen: boolean;
        scrubbyZoomEnabled?: boolean;
        showPixelGrid?: boolean;
      };
      setViewState: ReturnType<typeof vi.fn>;
      layers: Record<string, { id: string; pos: { x: number; y: number }; isBedrock: boolean; locked: boolean }>;
    }
);

const toolState = vi.hoisted(() => ({ toolArgs: { toolName: 'brush' } as ToolArgs }));

/**
 * `hasActiveSelection` is state, not a mock return value, so it lives beside `storeState`
 * rather than being baked into a `mockReturnValue`: the Meta+J registration reads it on every
 * press and the two halves of that shortcut's contract are "no selection" and "a selection".
 * Default `true` — a document with a selection is the ordinary state for every other test here,
 * and it is what keeps `layerViaCopy` reachable for the press the clipboard describe block makes.
 */
const clipboardState = vi.hoisted(() => ({ hasActiveSelection: true, selectionId: 'selection-1' }));

const dispatch = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ ...storeState, getCurrentState: () => storeState }, dispatch],
}));

vi.mock('../../../contexts/useHistory.ts', () => ({ useHistory: () => ({ canUndo, undo, canRedo, redo }) }));

vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool, handleImageSave }) }));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));

vi.mock('../../../contexts/useFile.tsx', () => ({
  useFile: () => ({ openSaveImageDialog }),
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ arrangeLayer, commitDirtyTool, nudgeLayerByKeyboard }),
}));

vi.mock('../../../hooks/useMoveSelectionGesture.ts', () => ({ useMoveSelectionNudge: () => nudgeSelection }));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: toolState.toolArgs,
    patchToolArgs,
  }),
}));

vi.mock('../../../contexts/useSelectionClipboard.ts', () => ({
  useSelectionClipboard: () => ({
    copyActiveSelection,
    hasActiveSelection: clipboardState.hasActiveSelection,
    activeSelection: clipboardState.hasActiveSelection ? { id: clipboardState.selectionId } : null,
    pasteSelectionClipboard,
    pasteSystemClipboardImage,
    layerViaCopy,
  }),
}));

vi.mock('../../../contexts/PanelLayout.tsx', () => ({
  usePanelLayout: () => ({ layersVisible: true, toggleLayersVisibility }),
}));

function press(key: string, init: Partial<KeyboardEventInit> = {}, target: Element | Document = document) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  const prevented = !fireEvent(target, event);
  return prevented;
}

/**
 * Meta+J is the one registration whose handler awaits (`AppKeyboardShortcuts.tsx` reads
 * `layerViaCopy`'s resolved boolean before it can judge the result), so its report lands a
 * microtask after `fireEvent` returns. `press` stays SYNCHRONOUS for everything else, and for
 * the `preventDefault` assertions it drives, because a key is claimed at `keydown` and not a
 * microtask later. Each `await` is one microtask turn; the handler needs one to resume past its
 * own `await`, so a small fixed count is enough and keeps the absence assertions honest.
 */
async function flushAsync() {
  for (let turn = 0; turn < 4; turn += 1) {
    await Promise.resolve();
  }
}

function renderShortcuts() {
  return render(
    <KeyboardEventsProvider>
      <AppKeyboardShortcuts />
    </KeyboardEventsProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  toggleLayersVisibility.mockReset();
  canUndo.mockReturnValue(false);
  canRedo.mockReturnValue(false);
  // The real hook returns `true` on success (`useSelectionClipboard.ts:61`) and Meta+C now READS
  // that boolean, so the `undefined` a bare `vi.fn()` returns would be indistinguishable from a
  // refused copy in every test that presses the key.
  copyActiveSelection.mockReturnValue(true);
  // Same reason, one more call site: `layerViaCopy` resolves `true` on success
  // (`useSelectionClipboard.ts:107`), and the Meta+J handler AWAITS that boolean to decide
  // whether to report a failure. The `undefined` a bare `vi.fn()` resolves with would read as a
  // refused layer in every test that presses the key.
  layerViaCopy.mockResolvedValue(true);
  clipboardState.hasActiveSelection = true;
  clipboardState.selectionId = 'selection-1';
  openSaveImageDialog.mockResolvedValue({ fileName: 'saved.png', format: 'image/png' });
  handleImageSave.mockReset();
  commitDirtyTool.mockReturnValue({ committed: 'layer' });
  arrangeLayer.mockReset();
  pasteSelectionClipboard.mockResolvedValue(true);
  pasteSystemClipboardImage.mockResolvedValue(false);
  storeState.fileName = 'untitled.png';
  storeState.documentId = 'document-1';
  storeState.documentRevision = 0;
  storeState.selectionClipboard = null;
  storeState.totalSize = { width: 800, height: 600 };
  storeState.documentFrame = { x: 0, y: 0, width: 800, height: 600 };
  storeState.hasImage = true;
  storeState.toolName = 'brush';
  storeState.activeLayerId = 'layer-1';
  storeState.viewState = { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0, fitToScreen: true };
  storeState.setViewState.mockClear();
  storeState.layers['layer-1'] = {
    id: 'layer-1',
    pos: { x: 20, y: 30 },
    isBedrock: false,
    locked: false,
  };
  toolState.toolArgs = { toolName: 'brush' } as ToolArgs;
});

it('shares only tool selection on navigation controls and only view tools on a view slider', () => {
  storeState.toolName = 'reposition';
  const { getByTestId } = render(
    <KeyboardEventsProvider>
      <AppKeyboardShortcuts />
      <button data-testid="navigation" data-keyboard-tools="all" />
      <input data-testid="view" type="range" data-keyboard-tools="view" />
      <input data-testid="other" type="range" />
    </KeyboardEventsProvider>
  );
  for (const id of ['other', 'view', 'navigation']) {
    const target = getByTestId(id);
    target.focus();
    for (const key of ['Enter', 'Escape', 'ArrowRight', ' ']) expect(press(key, {}, target)).toBe(false);
    expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
    press('j', {}, target);
    if (id === 'navigation') expect(goToTool).toHaveBeenCalledExactlyOnceWith('healing-brush');
    else expect(goToTool).not.toHaveBeenCalled();
    goToTool.mockClear();
    press('r', {}, target);
    if (id === 'other') expect(goToTool).not.toHaveBeenCalled();
    else expect(goToTool).toHaveBeenCalledExactlyOnceWith('rotate-view');
    goToTool.mockClear();
  }
});

describe('Move tool selection nudge shortcuts', () => {
  beforeEach(() => {
    nudgeSelection.mockClear();
    nudgeLayerByKeyboard.mockClear();
    storeState.toolName = 'reposition';
  });

  it.each([
    ['ArrowLeft', false, { x: -1, y: 0 }],
    ['ArrowRight', false, { x: 1, y: 0 }],
    ['ArrowUp', true, { x: 0, y: -10 }],
    ['ArrowDown', true, { x: 0, y: 10 }],
  ])('%s with Shift %s moves the selected pixels, not the layer', (key, shiftKey, delta) => {
    renderShortcuts();
    expect(press(key, { shiftKey })).toBe(true);
    expect(nudgeSelection).toHaveBeenCalledExactlyOnceWith(delta);
    expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
  });

  it('still asks when the layer cannot move, so the refusal is shown', () => {
    storeState.layers['layer-1']!.locked = true;
    renderShortcuts();
    expect(press('ArrowLeft')).toBe(true);
    expect(nudgeSelection).toHaveBeenCalledOnce();
  });

  it.each(['selection', 'document', 'same-ID replacement'])('ends the press on a different %s', (change) => {
    const view = renderShortcuts();
    const refresh = () =>
      view.rerender(
        <KeyboardEventsProvider>
          <AppKeyboardShortcuts />
        </KeyboardEventsProvider>
      );
    expect(press('ArrowRight')).toBe(true);
    refresh();
    expect(press('ArrowRight', { repeat: true })).toBe(true);
    if (change === 'selection') clipboardState.selectionId = 'selection-2';
    if (change === 'document') storeState.documentId = 'document-2';
    if (change === 'same-ID replacement') storeState.documentRevision++;
    refresh();
    expect(press('ArrowRight', { repeat: true })).toBe(false);
    expect(nudgeSelection).toHaveBeenCalledTimes(2);
    fireEvent.keyUp(document, { key: 'ArrowRight' });
    expect(press('ArrowRight')).toBe(true);
    expect(nudgeSelection).toHaveBeenCalledTimes(3);
  });

  it('leaves the arrow keys to other tools', () => {
    storeState.toolName = 'brush';
    renderShortcuts();
    expect(press('ArrowLeft')).toBe(false);
    expect(nudgeSelection).not.toHaveBeenCalled();
  });
});

describe('Move tool layer nudge shortcuts', () => {
  const enableNudging = () => {
    storeState.toolName = 'reposition';
    clipboardState.hasActiveSelection = false;
  };

  it.each([
    ['ArrowLeft', {}, -1, 0],
    ['ArrowRight', {}, 1, 0],
    ['ArrowUp', {}, 0, -1],
    ['ArrowDown', {}, 0, 1],
  ] as const)('%s requests a one-pixel live nudge', (key, modifiers, deltaX, deltaY) => {
    enableNudging();
    renderShortcuts();

    expect(press(key, modifiers)).toBe(true);
    expect(nudgeLayerByKeyboard).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      deltaX,
      deltaY,
      distance: 1,
    });
  });

  it('uses a ten-pixel step for Shift+Arrow', () => {
    enableNudging();
    renderShortcuts();

    expect(press('ArrowDown', { shiftKey: true })).toBe(true);
    expect(nudgeLayerByKeyboard).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      deltaX: 0,
      deltaY: 1,
      distance: 10,
    });
  });

  it('continues nudging while the arrow key repeats', () => {
    enableNudging();
    renderShortcuts();
    expect(press('ArrowRight')).toBe(true);
    nudgeLayerByKeyboard.mockClear();

    expect(press('ArrowRight', { repeat: true })).toBe(true);
    expect(nudgeLayerByKeyboard).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      deltaX: 1,
      deltaY: 0,
      distance: 1,
    });
  });

  it('keeps the ten-pixel step for a repeated Shift+Arrow event', () => {
    enableNudging();
    renderShortcuts();
    expect(press('ArrowLeft', { shiftKey: true })).toBe(true);
    nudgeLayerByKeyboard.mockClear();

    expect(press('ArrowLeft', { shiftKey: true, repeat: true })).toBe(true);
    expect(nudgeLayerByKeyboard).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      deltaX: -1,
      deltaY: 0,
      distance: 10,
    });
  });

  it('routes both repeated arrow events to the live writer before React renders', () => {
    enableNudging();
    renderShortcuts();
    expect(press('ArrowRight')).toBe(true);
    nudgeLayerByKeyboard.mockClear();

    expect(press('ArrowRight', { repeat: true })).toBe(true);
    expect(press('ArrowRight', { repeat: true })).toBe(true);

    expect(nudgeLayerByKeyboard).toHaveBeenNthCalledWith(1, {
      id: 'layer-1',
      deltaX: 1,
      deltaY: 0,
      distance: 1,
    });
    expect(nudgeLayerByKeyboard).toHaveBeenNthCalledWith(2, {
      id: 'layer-1',
      deltaX: 1,
      deltaY: 0,
      distance: 1,
    });
  });

  it('routes both repeated Shift+Arrow events as ten-pixel live steps', () => {
    enableNudging();
    renderShortcuts();
    expect(press('ArrowRight', { shiftKey: true })).toBe(true);
    nudgeLayerByKeyboard.mockClear();

    expect(press('ArrowRight', { repeat: true, shiftKey: true })).toBe(true);
    expect(press('ArrowRight', { repeat: true, shiftKey: true })).toBe(true);

    expect(nudgeLayerByKeyboard).toHaveBeenNthCalledWith(1, {
      id: 'layer-1',
      deltaX: 1,
      deltaY: 0,
      distance: 10,
    });
    expect(nudgeLayerByKeyboard).toHaveBeenNthCalledWith(2, {
      id: 'layer-1',
      deltaX: 1,
      deltaY: 0,
      distance: 10,
    });
  });

  it('leaves the browser default available when the live writer refuses a nudge', () => {
    enableNudging();
    renderShortcuts();
    nudgeLayerByKeyboard.mockReturnValueOnce(false);

    expect(press('ArrowRight')).toBe(false);
    expect(nudgeLayerByKeyboard).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      deltaX: 1,
      deltaY: 0,
      distance: 1,
    });
  });

  it('never changes a held layer nudge into a selection nudge', () => {
    enableNudging();
    const view = renderShortcuts();
    expect(press('ArrowRight')).toBe(true);
    clipboardState.hasActiveSelection = true;
    view.rerender(
      <KeyboardEventsProvider>
        <AppKeyboardShortcuts />
      </KeyboardEventsProvider>
    );
    expect(press('ArrowRight', { repeat: true })).toBe(false);
    expect(nudgeSelection).not.toHaveBeenCalled();
    expect(nudgeLayerByKeyboard).toHaveBeenCalledOnce();
    fireEvent.keyUp(document, { key: 'ArrowRight' });
    expect(press('ArrowRight')).toBe(true);
    expect(nudgeSelection).toHaveBeenCalledExactlyOnceWith({ x: 1, y: 0 });
  });

  it('requires a new press before moving another layer on the same canvas', () => {
    enableNudging();
    const view = renderShortcuts();

    expect(press('ArrowLeft')).toBe(true);
    nudgeLayerByKeyboard.mockClear();
    storeState.layers['layer-2'] = {
      id: 'layer-2',
      pos: { x: 40, y: 50 },
      isBedrock: false,
      locked: false,
    };
    storeState.activeLayerId = 'layer-2';
    view.rerender(
      <KeyboardEventsProvider>
        <AppKeyboardShortcuts />
      </KeyboardEventsProvider>
    );

    expect(press('ArrowLeft', { repeat: true })).toBe(false);
    expect(press('ArrowLeft', { repeat: true })).toBe(false);
    expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
    fireEvent.keyUp(document, { key: 'ArrowLeft' });
    expect(press('ArrowLeft')).toBe(true);
    expect(nudgeLayerByKeyboard).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-2',
      deltaX: -1,
      deltaY: 0,
      distance: 1,
    });
  });

  it('uses the active layer after it moves between renders', () => {
    enableNudging();
    const view = renderShortcuts();

    press('ArrowLeft');
    nudgeLayerByKeyboard.mockClear();
    storeState.layers['layer-1']!.pos = { x: 50, y: 70 };
    view.rerender(
      <KeyboardEventsProvider>
        <AppKeyboardShortcuts />
      </KeyboardEventsProvider>
    );

    expect(press('ArrowLeft', { repeat: true })).toBe(true);
    expect(nudgeLayerByKeyboard).toHaveBeenCalledExactlyOnceWith({
      id: 'layer-1',
      deltaX: -1,
      deltaY: 0,
      distance: 1,
    });
  });

  it('only binds arrow nudging while the Move tool is active', () => {
    renderShortcuts();

    expect(press('ArrowLeft')).toBe(false);
    expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
  });

  it('allows native modified and editable-target arrow keys', () => {
    enableNudging();
    renderShortcuts();
    const input = document.createElement('input');
    document.body.append(input);

    try {
      expect(press('ArrowLeft', { ctrlKey: true })).toBe(false);
      expect(press('ArrowRight', {}, input)).toBe(false);
      expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
    } finally {
      input.remove();
    }
  });

  it.each(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'])(
    'leaves %s to a focused slider, held or shifted, so its own step still happens',
    (key) => {
      enableNudging();
      renderShortcuts();
      const slider = document.createElement('input');
      slider.type = 'range';
      document.body.append(slider);

      try {
        for (const init of [{}, { repeat: true }, { shiftKey: true }]) {
          expect(press(key, init, slider)).toBe(false);
        }
        expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
      } finally {
        slider.remove();
      }
    }
  );

  it('leaves checkbox arrows local and still nudges on the canvas', () => {
    enableNudging();
    renderShortcuts();
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    document.body.append(checkbox);

    try {
      expect(press('ArrowRight', {}, checkbox)).toBe(false);
      expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
      expect(press('ArrowRight')).toBe(true);
      expect(nudgeLayerByKeyboard).toHaveBeenCalledTimes(1);
    } finally {
      checkbox.remove();
    }
  });

  it('does not move the layer when a focused control already claimed the arrow key', () => {
    enableNudging();
    renderShortcuts();
    const control = document.createElement('button');
    control.addEventListener('keydown', (event) => event.preventDefault());
    document.body.append(control);

    try {
      expect(press('ArrowRight', {}, control)).toBe(true);
      expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
    } finally {
      control.remove();
    }
  });

  it('does not consume nudge keys during an open document gesture', () => {
    enableNudging();
    renderShortcuts();
    claimDocumentGesture('brush-stroke', 1);

    try {
      expect(press('ArrowLeft')).toBe(false);
      expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
    } finally {
      releaseDocumentGesture('brush-stroke', 1);
    }
  });

  it.each(['no document', 'locked layer', 'bedrock layer', 'missing active layer', 'missing layer record'] as const)(
    'does not consume or move the active layer with %s',
    (reason) => {
      enableNudging();
      if (reason === 'no document') storeState.hasImage = false;
      if (reason === 'locked layer') storeState.layers['layer-1']!.locked = true;
      if (reason === 'bedrock layer') storeState.layers['layer-1']!.isBedrock = true;
      if (reason === 'missing active layer') storeState.activeLayerId = null;
      if (reason === 'missing layer record') storeState.activeLayerId = 'missing-layer';
      renderShortcuts();

      expect(press('ArrowLeft')).toBe(false);
      expect(nudgeLayerByKeyboard).not.toHaveBeenCalled();
    }
  );
});

describe('Layers panel visibility shortcut', () => {
  it('toggles only on plain F7 and ignores key repeat and modifiers', () => {
    renderShortcuts();

    expect(press('F7')).toBe(true);
    expect(toggleLayersVisibility).toHaveBeenCalledTimes(1);

    for (const modifiers of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      expect(press('F7', modifiers)).toBe(false);
    }
    expect(press('F7', { repeat: true })).toBe(true);
    expect(toggleLayersVisibility).toHaveBeenCalledTimes(1);
  });

  it('leaves F7 available to editable controls', () => {
    renderShortcuts();
    const input = document.createElement('input');
    document.body.append(input);

    expect(press('F7', {}, input)).toBe(false);
    expect(toggleLayersVisibility).not.toHaveBeenCalled();

    input.remove();
  });

  it('moves focus to History before hiding Layers when focus is anywhere in its group', () => {
    renderShortcuts();
    const layersPanel = document.createElement('div');
    layersPanel.id = 'panel-group-layers';
    const layersHeader = document.createElement('div');
    layersHeader.id = 'panel-header-layers';
    layersHeader.tabIndex = 0;
    const headerAction = document.createElement('button');
    const layersBody = document.createElement('div');
    layersBody.id = 'panel-body-layers';
    const focusedControl = document.createElement('button');
    layersBody.append(focusedControl);
    layersPanel.append(layersHeader, headerAction, layersBody);
    const historyTab = document.createElement('button');
    historyTab.id = 'panel-header-history';
    document.body.append(layersPanel, historyTab);

    for (const target of [layersHeader, headerAction, focusedControl]) {
      target.focus();
      press('F7');
      expect(historyTab).toHaveFocus();
    }

    expect(toggleLayersVisibility).toHaveBeenCalledTimes(3);
    layersPanel.remove();
    historyTab.remove();
  });
});

describe('layer Arrange shortcuts', () => {
  it.each([
    [']', {}, 'bring-forward'],
    ['}', { shiftKey: true }, 'bring-to-front'],
    ['[', {}, 'send-backward'],
    ['{', { shiftKey: true }, 'send-to-back'],
  ] as const)('maps Meta/Ctrl+%s to %s', (key, modifiers, command) => {
    renderShortcuts();

    expect(press(key, { metaKey: true, ...modifiers })).toBe(true);
    expect(arrangeLayer).toHaveBeenCalledExactlyOnceWith(command);
  });

  it('does not arrange layers when no document is loaded', () => {
    storeState.hasImage = false;
    renderShortcuts();

    press(']', { metaKey: true });
    press('}', { metaKey: true, shiftKey: true });
    press('[', { ctrlKey: true });
    press('{', { ctrlKey: true, shiftKey: true });

    expect(arrangeLayer).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('AppKeyboardShortcuts guards', () => {
  it('does nothing at all while no image is loaded', () => {
    storeState.hasImage = false;
    renderShortcuts();

    for (const key of ['b', 'c', 'v', 'j', 'u', 't', 'l', 'w', 'm', 'p']) {
      press(key);
    }
    expect(press('t', { metaKey: true })).toBe(false);
    expect(press('t', { ctrlKey: true })).toBe(false);
    press('z', { metaKey: true });
    press('y', { metaKey: true });

    expect(goToTool).not.toHaveBeenCalled();
    expect(patchToolArgs).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();
    expect(copyActiveSelection).not.toHaveBeenCalled();
    expect(pasteSelectionClipboard).not.toHaveBeenCalled();
    expect(layerViaCopy).not.toHaveBeenCalled();
  });

  it.each([
    ['text', 'text'],
    ['password', 'password'],
    ['search', 'search'],
    ['email', 'email'],
    ['url', 'url'],
    ['tel', 'tel'],
    ['number', 'number'],
  ])('does not run any shortcut while a %s input is focused', (_type, type) => {
    renderShortcuts();
    const input = document.createElement('input');
    input.type = type;
    document.body.appendChild(input);

    press('b', {}, input);
    press('t', {}, input);
    press('z', { metaKey: true }, input);
    press('c', { metaKey: true }, input);

    expect(goToTool).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
    expect(copyActiveSelection).not.toHaveBeenCalled();
  });

  it('does not run any shortcut while a textarea is focused', () => {
    renderShortcuts();
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);

    press('t', {}, textarea);
    press('z', { ctrlKey: true }, textarea);

    expect(goToTool).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
  });

  it('does not run any shortcut while a contenteditable element is focused', () => {
    renderShortcuts();
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    document.body.appendChild(editable);

    press('p', {}, editable);

    expect(goToTool).not.toHaveBeenCalled();
  });

  it('keeps bare tools off checkbox keys and runs them on the canvas', () => {
    renderShortcuts();
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    document.body.appendChild(checkbox);

    press('t', {}, checkbox);
    expect(goToTool).not.toHaveBeenCalled();
    press('t');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('text');
  });

  it('is case insensitive for the shortcut key', () => {
    renderShortcuts();

    press('T');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('text');
  });

  it('ignores a shortcut when only one of meta/ctrl is held', () => {
    canUndo.mockReturnValue(true);
    renderShortcuts();

    press('z', { metaKey: true });
    expect(undo).toHaveBeenCalledTimes(1);

    undo.mockClear();
    press('z');
    expect(undo).not.toHaveBeenCalled();

    press('z', { ctrlKey: true });
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('prevents the browser default only for shortcuts that ask for it', () => {
    renderShortcuts();

    expect(press('z', { metaKey: true })).toBe(true);
    expect(press('b')).toBe(false);
  });
});

describe('AppKeyboardShortcuts undo and redo', () => {
  it('undoes history when the history allows it', () => {
    canUndo.mockReturnValue(true);
    renderShortcuts();

    press('z', { metaKey: true });

    expect(undo).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the history cannot undo', () => {
    renderShortcuts();

    press('z', { metaKey: true });

    expect(undo).not.toHaveBeenCalled();
  });

  it('redoes on Meta+Shift+Z only when redo is available', () => {
    renderShortcuts();
    press('z', { metaKey: true, shiftKey: true });
    expect(redo).not.toHaveBeenCalled();

    canRedo.mockReturnValue(true);
    press('z', { metaKey: true, shiftKey: true });
    expect(redo).toHaveBeenCalledTimes(1);
  });

  it('redoes on Ctrl+Y without touching undo', () => {
    canRedo.mockReturnValue(true);
    renderShortcuts();

    press('y', { ctrlKey: true });

    expect(redo).toHaveBeenCalledTimes(1);
    expect(undo).not.toHaveBeenCalled();
  });

  it('propagates a throwing canUndo() out of the keydown handler (AppKeyboardShortcuts.tsx:117 has no try/catch)', () => {
    const seen: string[] = [];
    const onError = (event: ErrorEvent) => {
      seen.push(event.message);
      event.preventDefault();
    };
    canUndo.mockImplementation(() => {
      throw new Error('history exploded');
    });
    window.addEventListener('error', onError);
    try {
      renderShortcuts();
      press('z', { metaKey: true });
    } finally {
      window.removeEventListener('error', onError);
    }

    expect(seen).toEqual(['history exploded']);
    expect(undo).not.toHaveBeenCalled();
  });

  it('re-invokes canUndo() and re-throws on every subsequent Meta+Z press (stale registry entry)', () => {
    const seen: string[] = [];
    const onError = (event: ErrorEvent) => {
      seen.push(event.message);
      event.preventDefault();
    };
    let attempts = 0;
    canUndo.mockImplementation(() => {
      attempts += 1;
      throw new Error(`history exploded #${attempts}`);
    });
    window.addEventListener('error', onError);
    try {
      renderShortcuts();
      press('z', { metaKey: true });
      press('z', { metaKey: true });
      press('z', { metaKey: true });
    } finally {
      window.removeEventListener('error', onError);
    }

    expect(attempts).toBe(3);
    expect(seen).toEqual(['history exploded #1', 'history exploded #2', 'history exploded #3']);
  });

  it('calls canUndo() again on a later press even after an earlier throw (AppKeyboardShortcuts.tsx:117 keeps the stale entry)', () => {
    const onError = (event: ErrorEvent) => event.preventDefault();
    let attempts = 0;
    canUndo.mockImplementation(() => {
      attempts += 1;
      if (attempts === 1) throw new Error('history exploded');
      return true;
    });
    window.addEventListener('error', onError);
    try {
      renderShortcuts();
      press('z', { metaKey: true });
      press('z', { metaKey: true });
    } finally {
      window.removeEventListener('error', onError);
    }

    expect(attempts).toBe(2);
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it.fails(
    'retires the Meta+Z shortcut after canUndo() throws instead of re-invoking it (AppKeyboardShortcuts.tsx:117)',
    () => {
      const onError = (event: ErrorEvent) => event.preventDefault();
      let attempts = 0;
      canUndo.mockImplementation(() => {
        attempts += 1;
        if (attempts === 1) throw new Error('history exploded');
        return true;
      });
      window.addEventListener('error', onError);
      try {
        renderShortcuts();
        press('z', { metaKey: true });
        press('z', { metaKey: true });
      } finally {
        window.removeEventListener('error', onError);
      }

      expect(attempts).toBe(1);
      expect(undo).not.toHaveBeenCalled();
    }
  );
});

describe('AppKeyboardShortcuts clipboard', () => {
  it('copies the active selection with Meta+C and pastes with Meta+V', async () => {
    renderShortcuts();

    press('c', { metaKey: true });
    press('v', { metaKey: true });

    expect(copyActiveSelection).toHaveBeenCalledTimes(1);
    expect(pasteSelectionClipboard).toHaveBeenCalledExactlyOnceWith();
    await flushAsync();
    expect(pasteSystemClipboardImage).not.toHaveBeenCalled();
  });

  it('falls back to the system image clipboard when the in-app clipboard is empty', async () => {
    pasteSelectionClipboard.mockResolvedValue(false);
    pasteSystemClipboardImage.mockResolvedValue(true);
    renderShortcuts();

    press('v', { metaKey: true });
    await flushAsync();

    expect(pasteSelectionClipboard).toHaveBeenCalledExactlyOnceWith();
    expect(pasteSystemClipboardImage).toHaveBeenCalledExactlyOnceWith({
      documentId: 'document-1',
      documentRevision: 0,
    });
  });

  it('does not replace a failed in-app paste with an unrelated system clipboard image', async () => {
    pasteSelectionClipboard.mockResolvedValue(false);
    storeState.selectionClipboard = { bitmap: {} };
    renderShortcuts();

    press('v', { metaKey: true });
    await flushAsync();

    expect(pasteSystemClipboardImage).not.toHaveBeenCalled();
  });

  it.each([
    ['document identity', 'incoming-document', 0],
    ['document revision', 'document-1', 1],
  ] as const)('does not fall back when only the %s changes during Paste', async (_field, documentId, revision) => {
    let resolvePaste!: (pasted: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolvePaste = resolve;
    });
    pasteSelectionClipboard.mockReturnValueOnce(pending);
    renderShortcuts();

    expect(press('v', { metaKey: true })).toBe(true);
    expect(pasteSelectionClipboard).toHaveBeenCalledTimes(1);
    expect(pasteSystemClipboardImage).not.toHaveBeenCalled();

    storeState.documentId = documentId;
    storeState.documentRevision = revision;
    resolvePaste(false);
    await flushAsync();

    expect(pasteSystemClipboardImage).not.toHaveBeenCalled();
  });

  it.each([
    ['disappears', true, false],
    ['appears', false, true],
  ] as const)(
    'uses the request-start clipboard state when a local entry %s during Paste',
    async (_change, presentAtStart, presentAtSettlement) => {
      let resolvePaste!: (pasted: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        resolvePaste = resolve;
      });
      const localEntry = { bitmap: {} };
      storeState.selectionClipboard = presentAtStart ? localEntry : null;
      pasteSelectionClipboard.mockReturnValueOnce(pending);
      renderShortcuts();

      expect(press('v', { ctrlKey: true })).toBe(true);
      expect(pasteSelectionClipboard).toHaveBeenCalledTimes(1);
      expect(pasteSystemClipboardImage).not.toHaveBeenCalled();

      storeState.selectionClipboard = presentAtSettlement ? localEntry : null;
      resolvePaste(false);
      await flushAsync();

      if (presentAtStart) {
        expect(pasteSystemClipboardImage).not.toHaveBeenCalled();
      } else {
        expect(pasteSystemClipboardImage).toHaveBeenCalledExactlyOnceWith({
          documentId: 'document-1',
          documentRevision: 0,
        });
      }
    }
  );

  it('reports a Meta+C copy that returns false instead of dropping the failure', () => {
    // A missing snapshot returns false. The shortcut consumes the key and reports the failure.
    copyActiveSelection.mockReturnValue(false);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('c', { metaKey: true });

      expect(copyActiveSelection).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to copy selection');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('logs nothing when Meta+C copies successfully', () => {
    // The other half of the contract, and the one an unconditional `console.error` would pass
    // while breaking every copy: a successful copy is not a failure.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('c', { metaKey: true });

      expect(copyActiveSelection).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('does not repeat the copy, or the failure report, while Meta+C is held', () => {
    // The spam risk the new log could have introduced, pinned in the direction that matters:
    // the registration does NOT set `repeat`, and `useKeyboardEvents.tsx:154` drops an
    // `event.repeat` BEFORE `onKeyDown` runs, so a held key never reaches the copy and never
    // reaches the log. Give this registration `repeat: true` and the refusal below would
    // repeat at the OS auto-repeat rate, one line per repeat.
    copyActiveSelection.mockReturnValue(false);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      expect(press('c', { metaKey: true })).toBe(true);

      const repeats = Array.from({ length: 5 }, () => press('c', { metaKey: true, repeat: true }));

      // The key is still claimed for the lifetime of the press, which is what the provider's
      // own comment at `useKeyboardEvents.tsx:148-153` pins: a repeat cancels the browser
      // default and then stops.
      expect(repeats).toEqual([true, true, true, true, true]);
      expect(copyActiveSelection).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    'reports a thrown Copy once and allows the next press (%j)',
    (modifiers) => {
      const failure = new Error('copy failed');
      copyActiveSelection.mockImplementationOnce(() => {
        throw failure;
      });
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        renderShortcuts();
        expect(press('c', modifiers)).toBe(true);
        expect(press('c', { ...modifiers, repeat: true })).toBe(true);
        expect(copyActiveSelection).toHaveBeenCalledTimes(1);
        expect(report).toHaveBeenCalledExactlyOnceWith('Failed to copy selection', failure);
        expect(press('c', modifiers)).toBe(true);
        expect(copyActiveSelection).toHaveBeenCalledTimes(2);
        expect(report).toHaveBeenCalledTimes(1);
      } finally {
        report.mockRestore();
      }
    }
  );

  it.each([
    ['internal', 'throw'],
    ['internal', 'reject'],
    ['system', 'throw'],
    ['system', 'reject'],
  ] as const)('contains a %s Paste %s and permits retry', async (stage, fault) => {
    const failure = new Error('paste failed');
    const failingMock = stage === 'internal' ? pasteSelectionClipboard : pasteSystemClipboardImage;
    if (stage === 'system') pasteSelectionClipboard.mockResolvedValueOnce(false);
    let rejectPaste!: (error: Error) => void;
    if (fault === 'throw') {
      failingMock.mockImplementationOnce(() => {
        throw failure;
      });
    } else {
      failingMock.mockImplementationOnce(
        () =>
          new Promise<boolean>((_, reject) => {
            rejectPaste = reject;
          })
      );
    }
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unhandled = vi.fn();
    // In jsdom Node, a leaked promise is reported by the process, not window.
    process.on('unhandledRejection', unhandled);
    try {
      renderShortcuts();
      expect(press('v', { ctrlKey: true })).toBe(true);
      expect(press('v', { ctrlKey: true, repeat: true })).toBe(true);
      await flushAsync();
      expect(pasteSelectionClipboard).toHaveBeenCalledTimes(1);
      const expectedSystemCalls = stage === 'system' ? 1 : 0;
      expect(pasteSystemClipboardImage).toHaveBeenCalledTimes(expectedSystemCalls);
      if (stage === 'system') {
        expect(pasteSystemClipboardImage).toHaveBeenCalledExactlyOnceWith({
          documentId: 'document-1',
          documentRevision: 0,
        });
      }
      if (fault === 'reject') {
        expect(report).not.toHaveBeenCalled();
        rejectPaste(failure);
      }
      // A microtask flush alone cannot observe Node's unhandled-rejection event.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(report).toHaveBeenCalledExactlyOnceWith('Failed to paste clipboard', failure);
      expect(unhandled).not.toHaveBeenCalled();
      expect(pasteSystemClipboardImage).toHaveBeenCalledTimes(expectedSystemCalls);

      expect(press('v', { metaKey: true })).toBe(true);
      await flushAsync();
      expect(pasteSelectionClipboard).toHaveBeenCalledTimes(2);
      expect(pasteSystemClipboardImage).toHaveBeenCalledTimes(expectedSystemCalls);
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
      report.mockRestore();
    }
  });

  it('leaves Copy and Paste to a text field without invoking editor commands', () => {
    renderShortcuts();
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    try {
      expect(press('c', { metaKey: true }, input)).toBe(false);
      expect(press('v', { ctrlKey: true }, input)).toBe(false);
      expect(copyActiveSelection).not.toHaveBeenCalled();
      expect(pasteSelectionClipboard).not.toHaveBeenCalled();
      expect(pasteSystemClipboardImage).not.toHaveBeenCalled();
    } finally {
      input.remove();
    }
  });

  it('duplicates through the clipboard with Meta+J', () => {
    renderShortcuts();

    press('j', { metaKey: true });

    expect(layerViaCopy).toHaveBeenCalledTimes(1);
    expect(copyActiveSelection).not.toHaveBeenCalled();
  });

  it('reports a Meta+J that resolves false instead of dropping the failure', async () => {
    // `layerViaCopy`'s null-snapshot exits are an in-band channel, not a state: the module that
    // produces them records that its callers are expected to report them
    // (`src/util/selection.ts:420-428`), and every `copyActiveSelection` caller does. This
    // registration was the one caller in the family that discarded the boolean, so a degenerate
    // polygon, an unclampable rectangle or an unmounted canvas arrived with nothing behind it.
    layerViaCopy.mockResolvedValue(false);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('j', { metaKey: true });
      await flushAsync();

      expect(layerViaCopy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith('Failed to create a layer from the active selection');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('reports the original Layer via Copy rejection once from Meta+J', async () => {
    const failure = new Error('selection snapshot readback failed');
    let rejectCopy!: (error: Error) => void;
    layerViaCopy.mockReturnValueOnce(
      new Promise<boolean>((_, reject) => {
        rejectCopy = reject;
      })
    );
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);

    try {
      renderShortcuts();

      expect(press('j', { metaKey: true })).toBe(true);
      expect(press('j', { metaKey: true, repeat: true })).toBe(true);
      expect(layerViaCopy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      rejectCopy(failure);
      await flushAsync();

      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith(
        'Failed to create a layer from the active selection',
        failure
      );
      expect(consoleErrorSpy.mock.calls[0]?.[1]).toBe(failure);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
      consoleErrorSpy.mockRestore();
    }
  });

  it('logs nothing when Meta+J resolves true', async () => {
    // The other half of that contract, and the one an unconditional `console.error` would pass
    // while breaking every successful layer-via-copy.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('j', { metaKey: true });
      await flushAsync();

      expect(layerViaCopy).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('treats Meta+J with nothing selected as a no-op, not as a reported failure', async () => {
    // An empty selection is a STATE. `layerViaCopy` would return `false` at
    // `useSelectionClipboard.ts:90` before touching anything, so reporting that boolean would put
    // a console error in front of a user who opened a document and pressed Cmd+J before making a
    // selection. This is the treatment Meta+Z already gets on an empty history — pinned below as
    // a silent no-op — and the one every `copyActiveSelection` button guard gets by returning
    // BEFORE it calls. Not calling at all is the point: a refusal that was never a refusal.
    clipboardState.hasActiveSelection = false;
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('j', { metaKey: true });
      await flushAsync();

      expect(layerViaCopy).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('keeps claiming Cmd+J with and without a selection, so the browser default stays suppressed', () => {
    // THE reason `enabled` is `hasImage` and the empty case is answered in the handler instead.
    // `useKeyboardEvents.tsx:111` resolves `enabled` with a `continue` that runs BEFORE the
    // `preventDefault` at :140, so gating this registration on the selection would stop it
    // cancelling the browser default for the key — and Ctrl+J is Downloads in Chrome on Windows
    // and Linux, which turns a silent no-op into an out-of-app page mid-edit. Give this
    // registration `enabled: hasImage && hasActiveSelection` and the SECOND half goes red.
    const tree = (
      <KeyboardEventsProvider>
        <AppKeyboardShortcuts />
      </KeyboardEventsProvider>
    );
    const { rerender } = render(tree);

    expect(press('j', { metaKey: true })).toBe(true);

    clipboardState.hasActiveSelection = false;
    rerender(tree);

    expect(press('j', { metaKey: true })).toBe(true);
  });

  it('switches to the move tool with a bare V but never with Meta+V', () => {
    renderShortcuts();

    press('v', { metaKey: true });
    expect(goToTool).not.toHaveBeenCalled();

    press('v');
    expect(goToTool).toHaveBeenCalledExactlyOnceWith('reposition');
  });

  it('switches to the crop tool with a bare C but never with Meta+C', () => {
    renderShortcuts();

    press('c', { metaKey: true });
    expect(goToTool).not.toHaveBeenCalled();

    press('c');
    expect(goToTool).toHaveBeenCalledExactlyOnceWith('crop');
  });
});

describe('AppKeyboardShortcuts save', () => {
  /**
   * Adobe's own shortcut table gives Save as `Ctrl+S` on Windows and `Cmd+S` on macOS
   * (`helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html`),
   * so the two platforms are two ROWS rather than one row described in prose: a registration that
   * bound only `meta` would leave every Windows and Linux user on the browser's Save Page, and
   * `matchesShortcut` compares `(event.metaKey || event.ctrlKey)` against the single declared
   * `mod`, which is what makes one registration cover both.
   *
   * These rows assert against `saveDocument`'s own mocks, not against a shared save hook: the
   * handler restates the header's four steps rather than calling an extracted `useSaveDocument`,
   * so a change to that sequence shows up HERE rather than in one place. That is the duplication
   * the component comment records on purpose, and this block is the fourth place to look when the
   * save stops matching `File > Save`.
   */
  it.each([
    ['macOS', { metaKey: true }],
    ['Windows and Linux', { ctrlKey: true }],
  ])('opens the SaveDialog with mod+S on %s', async (_platform, modifiers) => {
    renderShortcuts();

    expect(press('s', modifiers)).toBe(true);
    await flushAsync();

    expect(commitDirtyTool).toHaveBeenCalledTimes(1);
    expect(openSaveImageDialog).toHaveBeenCalledExactlyOnceWith({
      fileName: 'untitled.png',
      layers: { committed: 'layer' },
      size: { width: 800, height: 600 },
      documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    });
    expect(handleImageSave).toHaveBeenCalledExactlyOnceWith({ fileName: 'saved.png', format: 'image/png' });
  });

  it('commits the pending tool preview before the dialog is handed the document', async () => {
    // Pins the ORDER, which is the part a wrong flow would actually get wrong: a save that
    // staged the document first would call both mocks and export the un-committed record.
    // It does NOT pin the `flushSync` around `commitDirtyTool` — that wrapper exists to force
    // the commit to land before the read in production, and a synchronous mock cannot observe a
    // React batch at all. Dropping the wrapper leaves this row green; what catches a reordered
    // flow is the `layers` argument in the table row above.
    renderShortcuts();

    press('s', { ctrlKey: true });
    await flushAsync();

    expect(commitDirtyTool.mock.invocationCallOrder[0]).toBeLessThan(openSaveImageDialog.mock.invocationCallOrder[0]);
  });

  it('records nothing when the dialog is cancelled, because a cancel is not a save', async () => {
    // `null` is the in-band refusal every caller of `openSaveImageDialog` guards with `if (data)`.
    // Treating it as a failure would put a console error in front of a user who simply changed
    // their mind, which is the same mistake the Meta+C and Meta+J rows above pin against.
    openSaveImageDialog.mockResolvedValue(null);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('s', { metaKey: true });
      await flushAsync();

      expect(openSaveImageDialog).toHaveBeenCalledTimes(1);
      expect(handleImageSave).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('cancels the browser Save Page default, which is the whole reason to claim the key', () => {
    renderShortcuts();

    // `press` reports the `preventDefault`, not a side effect of saving. `Ctrl+S`/`Cmd+S` is the
    // browser's own Save Page in every engine, so an in-app Save that also saved the HTML would be
    // worse than the missing shortcut this replaces.
    expect(press('s', { ctrlKey: true })).toBe(true);
    expect(press('s', { metaKey: true })).toBe(true);

    // And a bare `s` is still the Clone Stamp's own key, unclaimed by this registration: every
    // other `s` in the file declares `mod: false`, so a press carrying either modifier fails
    // their `mod` test before their undeclared `shift`/`alt` are ever compared.
    expect(press('s')).toBe(false);
    expect(goToTool).toHaveBeenCalledExactlyOnceWith('clone-stamp');
  });

  it.each([
    ['a text input', 'input'],
    ['a textarea', 'textarea'],
  ])('does not save from inside %s, and leaves the key to the browser there', (_label, tag) => {
    renderShortcuts();
    const field = document.createElement(tag);
    if (tag === 'input') (field as HTMLInputElement).type = 'text';
    document.body.appendChild(field);

    // `useKeyboardEvents` checks editable ownership BEFORE
    // `preventDefault`, so a focused text field neither runs the save flow nor has its browser
    // Save Page cancelled. That is the file's uniform rule and it is what stops a Ctrl+S aimed at
    // the SaveDialog's own file-name field from re-entering the save flow underneath the dialog.
    expect(press('s', { ctrlKey: true }, field)).toBe(false);
    expect(press('s', { metaKey: true }, field)).toBe(false);

    expect(commitDirtyTool).not.toHaveBeenCalled();
    expect(openSaveImageDialog).not.toHaveBeenCalled();
    expect(goToTool).not.toHaveBeenCalled();
  });

  it('does nothing at all while no image is loaded, and does not claim the key either', () => {
    storeState.hasImage = false;
    renderShortcuts();

    // `useKeyboardEvents` resolves `enabled` with a `continue` that runs BEFORE `preventDefault`,
    // so a disabled registration cannot cancel the browser default. This row pins that
    // consequence rather than pretending it away: with no document there is nothing to save, and
    // the key is handed back rather than swallowed by a registration that would do nothing.
    expect(press('s', { ctrlKey: true })).toBe(false);

    expect(commitDirtyTool).not.toHaveBeenCalled();
    expect(openSaveImageDialog).not.toHaveBeenCalled();
    expect(handleImageSave).not.toHaveBeenCalled();
  });

  it('reaches the save flow on Shift+mod+S too, because that is Adobe’s Save As', async () => {
    // This app's only save IS Save As — `useFile.tsx` proposes "<name> (copy)" — so the chord
    // Adobe pairs with Save belongs on the same dialog rather than nowhere. `shift` is left
    // undeclared, which is what lets it fall through exactly as it does for `I`/`E`/`S`.
    renderShortcuts();

    press('s', { ctrlKey: true, shiftKey: true });
    await flushAsync();

    expect(openSaveImageDialog).toHaveBeenCalledTimes(1);
    expect(goToTool).not.toHaveBeenCalled();
    expect(patchToolArgs).not.toHaveBeenCalled();
  });

  it('saves rather than setting a Sponge mode on mod+S', async () => {
    // The inverse direction of the row the tool-cycling block pins: with the Sponge selected,
    // `Alt+Shift+S` is Saturate and a bare `S` is still the Clone Stamp, but `Ctrl+S` carries
    // `mod` and neither of those declares it, so the save flow gets the press.
    storeState.toolName = 'sponge';
    renderShortcuts();

    press('s', { ctrlKey: true });
    await flushAsync();

    expect(openSaveImageDialog).toHaveBeenCalledTimes(1);
    expect(patchToolArgs).not.toHaveBeenCalled();
    expect(goToTool).not.toHaveBeenCalled();
  });

  it('does not re-open the dialog on auto-repeat, because one press is one save', async () => {
    renderShortcuts();

    // An orphan repeat reserves the browser default without starting a save.
    expect(press('s', { ctrlKey: true, repeat: true })).toBe(true);
    await flushAsync();
    expect(openSaveImageDialog).not.toHaveBeenCalled();

    expect(press('s', { ctrlKey: true })).toBe(true);
    await flushAsync();
    expect(openSaveImageDialog).toHaveBeenCalledTimes(1);

    // Keep cancelling the browser default for a real held shortcut.
    expect(press('s', { ctrlKey: true, repeat: true })).toBe(true);
    await flushAsync();
    expect(openSaveImageDialog).toHaveBeenCalledTimes(1);
  });

  it('refuses mod+S while a document gesture is open, before it can consume the gesture’s preview', () => {
    // `mutatesDocument` is left at its `true` default, and `saveDocument` commits a live tool
    // preview — so the refusal has to happen at `keydown`, before dispatch and therefore before
    // `commitDirtyTool`. A mid-gesture save would bake the preview the gesture's own release is
    // about to write. The press is dropped, not queued: there is no flush point, and the
    // correct post-release target is the gesture's OWN history entry, which does not exist yet.
    renderShortcuts();
    claimDocumentGesture('rectangular-selection', 1);

    try {
      expect(press('s', { ctrlKey: true })).toBe(false);

      expect(commitDirtyTool).not.toHaveBeenCalled();
      expect(openSaveImageDialog).not.toHaveBeenCalled();
    } finally {
      releaseDocumentGesture('rectangular-selection', 1);
    }
  });

  it('refuses mod+V while a document gesture is open', () => {
    renderShortcuts();
    claimDocumentGesture('rectangular-selection', 1);

    try {
      expect(press('v', { ctrlKey: true })).toBe(false);
      expect(pasteSelectionClipboard).not.toHaveBeenCalled();
      expect(pasteSystemClipboardImage).not.toHaveBeenCalled();
    } finally {
      releaseDocumentGesture('rectangular-selection', 1);
    }
  });

  it('reports a throwing commitDirtyTool instead of letting it escape the document listener', async () => {
    commitDirtyTool.mockImplementation(() => {
      throw new Error('commit failed');
    });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('s', { metaKey: true });
      await flushAsync();

      expect(openSaveImageDialog).not.toHaveBeenCalled();
      expect(handleImageSave).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith('Unable to prepare document export', expect.any(Error));
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('reports a rejected save the way the header does, so a failed export is not silent', async () => {
    openSaveImageDialog.mockRejectedValue(new Error('disk offline'));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      renderShortcuts();

      press('s', { ctrlKey: true });
      await flushAsync();

      expect(handleImageSave).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith('Unable to prepare document export', expect.any(Error));
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

describe('AppKeyboardShortcuts tool cycling', () => {
  it('selects the brush group anchor for a bare B from any other tool', () => {
    storeState.toolName = 'text';
    renderShortcuts();

    press('b');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('brush');
  });

  it('keeps the current brush group member for a bare B', () => {
    storeState.toolName = 'pencil';
    renderShortcuts();

    press('b');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('pencil');
  });

  it.each([
    ['brush', 'pencil'],
    ['pencil', 'color-replacement'],
    ['color-replacement', 'brush'],
  ])('cycles Shift+B from %s to %s', (from, to) => {
    // The brush group is three members now (brush, pencil, color-replacement). Eraser has
    // its own Photoshop `E` group, so Shift+B must not cross into it.
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('b', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it.each([['brush'], ['pencil'], ['color-replacement']])('keeps %s on a bare B', (tool) => {
    // The bare-key arm of `selectBrushTool` keeps the current tool when it is already in the
    // group and otherwise falls to the group's anchor (brush).
    storeState.toolName = tool as ToolName;
    renderShortcuts();

    press('b');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(tool);
  });

  it.each([
    ['freehand-lasso', 'polygonal-lasso'],
    ['polygonal-lasso', 'feather-magnetic-lasso'],
    ['feather-magnetic-lasso', 'freehand-lasso'],
  ])('cycles Shift+L from %s to %s', (from, to) => {
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('l', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it('starts the lasso cycle at the freehand lasso for a non-member tool', () => {
    storeState.toolName = 'text';
    renderShortcuts();

    press('l', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('polygonal-lasso');
  });

  it('keeps the current lasso group member for a bare L', () => {
    storeState.toolName = 'polygonal-lasso';
    renderShortcuts();

    press('l');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('polygonal-lasso');
  });

  it.each([
    ['rectangular-selection', 'elliptical-selection'],
    ['elliptical-selection', 'single-row-marquee'],
    ['single-row-marquee', 'single-column-marquee'],
    ['single-column-marquee', 'rectangular-selection'],
  ])('cycles Shift+M from %s to %s', (from, to) => {
    // `M` is the MARQUEE tile, and the marquee tile holds all four of Adobe's marquee tools
    // in flyout order: rectangular, elliptical, single row, single column
    // (`toolbar-mapping.ts:43`-`:47`). The magic wand moved to the object-selection tile on
    // `W` when the quick selection joined it, so `M` no longer reaches it —
    // `AppKeyboardShortcuts.tsx:25`. The cycle wraps, so the last member returns to the first.
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('m', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it.each([
    ['magic-wand', 'quick-selection'],
    ['quick-selection', 'magic-wand'],
  ])('cycles Shift+W from %s to %s', (from, to) => {
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('w', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it.each([
    ['paint-bucket', 'gradient'],
    ['gradient', 'paint-bucket'],
  ])('cycles Shift+G from %s to %s', (from, to) => {
    // `G` is the fill tile: one click against one drag, sharing the pair of options bars.
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('g', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it.each([
    ['dodge', 'burn'],
    ['burn', 'sponge'],
    ['sponge', 'dodge'],
  ])('cycles Shift+O from %s to %s', (from, to) => {
    // `O` is the whole toning flyout - Dodge, Burn and Sponge, in Adobe's order - so the
    // cycle wraps over THREE tools. Only the first two share an options bar; the Sponge has
    // Mode and Flow where the pair has Range and Exposure, which is why it gets its own.
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('o', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it('gives the Sponge Alt+Shift+S, which the Clone Stamp bare S would otherwise swallow', () => {
    // The Clone Stamp registers `key: 's', mod: false` and DECLARES no `shift` or `alt`.
    // `matchesShortcut` only compares a modifier a registration actually declares
    // (`src/hooks/useKeyboardEvents.tsx:70-77`), so that registration matches Alt+Shift+S as
    // readily as a bare `s`, and dispatch is last-registered-wins
    // (`useKeyboardEvents.tsx:109` walks the array backwards). Registered before it, the
    // Sponge's Saturate key silently reached the Clone Stamp instead — found by an e2e run,
    // not by any unit test, which is why this one exists.
    //
    // Asserted as an ORDER claim: the Sponge wins, the Clone Stamp does not move, and the
    // Sponge's own mode is written. A second row below proves the inverse direction still
    // reaches the Clone Stamp, so this cannot be made green by disabling it wholesale.
    storeState.toolName = 'sponge';
    renderShortcuts();

    press('s', { shiftKey: true, altKey: true });

    expect(goToTool).not.toHaveBeenCalled();
    expect(patchToolArgs).toHaveBeenCalledWith('sponge', { mode: 'saturate' });
  });

  it.each([
    ['dodge', 's', 'shadows'],
    ['dodge', 'm', 'midtones'],
    ['dodge', 'h', 'highlights'],
    ['burn', 's', 'shadows'],
    ['burn', 'm', 'midtones'],
    ['burn', 'h', 'highlights'],
  ] as const)('sets the %s range to %s on Alt+Shift+%s', (toolName, key, range) => {
    storeState.toolName = toolName;
    toolState.toolArgs = {
      toolName,
      exposure: 50,
      range: 'midtones',
      size: 20,
      hardness: 0.5,
      points: [],
    };
    renderShortcuts();

    press(key, { shiftKey: true, altKey: true });

    expect(patchToolArgs).toHaveBeenCalledExactlyOnceWith(toolName, { range });
    expect(goToTool).not.toHaveBeenCalled();
  });

  it('still selects the Clone Stamp on a bare S and on Shift+S', () => {
    // The other half of the row above: pinning that the Sponge's chord takes precedence must
    // not have been achieved by narrowing the Clone Stamp's own registration.
    storeState.toolName = 'brush';
    renderShortcuts();

    press('s');
    expect(goToTool).toHaveBeenCalledWith('clone-stamp');

    storeState.toolName = 'brush';
    goToTool.mockClear();
    renderShortcuts();

    press('s', { shiftKey: true });
    expect(goToTool).toHaveBeenCalledWith('clone-stamp');
  });

  it('keeps the Sponge selected on a bare O, because it is in the group', () => {
    // The bare-key arm of `selectTonalTool` keeps the current tool when it is already in the
    // group and otherwise falls to the group's anchor. The Sponge is in the group now, so it
    // is the third member that a bare O can stay on rather than only ever be cycled away from.
    storeState.toolName = 'sponge';
    renderShortcuts();

    press('o');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('sponge');
  });

  it.each([['clone-stamp', 'S']] as const)('selects %s with a bare %s and with Shift+%s', (toolName, key) => {
    // The single-tool tiles get one plain registration each and no `shift: true` twin.
    // `matchesShortcut` only compares a modifier the registration actually declares
    // (`src/hooks/useKeyboardEvents.tsx:70`), so these keys are unshifted-only by DEFAULT
    // rather than by an explicit `shift: false` — a shifted press falls through to the same
    // registration and selects the tool once, which is the whole reason a twin would be
    // redundant rather than load-bearing here. `i` was one of the three until the Ruler joined
    // the tile and gave the key something to cycle; its own cases are below.
    storeState.toolName = 'text';
    renderShortcuts();

    press(key);
    press(key, { shiftKey: true });

    expect(goToTool.mock.calls).toEqual([[toolName], [toolName]]);
  });

  it.each([
    ['eraser', 'magic-eraser'],
    ['magic-eraser', 'eraser'],
  ])('cycles Shift+E from %s to %s', (from, to) => {
    // The eraser group is two members (eraser, magic-eraser). The bare E selects eraser;
    // Shift+E cycles to magic-eraser and wraps back.
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('e', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it.each([['eraser'], ['magic-eraser']])('keeps %s on a bare E', (tool) => {
    // The bare-key arm of `goToTool('eraser')` keeps the current tool when it is already in the
    // group and otherwise falls to the group's anchor (eraser).
    storeState.toolName = tool as ToolName;
    renderShortcuts();

    press('e');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(tool);
  });

  it.each([
    ['eyedropper', 'color-sampler'],
    ['color-sampler', 'ruler'],
    ['ruler', 'eyedropper'],
  ] as const)('cycles Shift+I from %s to %s', (from, to) => {
    // Adobe's `I` family: "Eyedropper, Color Sampler, Ruler, Note, and Count Tool I". The app has
    // three of the five, and the cycle covers exactly those three — a name the app cannot select
    // would make Shift+I land on the inert tool area. Three rows rather than a hand-written wrap,
    // because a three-member cycle has two in-group edges and one wrap and all three are the
    // property; a two-row table could not tell a correct wrap from an off-by-one.
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('i', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it('cycles Shift+I from another tool past the tile anchor to the member after it', () => {
    // From outside the group the cycle enters AT the anchor and then advances one step, so it lands
    // on the SECOND member rather than on the first. That is the existing mechanism's behaviour and
    // this title now says it, because the old title claimed the anchor while asserting the member
    // after it — which is only visible once a group has a third entry.
    storeState.toolName = 'text';
    renderShortcuts();

    press('i', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('color-sampler');
  });

  it('keeps the current member of the I tile on a bare I', () => {
    storeState.toolName = 'ruler';
    renderShortcuts();

    press('i');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('ruler');
  });

  it('falls back to the rectangular selection for a bare M from another tool', () => {
    storeState.toolName = 'text';
    renderShortcuts();

    press('m');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('rectangular-selection');
  });

  it.each([
    ['pen', 'freeform-pen'],
    ['freeform-pen', 'curvature-pen'],
    ['curvature-pen', 'pen'],
  ])('cycles Shift+P from %s to %s', (from, to) => {
    storeState.toolName = from as ToolName;
    renderShortcuts();

    press('p', { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(to);
  });

  it('keeps the current pen group member for a bare P', () => {
    storeState.toolName = 'curvature-pen';
    renderShortcuts();

    press('p');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('curvature-pen');
  });

  it('selects the text tool with a bare T and the magic wand with a bare W', () => {
    renderShortcuts();

    press('t');
    press('w');

    expect(goToTool.mock.calls).toEqual([['text'], ['magic-wand']]);
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    'opens Free Transform with the platform modifier and T',
    (modifier) => {
      renderShortcuts();

      expect(press('t', modifier)).toBe(true);

      expect(goToTool).toHaveBeenCalledExactlyOnceWith('transform');
    }
  );

  it.each([
    { metaKey: true, shiftKey: true },
    { ctrlKey: true, shiftKey: true },
    { metaKey: true, altKey: true },
    { ctrlKey: true, altKey: true },
  ])('does not consume modified transform chords', (modifiers) => {
    renderShortcuts();

    expect(press('t', modifiers)).toBe(false);

    expect(goToTool).not.toHaveBeenCalled();
  });

  it('enters the shape tool with a bare U from another tool', () => {
    storeState.toolName = 'brush';
    renderShortcuts();

    press('u');

    expect(patchToolArgs).toHaveBeenCalledExactlyOnceWith('shape', { figure: 'rectangle' });
    expect(goToTool).toHaveBeenCalledExactlyOnceWith('shape');
  });

  it('advances the figure with Shift+U without disturbing the other groups', () => {
    storeState.toolName = 'shape';
    toolState.toolArgs = { toolName: 'shape', figure: 'rectangle' } as ToolArgs;
    renderShortcuts();

    press('u', { shiftKey: true });

    expect(patchToolArgs).toHaveBeenCalledExactlyOnceWith('shape', { figure: 'oval' });
    expect(goToTool).toHaveBeenCalledExactlyOnceWith('shape');
  });
});

describe('AppKeyboardShortcuts group fallbacks', () => {
  // `b` and `m` are absent from the table because two dedicated tests above already pin their
  // anchors from the same non-member (`text`); every OTHER group is table-driven here, so a
  // new flyout tile has to add its row rather than go untested.
  it.each([
    ['l', 'freehand-lasso'],
    ['p', 'pen'],
    ['w', 'magic-wand'],
    ['g', 'paint-bucket'],
    ['o', 'dodge'],
  ] as const)('falls back to the group anchor %s -> %s for a bare key from a non-member tool', (key, anchor) => {
    storeState.toolName = 'text';
    renderShortcuts();

    press(key);

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(anchor);
  });

  it.each([
    ['w', 'quick-selection'],
    ['g', 'gradient'],
    ['o', 'burn'],
  ] as const)('keeps the current %s group member for a bare key', (key, member) => {
    // The second half of the group contract, and the one that caught the old map: a bare key
    // from a MEMBER keeps the member, so a key whose group gained a tool (`W` with the quick
    // selection, `G` with the gradient, `O` with the burn) has to keep the second member too.
    storeState.toolName = member as ToolName;
    renderShortcuts();

    press(key);

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(member);
  });

  it('keeps the current marquee member for a bare M', () => {
    // The elliptical marquee is the marquee group's second member. The magic wand used to sit
    // here and no longer does, which is what this row now has to name.
    storeState.toolName = 'elliptical-selection';
    renderShortcuts();

    press('m');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('elliptical-selection');
  });

  it('falls back to the group anchor for a bare M from the magic wand, which left the marquee group', () => {
    // The inverse of the row above: the wand is not a marquee member any more, so a bare `M`
    // from it lands on the marquee anchor rather than preserving the wand. This is the
    // assertion the previous map got exactly backwards — it asserted the wand was kept.
    storeState.toolName = 'magic-wand';
    renderShortcuts();

    press('m');

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('rectangular-selection');
  });

  it.each([
    ['b', 'pencil'],
    ['m', 'elliptical-selection'],
    ['p', 'freeform-pen'],
    ['l', 'polygonal-lasso'],
    ['w', 'quick-selection'],
    ['g', 'gradient'],
    ['o', 'burn'],
  ] as const)('starts the Shift+%s cycle at the group anchor and advances once', (key, expected) => {
    // `cycleToolGroup` starts at index 0 for a non-member and then advances one step, so the
    // result is the group's SECOND member rather than its anchor. The anchor itself is pinned
    // by the bare-key table above, which is what makes these two together a description of a
    // cycle rather than two unrelated expectations.
    storeState.toolName = 'text';
    renderShortcuts();

    press(key, { shiftKey: true });

    expect(goToTool).toHaveBeenCalledExactlyOnceWith(expected);
  });
});

describe('AppKeyboardShortcuts colour swatch keys', () => {
  it.each([
    ['x', 'SWAP_COLORS'],
    ['d', 'RESET_COLORS'],
    // Caps Lock reports the capital without `shiftKey`, and it is still the bare key.
    ['X', 'SWAP_COLORS'],
    ['D', 'RESET_COLORS'],
  ] as const)('%s dispatches %s and nothing else', (key, type) => {
    renderShortcuts();

    press(key);

    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type });
    expect(goToTool).not.toHaveBeenCalled();
    expect(patchToolArgs).not.toHaveBeenCalled();
  });

  it.each([
    ['x', { metaKey: true }],
    ['x', { ctrlKey: true }],
    ['x', { shiftKey: true }],
    ['x', { altKey: true }],
    ['d', { metaKey: true }],
    ['d', { ctrlKey: true }],
    ['d', { shiftKey: true }],
    ['d', { altKey: true }],
  ] as const)('%s with %o leaves the colours alone', (key, init) => {
    renderShortcuts();

    press(key, init);

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps Shift+Alt+D on the Sponge's Desaturate instead of resetting the colours", () => {
    storeState.toolName = 'sponge';
    toolState.toolArgs = { toolName: 'sponge' } as ToolArgs;
    renderShortcuts();

    press('d', { shiftKey: true, altKey: true });

    expect(patchToolArgs).toHaveBeenCalledExactlyOnceWith('sponge', { mode: 'desaturate' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('is inert with no document open', () => {
    storeState.hasImage = false;
    renderShortcuts();

    press('x');
    press('d');

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('types into a focused text field rather than swapping or resetting', () => {
    renderShortcuts();
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);

    try {
      press('x', {}, input);
      press('d', {}, input);
    } finally {
      input.remove();
    }

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('types into a contenteditable, which is how the Type tool draft is edited', () => {
    renderShortcuts();
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    document.body.appendChild(editor);

    try {
      press('x', {}, editor);
      press('d', {}, editor);
    } finally {
      editor.remove();
    }

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('swaps once per press, not once per auto-repeat', () => {
    renderShortcuts();

    press('x');
    press('x', { repeat: true });
    press('x', { repeat: true });

    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: 'SWAP_COLORS' });
  });

  it('refuses both keys while a document gesture is open', () => {
    renderShortcuts();
    claimDocumentGesture('brush-stroke', 1);

    try {
      press('x');
      press('d');
    } finally {
      releaseDocumentGesture('brush-stroke', 1);
    }

    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('AppKeyboardShortcuts failure isolation', () => {
  it('surfaces a throwing tool selection to the window error handler instead of swallowing it', () => {
    const seen: string[] = [];
    const onError = (event: ErrorEvent) => {
      seen.push(event.message);
      event.preventDefault();
    };
    window.addEventListener('error', onError);
    try {
      storeState.toolName = 'text';
      goToTool.mockImplementationOnce(() => {
        throw new Error('goToTool failed');
      });
      renderShortcuts();

      press('t');
    } finally {
      window.removeEventListener('error', onError);
    }

    expect(seen).toEqual(['goToTool failed']);
  });

  it('keeps serving shortcuts after a handler threw', () => {
    // The throw escapes the document listener as an uncaught exception, so it
    // must be absorbed here; otherwise vitest reports an unhandled error.
    const onError = (event: ErrorEvent) => event.preventDefault();
    window.addEventListener('error', onError);
    try {
      goToTool.mockImplementationOnce(() => {
        throw new Error('goToTool failed');
      });
      renderShortcuts();

      press('t');
      goToTool.mockClear();
      press('w');
    } finally {
      window.removeEventListener('error', onError);
    }

    expect(goToTool).toHaveBeenCalledExactlyOnceWith('magic-wand');
  });

  it('unregisters every shortcut on unmount', () => {
    const { unmount } = renderShortcuts();
    unmount();

    press('t');
    press('z', { metaKey: true });

    expect(goToTool).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
  });
});

describe('AppKeyboardShortcuts View navigation', () => {
  it.each([
    ['macOS', { metaKey: true }],
    ['Windows and Linux', { ctrlKey: true }],
  ])('Ctrl+0 / Cmd+0 triggers Fit on Screen on %s', (_platform, modifiers) => {
    storeState.viewState = {
      panX: 100,
      panY: 50,
      zoom: 2,
      fitScaleCompensation: 1,
      rotation: 0,
      fitToScreen: false,
      scrubbyZoomEnabled: false,
      showPixelGrid: false,
    };
    renderShortcuts();

    expect(press('0', modifiers)).toBe(true);
    expect(storeState.setViewState).toHaveBeenCalledWith({
      panX: 0,
      panY: 0,
      zoom: 1,
      fitScaleCompensation: 1,
      rotation: 0,
      fitToScreen: true,
      scrubbyZoomEnabled: false,
      showPixelGrid: false,
    });
  });

  it.each([
    ['macOS', { metaKey: true }],
    ['Windows and Linux', { ctrlKey: true }],
  ])('Ctrl+1 / Cmd+1 triggers 100% magnification on %s', (_platform, modifiers) => {
    renderShortcuts();

    expect(press('1', modifiers)).toBe(true);
    expect(storeState.setViewState).toHaveBeenCalledWith({
      panX: 0,
      panY: 0,
      zoom: 1,
      fitScaleCompensation: 1,
      rotation: 0,
      minimumZoomOverride: undefined,
    });
  });

  it.each([
    ['macOS', { metaKey: true }],
    ['Windows and Linux', { ctrlKey: true }],
  ])('Ctrl++ / Cmd++ triggers Zoom In on %s', (_platform, modifiers) => {
    storeState.viewState = { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0, fitToScreen: false };
    renderShortcuts();

    expect(press('+', modifiers)).toBe(true);
    expect(storeState.setViewState).toHaveBeenCalledWith({ zoom: 1.25 });
  });

  it.each([
    ['macOS', { metaKey: true }],
    ['Windows and Linux', { ctrlKey: true }],
  ])('Ctrl+= / Cmd+= triggers Zoom In on %s', (_platform, modifiers) => {
    storeState.viewState = { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0, fitToScreen: false };
    renderShortcuts();

    expect(press('=', modifiers)).toBe(true);
    expect(storeState.setViewState).toHaveBeenCalledWith({ zoom: 1.25 });
  });

  it.each([
    ['macOS', { metaKey: true }],
    ['Windows and Linux', { ctrlKey: true }],
  ])('Ctrl+- / Cmd+- triggers Zoom Out on %s', (_platform, modifiers) => {
    storeState.viewState = { panX: 0, panY: 0, zoom: 2, fitScaleCompensation: 1, rotation: 0, fitToScreen: false };
    renderShortcuts();

    expect(press('-', modifiers)).toBe(true);
    expect(storeState.setViewState).toHaveBeenCalledWith({ zoom: 1.6 });
  });

  it.each([
    ['macOS', { metaKey: true }],
    ['Windows and Linux', { ctrlKey: true }],
  ])('Ctrl+_ / Cmd+_ triggers Zoom Out on %s', (_platform, modifiers) => {
    storeState.viewState = { panX: 0, panY: 0, zoom: 2, fitScaleCompensation: 1, rotation: 0, fitToScreen: false };
    renderShortcuts();

    expect(press('_', modifiers)).toBe(true);
    expect(storeState.setViewState).toHaveBeenCalledWith({ zoom: 1.6 });
  });

  it('ignores View shortcuts when an input field is focused', () => {
    renderShortcuts();
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    press('0', { ctrlKey: true }, input);
    press('1', { ctrlKey: true }, input);
    press('+', { ctrlKey: true }, input);
    press('-', { ctrlKey: true }, input);

    expect(storeState.setViewState).not.toHaveBeenCalled();

    input.remove();
  });

  it('does nothing at all while no image is loaded', () => {
    storeState.hasImage = false;
    renderShortcuts();

    press('0', { ctrlKey: true });
    press('1', { ctrlKey: true });
    press('+', { ctrlKey: true });
    press('-', { ctrlKey: true });

    expect(storeState.setViewState).not.toHaveBeenCalled();
  });

  it('Zoom In and Zoom Out are relative to current magnification', () => {
    storeState.viewState = { panX: 0, panY: 0, zoom: 2, fitScaleCompensation: 1, rotation: 0, fitToScreen: false };
    const { rerender } = render(
      <KeyboardEventsProvider>
        <AppKeyboardShortcuts />
      </KeyboardEventsProvider>
    );

    press('+', { ctrlKey: true });
    expect(storeState.setViewState).toHaveBeenLastCalledWith({ zoom: 2.5 });

    // StoreContext rerenders after setViewState. Reflect that state transition in the mock
    // before the next key event so the second shortcut reads the same 2.5x view as production.
    storeState.viewState = { ...storeState.viewState, zoom: 2.5 };
    rerender(
      <KeyboardEventsProvider>
        <AppKeyboardShortcuts />
      </KeyboardEventsProvider>
    );
    storeState.setViewState.mockClear();

    press('-', { ctrlKey: true });
    expect(storeState.setViewState).toHaveBeenLastCalledWith({ zoom: 2 });
  });
});
