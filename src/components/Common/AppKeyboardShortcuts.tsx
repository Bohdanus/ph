import { useCallback } from 'react';
import { isToolVisible } from '../../tools/tool-visibility.ts';
import { flushSync } from 'react-dom';
import { useHistory } from '../../contexts/useHistory.ts';
import { useApp } from '../../hooks/useApp.ts';
import { useKeyDownShortcut } from '../../hooks/useKeyboardEvents.tsx';
import { useMoveSelectionNudge } from '../../hooks/useMoveSelectionGesture.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useSelectionClipboard } from '../../contexts/useSelectionClipboard.ts';
import { useFile } from '../../contexts/useFile.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { BRUSH_SIZE_DEFAULT, BRUSH_SIZE_MAX, BRUSH_SIZE_MIN } from '../../util/brush-engine.ts';
import type { TonalRange } from '../../tools/dodgeBurn.ts';
import type { SpongeMode } from '../../tools/sponge.ts';
import type { FigureType } from '../../tools/shape.ts';
import type { ToolName, ToolPatch } from '../../contexts/tool-types.ts';
import {
  absoluteViewZoom,
  DEFAULT_VIEW_STATE,
  relativeViewZoomForMagnification,
  resetViewTransformPreservingPreferences,
} from '../../contexts/view-state.ts';
import { useDevicePixelRatio } from '../../hooks/useDevicePixelRatio.ts';
import { useWorkspaceFitScale } from '../../hooks/useWorkspaceFitScale.ts';
import { usePanelLayout } from '../../contexts/PanelLayout.tsx';

/**
 * Flyout groups, each cycled by Shift+<key>, exactly as `toolbar-mapping.ts` groups the
 * flyout tiles. The arrays are the mapping's groups, not a guess: a shortcut that
 * disagrees with the map disagrees with the flyout the user just clicked.
 *
 * `brushGroup` is the Brush flyout — brush, pencil and color replacement. Eraser has its own
 * Photoshop `E` group, so `Shift+B` must not cross into it and `Shift+E` cycles its Magic Eraser.
 */
const brushGroup = ['brush', 'pencil', 'color-replacement'] as const satisfies readonly ToolName[];
const eraserGroup = ['eraser', 'magic-eraser'] as const satisfies readonly ToolName[];
const lassoGroup = [
  'freehand-lasso',
  'polygonal-lasso',
  'feather-magnetic-lasso',
] as const satisfies readonly ToolName[];
/**
 * `M`: the marquee tile — all four of Adobe's marquee tools, NOT the wand, which moved to `W`.
 *
 * The order is the flyout order from `toolbar-mapping.ts`, and it is what `Shift+M` walks.
 * Adobe publishes "Switch between marquee tools — SHIFT+M"
 * (`helpx.adobe.com/photoshop/web/get-set-up/preferences-and-settings/keyboard-shortcuts.html`)
 * without enumerating which tools the cycle covers, and its default-shortcut table names
 * only the Rectangular and Elliptical Marquees against `M`. Two third-party sources
 * disagree on whether the 1-pixel pair is inside the cycle at all
 * (`guides.wmlcloud.com`, reproducing Adobe's own CS5 "Basic Selection Tools", says they were
 * never assigned `M`; `flylib.com`'s Real World Adobe Photoshop CS2 says the cycle covers
 * four). This app follows the group: the cycle is the marquee tile, and a tool the rail
 * shows behind the same key that a user has just pressed is a tool they will expect the key
 * to reach. Recorded as unresolved in `selection.notes.md`.
 */
const marqueeGroup = [
  'rectangular-selection',
  'elliptical-selection',
  'single-row-marquee',
  'single-column-marquee',
] as const satisfies readonly ToolName[];
/** `W`: the object-selection tile — the wand and the quick selection, which now share it. */
const objectSelectionGroup = ['magic-wand', 'quick-selection'] as const satisfies readonly ToolName[];
/** `G`: paint bucket and gradient, one tile, one fill gesture between a click and a drag. */
const fillGroup = ['paint-bucket', 'gradient'] as const satisfies readonly ToolName[];
/** `O`: the whole toning flyout — the Dodge, the Burn and the Sponge, in Adobe's order. */
const tonalGroup = ['dodge', 'burn', 'sponge'] as const satisfies readonly ToolName[];
const penGroup = ['pen', 'freeform-pen', 'curvature-pen'] as const satisfies readonly ToolName[];
const viewGroup = ['hand', 'rotate-view'] as const satisfies readonly ToolName[];
/**
 * `I`: the measurement-and-sampling tile.
 *
 * Adobe cycles the family with `Shift+I` and names five members — "Eyedropper, Color Sampler,
 * Ruler, Note, and Count Tool I" (`src/tools/descriptions/eyedropper-draw.notes.md`) — of which this
 * app has three. The two it does not have are absent from the group rather than listed as members it
 * cannot select, because `cycleToolGroup` advances through whatever the array holds: a name that is
 * not a working tool would make `Shift+I` land on `DummyToolArea`.
 *
 * The cycle ORDER is not Adobe's, because Adobe publishes no order for it: the Eyedropper leads
 * because it is the tile's first entry, and a tile's name is its first entry, so leading with
 * anything else would rename the tile and move every `tool-button-eyedropper` selector with it. The
 * Color Sampler sits second because it is the other member that reads a pixel.
 */
const measurementGroup = ['eyedropper', 'color-sampler', 'ruler'] as const satisfies readonly ToolName[];

/**
 * The tools whose options bar carries a tip, and the field each one spells it with.
 *
 * Photoshop's `[` and `]` change the tip of whatever tool is up, so the binding is per TOOL and
 * not per field: a partial `Record` is what makes "no tip" expressible, and an entry may only name
 * a field that tool actually has. The stamping family and the pen-backed paint family disagree on
 * the name — `lineWidth` is the legacy pen's stroke width and is carried as the tip size so the
 * existing Size sliders keep writing one field, while the tools that stamp a tip call theirs `size`.
 */
const tipSizeField = {
  brush: 'lineWidth',
  pencil: 'lineWidth',
  eraser: 'lineWidth',
  'color-replacement': 'lineWidth',
  smudge: 'size',
  dodge: 'size',
  burn: 'size',
  sponge: 'size',
  'clone-stamp': 'size',
} as const satisfies Partial<Record<ToolName, 'lineWidth' | 'size'>>;

/** The same, for the bar control Photoshop labels `Opacity`, which is 0-1 in every args type here. */
const opacityField = {
  brush: 'alpha',
  pencil: 'alpha',
  eraser: 'alpha',
  'color-replacement': 'alpha',
  'clone-stamp': 'alpha',
} as const satisfies Partial<Record<ToolName, 'alpha'>>;

type TipSizeTool = keyof typeof tipSizeField;
type OpacityTool = keyof typeof opacityField;

/** One pixel per press, and `repeat: true` is what turns that into a scrub while the key is held. */
const TIP_SIZE_STEP = 1;
const MOVE_NUDGE_STEP = 1;
const MOVE_NUDGE_SHIFT_STEP = 10;

/** Photoshop's `0` and `1`, in the 0-1 the sliders and every args type already use. */
const OPACITY_FULL = 1;
const OPACITY_TEN_PERCENT = 0.1;

function cycleToolGroup(currentTool: ToolName, group: readonly ToolName[]) {
  const currentIndex = group.indexOf(currentTool as (typeof group)[number]);
  const startIndex = currentIndex === -1 ? 0 : currentIndex;
  return group[(startIndex + 1) % group.length];
}

export const AppKeyboardShortcuts = () => {
  const [
    {
      fileName,
      documentId,
      documentRevision,
      totalSize,
      documentFrame,
      getCurrentState,
      hasImage,
      toolName,
      viewState,
      setViewState,
      activeLayerId,
      layers,
    },
    dispatch,
  ] = useStore();
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const { canUndo, undo, canRedo, redo } = useHistory();
  const { goToTool, handleImageSave } = useApp();
  const { toolArgs, patchToolArgs } = useCurrentTool();
  const {
    activeSelection,
    copyActiveSelection,
    hasActiveSelection,
    pasteSelectionClipboard,
    pasteSystemClipboardImage,
    layerViaCopy,
  } = useSelectionClipboard();
  const { openSaveImageDialog } = useFile();
  const { arrangeLayer, commitDirtyTool, nudgeLayerByKeyboard } = useLayers();
  const { layersVisible, toggleLayersVisibility } = usePanelLayout();
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const nudgeSelection = useMoveSelectionNudge();
  // The replacement revision distinguishes reopened documents with reused IDs.
  // Position and history change on each accepted nudge and must not end the press.
  const nudgeTarget = JSON.stringify([documentId, documentRevision, activeLayerId, activeSelection?.id ?? null]);
  // Enabled whatever the layer is, because a refused selection move says why.
  const canNudgeSelection = hasImage && toolName === 'reposition' && hasActiveSelection;
  const canNudgeActiveLayer =
    hasImage &&
    toolName === 'reposition' &&
    !hasActiveSelection &&
    !!activeLayer &&
    !activeLayer.isBedrock &&
    !activeLayer.locked;

  const toggleLayersPanel = useCallback(() => {
    if (layersVisible && typeof document !== 'undefined') {
      const activeElement = document.activeElement;
      const layersPanel = document.getElementById('panel-group-layers');
      if (activeElement instanceof Element && layersPanel?.contains(activeElement)) {
        document.getElementById('panel-header-history')?.focus();
      }
    }
    toggleLayersVisibility();
  }, [layersVisible, toggleLayersVisibility]);

  useKeyDownShortcut({
    scope: 'editor',
    key: 'F7',
    ctrl: false,
    shift: false,
    alt: false,
    meta: false,
    preventDefault: true,
    mutatesDocument: false,
    onKeyDown: toggleLayersPanel,
  });
  const selectBrushTool = (shiftKey = false) => {
    if (shiftKey) {
      const current = brushGroup.includes(toolName as (typeof brushGroup)[number]) ? toolName : 'brush';
      const nextTool = cycleToolGroup(current as ToolName, brushGroup as readonly ToolName[]);
      goToTool(nextTool);
      return;
    }

    goToTool(brushGroup.includes(toolName as (typeof brushGroup)[number]) ? toolName : 'brush');
  };

  const selectEraserTool = (shiftKey = false) => {
    if (shiftKey) {
      const current = eraserGroup.includes(toolName as (typeof eraserGroup)[number]) ? toolName : 'eraser';
      goToTool(cycleToolGroup(current as ToolName, eraserGroup as readonly ToolName[]));
      return;
    }

    goToTool(eraserGroup.includes(toolName as (typeof eraserGroup)[number]) ? toolName : 'eraser');
  };

  const selectMeasurementTool = (shiftKey = false) => {
    const inGroup = measurementGroup.includes(toolName as (typeof measurementGroup)[number]);

    if (shiftKey) {
      const current = inGroup ? toolName : 'eyedropper';
      goToTool(cycleToolGroup(current as ToolName, measurementGroup as readonly ToolName[]));
      return;
    }

    // The unshifted key keeps a tool that is already in the group, which is what every other group
    // selector in this file does: pressing `I` while the Ruler is selected stays on the Ruler.
    goToTool(inGroup ? toolName : 'eyedropper');
  };

  const selectLassoTool = (shiftKey = false) => {
    if (shiftKey) {
      const current = lassoGroup.includes(toolName as (typeof lassoGroup)[number]) ? toolName : 'freehand-lasso';
      const nextTool = cycleToolGroup(current as ToolName, lassoGroup as readonly ToolName[]);
      goToTool(nextTool);
      return;
    }

    goToTool(lassoGroup.includes(toolName as (typeof lassoGroup)[number]) ? toolName : 'freehand-lasso');
  };

  const selectShapeTool = (shiftKey = false) => {
    if (shiftKey) {
      // The cycle IS the flyout, in the rail's own order: `toolbar-mapping.ts` —
      // `toolbarMap`'s six `shape`-named entries. The Custom Shape tool is the seventh entry of
      // that same group rather than a figure, because it carries its own `toolName`, so it gets
      // the one index past the last figure and the modulus spans all seven entries.
      //
      // The group CLOSES, which is what Adobe's "cycle through tools with the same shortcut
      // key" does: the press after the last entry advances to the first, so the press after
      // Custom Shape selects the Rectangle. That is why the active tool's position is derived
      // explicitly rather than left to `indexOf`. Letting the Custom Shape tool fall into the
      // `-1` branch gave it the Rectangle's index, and the cycle then closed over five entries
      // with the Rectangle permanently unreachable by Shift+U alone.
      //
      // The fallback is still `-1 + 1 === 0`, so a genuinely unlisted figure and a non-shape
      // tool both start the group at the Rectangle. The list holds real `FigureType` values for
      // the same reason: matching the display name 'ellipse' against the stored figure 'oval'
      // made indexOf() return -1, so Shift+U from Ellipse wrapped back to Rectangle instead of
      // advancing to Line.
      const orderedFigures = [
        'rectangle',
        'oval',
        'line',
        'triangle',
        'polygon',
        'star',
      ] as const satisfies readonly FigureType[];
      const customShapeIndex = orderedFigures.length;
      const currentFigure = toolArgs.toolName === 'shape' ? toolArgs.figure : 'rectangle';
      const figureIndex = orderedFigures.indexOf(currentFigure);
      // The Custom Shape tool is the group's LAST entry, not a figure, so its index comes from
      // what it is rather than from the -1 the figure lookup gives it.
      const currentIndex = toolArgs.toolName === 'custom-shape' ? customShapeIndex : figureIndex;
      const nextIndex = (currentIndex + 1) % (orderedFigures.length + (isToolVisible('custom-shape') ? 1 : 0));

      if (nextIndex === customShapeIndex) {
        goToTool('custom-shape');
        return;
      }

      if (goToTool('shape') === false) return;
      patchToolArgs('shape', { figure: orderedFigures[nextIndex] });
      return;
    }

    if (toolName === 'shape') {
      goToTool('shape');
      return;
    }

    if (goToTool('shape') === false) return;
    patchToolArgs('shape', { figure: 'rectangle' });
  };

  const selectMarqueeTool = (shiftKey = false) => {
    if (shiftKey) {
      const current = marqueeGroup.includes(toolName as (typeof marqueeGroup)[number])
        ? toolName
        : 'rectangular-selection';
      const nextTool = cycleToolGroup(current as ToolName, marqueeGroup as readonly ToolName[]);
      goToTool(nextTool);
      return;
    }

    goToTool(marqueeGroup.includes(toolName as (typeof marqueeGroup)[number]) ? toolName : 'rectangular-selection');
  };

  const selectObjectSelectionTool = (shiftKey = false) => {
    if (shiftKey) {
      const current = objectSelectionGroup.includes(toolName as (typeof objectSelectionGroup)[number])
        ? toolName
        : 'magic-wand';
      const nextTool = cycleToolGroup(current as ToolName, objectSelectionGroup as readonly ToolName[]);
      goToTool(nextTool);
      return;
    }

    goToTool(
      objectSelectionGroup.includes(toolName as (typeof objectSelectionGroup)[number]) ? toolName : 'magic-wand'
    );
  };

  const selectFillTool = (shiftKey = false) => {
    if (shiftKey) {
      const current = fillGroup.includes(toolName as (typeof fillGroup)[number]) ? toolName : 'paint-bucket';
      const nextTool = cycleToolGroup(current as ToolName, fillGroup as readonly ToolName[]);
      goToTool(nextTool);
      return;
    }

    goToTool(fillGroup.includes(toolName as (typeof fillGroup)[number]) ? toolName : 'paint-bucket');
  };

  const selectTonalTool = (shiftKey = false) => {
    if (shiftKey) {
      const current = tonalGroup.includes(toolName as (typeof tonalGroup)[number]) ? toolName : 'dodge';
      const nextTool = cycleToolGroup(current as ToolName, tonalGroup as readonly ToolName[]);
      goToTool(nextTool);
      return;
    }

    goToTool(tonalGroup.includes(toolName as (typeof tonalGroup)[number]) ? toolName : 'dodge');
  };

  const selectPenTool = (shiftKey = false) => {
    if (!isToolVisible('pen')) return;
    if (shiftKey) {
      const current = penGroup.includes(toolName as (typeof penGroup)[number]) ? toolName : 'pen';
      const nextTool = cycleToolGroup(current as ToolName, penGroup as readonly ToolName[]);
      goToTool(nextTool);
      return;
    }

    goToTool(penGroup.includes(toolName as (typeof penGroup)[number]) ? toolName : 'pen');
  };

  const tipSizeTool = (name: ToolName): TipSizeTool | null => (name in tipSizeField ? (name as TipSizeTool) : null);
  const opacityTool = (name: ToolName): OpacityTool | null => (name in opacityField ? (name as OpacityTool) : null);

  /**
   * `[` and `]`, one pixel per press.
   *
   * The write is a PATCH, not a `setToolArgs` of a rebuilt object, so it cannot drop a sibling
   * control's value the way a whole-object write would — the same reason the options bar patches.
   * The clamp is the tip engine's own range (`BRUSH_SIZE_MIN`/`BRUSH_SIZE_MAX`) because every
   * entry in the table is stamped by it, and it is the range `ERASER_SIZE_MAX` already mirrors.
   *
   * A non-finite current size falls back to `BRUSH_SIZE_DEFAULT` rather than to the floor:
   * `NaN + 1` is `NaN`, and a `NaN` bound on a range input renders as an empty slider with no
   * value to recover from.
   */
  const nudgeTipSize = (direction: -1 | 1) => {
    const tool = tipSizeTool(toolName);
    if (!tool) return;

    const field = tipSizeField[tool];
    const current = (toolArgs as Record<string, unknown>)[field];
    const from = Number.isFinite(current) ? (current as number) : BRUSH_SIZE_DEFAULT;
    const next = Math.min(BRUSH_SIZE_MAX, Math.max(BRUSH_SIZE_MIN, from + direction * TIP_SIZE_STEP));

    // The field NAME is data, so the patch has a computed key that the per-tool `ToolPatch`
    // union cannot check. `tipSizeField` is what narrows it: an entry may only name a field that
    // tool actually carries, and `Partial` is what makes "this tool has no tip" expressible.
    patchToolArgs(tool, { [field]: next } as unknown as ToolPatch<typeof tool>);
  };

  const handleLayerNudge = (deltaX: number, deltaY: number) => (event: KeyboardEvent) => {
    const distance = event.shiftKey ? MOVE_NUDGE_SHIFT_STEP : MOVE_NUDGE_STEP;
    if (canNudgeSelection) {
      event.preventDefault();
      nudgeSelection({ x: deltaX * distance, y: deltaY * distance });
      return;
    }
    if (!activeLayer || !canNudgeActiveLayer) return;

    if (nudgeLayerByKeyboard({ id: activeLayer.id, deltaX, deltaY, distance })) event.preventDefault();
  };

  /** `0` is Opacity 100% and `1` is Opacity 10%, exactly as Adobe documents them. */
  const setOpacity = (value: number) => {
    const tool = opacityTool(toolName);
    if (!tool) return;

    patchToolArgs(tool, { alpha: value } as ToolPatch<typeof tool>);
  };

  /**
   * The save the `mod+S` chord runs. It is the header's save, restated rather than shared: the same
   * four steps `DesktopHeader`, `MobileHeader` and `MobileMenuDrawer` each write out, with the same
   * `flushSync`, the same staged `ImageSaveInput` and the same `if (data)` guard. **No shared hook
   * was extracted and none is implied.** Four call sites now spell the sequence rather than three,
   * and that duplication is the deliberate price of a change that adds a keyboard binding without
   * re-architecting the save path — extracting a `useSaveDocument` is a separate decision with its
   * own blast radius (it would have to carry `useStore`, `useLayers`, `useApp` and `useFile` into
   * one hook and rewrite three components that are each independently tested). Recorded here so the
   * next reader counts copies deliberately instead of assuming one is hiding.
   *
   * Restating rather than forking is what keeps a keyboard save and a `File > Save` click identical:
   * the steps are the same three calls in the same order, and the `flushSync` around
   * `commitDirtyTool` is load-bearing rather than decorative. `commitDirtyTool` bakes a live preview
   * into a real layer and dispatches, and `exportLayers` has to hold THAT result before
   * `openSaveImageDialog` is called; without the wrapper the batch runs after the call and the
   * dialog is handed the un-committed record.
   *
   * `if (data) handleImageSave(data)` is the in-band refusal every other caller of this flow
   * already guards: a cancelled dialog resolves `null` and is not a save, so there is nothing to
   * record and nothing to report. The `try` matches them too — a throwing `commitDirtyTool` is
   * reported rather than escaping a document-level `keydown` listener as an uncaught exception.
   */
  const saveDocument = async () => {
    try {
      if (!hasImage) return;

      let exportLayers!: ReturnType<typeof commitDirtyTool>;
      flushSync(() => {
        exportLayers = commitDirtyTool();
      });
      if (exportLayers === null) return;
      const data = await openSaveImageDialog({
        fileName,
        layers: exportLayers,
        size: totalSize,
        documentFrame,
      });
      if (data) handleImageSave(data);
    } catch (error) {
      console.error('Unable to prepare document export', error);
    }
  };

  useKeyDownShortcut({
    key: 'z',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => {
      if (canUndo()) {
        undo();
      }
    },
  });

  useKeyDownShortcut({
    key: 'z',
    scope: 'editor',
    mod: true,
    shift: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => {
      if (canRedo()) {
        redo();
      }
    },
  });

  useKeyDownShortcut({
    key: 'y',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => {
      if (canRedo()) {
        redo();
      }
    },
  });

  useKeyDownShortcut({
    key: ']',
    scope: 'editor',
    mod: true,
    shift: false,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => arrangeLayer('bring-forward'),
  });

  useKeyDownShortcut({
    key: '}',
    scope: 'editor',
    mod: true,
    shift: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => arrangeLayer('bring-to-front'),
  });

  useKeyDownShortcut({
    key: '[',
    scope: 'editor',
    mod: true,
    shift: false,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => arrangeLayer('send-backward'),
  });

  useKeyDownShortcut({
    key: '{',
    scope: 'editor',
    mod: true,
    shift: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => arrangeLayer('send-to-back'),
  });

  useKeyDownShortcut({
    key: 'ArrowLeft',
    ctrl: false,
    meta: false,
    alt: false,
    repeat: true,
    repeatTarget: nudgeTarget,
    enabled: canNudgeActiveLayer || canNudgeSelection,
    onKeyDown: handleLayerNudge(-1, 0),
  });

  useKeyDownShortcut({
    key: 'ArrowRight',
    ctrl: false,
    meta: false,
    alt: false,
    repeat: true,
    repeatTarget: nudgeTarget,
    enabled: canNudgeActiveLayer || canNudgeSelection,
    onKeyDown: handleLayerNudge(1, 0),
  });

  useKeyDownShortcut({
    key: 'ArrowUp',
    ctrl: false,
    meta: false,
    alt: false,
    repeat: true,
    repeatTarget: nudgeTarget,
    enabled: canNudgeActiveLayer || canNudgeSelection,
    onKeyDown: handleLayerNudge(0, -1),
  });

  useKeyDownShortcut({
    key: 'ArrowDown',
    ctrl: false,
    meta: false,
    alt: false,
    repeat: true,
    repeatTarget: nudgeTarget,
    enabled: canNudgeActiveLayer || canNudgeSelection,
    onKeyDown: handleLayerNudge(0, 1),
  });

  useKeyDownShortcut({
    key: 'c',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => {
      const message = 'Failed to copy selection';
      let copied: boolean;
      try {
        copied = copyActiveSelection();
      } catch (error) {
        console.error(message, error);
        return;
      }
      if (!copied) console.error(message);
    },
  });

  useKeyDownShortcut({
    key: 'v',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: async () => {
      // The keyboard dispatcher does not await this handler. A failed in-app
      // paste is not permission to fall back to an unrelated system image.
      try {
        const requestState = getCurrentState();
        const requestScope = {
          documentId: requestState.documentId,
          documentRevision: requestState.documentRevision,
        };
        const hasSelectionClipboard = requestState.selectionClipboard !== null;
        const pasted = await pasteSelectionClipboard();
        if (pasted || hasSelectionClipboard) return;
        const latestState = getCurrentState();
        if (
          latestState.documentId === requestScope.documentId &&
          latestState.documentRevision === requestScope.documentRevision
        ) {
          await pasteSystemClipboardImage(requestScope);
        }
      } catch (error) {
        console.error('Failed to paste clipboard', error);
      }
    },
  });

  useKeyDownShortcut({
    key: 'j',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: () => goToTool('healing-brush'),
  });

  useKeyDownShortcut({
    key: 'h',
    scope: 'view',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => {
      if (event.shiftKey) {
        const current = viewGroup.includes(toolName as (typeof viewGroup)[number]) ? toolName : 'hand';
        goToTool(cycleToolGroup(current as ToolName, viewGroup as readonly ToolName[]));
        return;
      }
      goToTool('hand');
    },
  });

  useKeyDownShortcut({
    key: 'z',
    scope: 'view',
    mod: false,
    enabled: hasImage,
    onKeyDown: () => goToTool('zoom'),
  });

  useKeyDownShortcut({
    key: 'r',
    scope: 'view',
    mod: false,
    enabled: hasImage,
    onKeyDown: () => goToTool('rotate-view'),
  });

  useKeyDownShortcut({
    key: 'Escape',
    mod: false,
    enabled: hasImage && toolName === 'rotate-view',
    preventDefault: true,
    mutatesDocument: false,
    onKeyDown: () => setViewState({ rotation: 0 }),
  });

  useKeyDownShortcut({
    key: '0',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    mutatesDocument: false,
    onKeyDown: () => setViewState(resetViewTransformPreservingPreferences(viewState ?? DEFAULT_VIEW_STATE)),
  });

  useKeyDownShortcut({
    key: '1',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    mutatesDocument: false,
    onKeyDown: () =>
      setViewState({
        panX: 0,
        panY: 0,
        zoom: relativeViewZoomForMagnification(1, fitScale, 1, devicePixelRatio),
        fitScaleCompensation: 1,
        rotation: 0,
        minimumZoomOverride: undefined,
      }),
  });

  const stepViewZoom = (factor: number) => {
    const current = viewState ?? DEFAULT_VIEW_STATE;
    const magnification = absoluteViewZoom(current, fitScale, devicePixelRatio);
    const next = Math.min(32, Math.max(1e-12, magnification * factor));
    setViewState({
      zoom: relativeViewZoomForMagnification(next, fitScale, current.fitScaleCompensation, devicePixelRatio),
    });
  };

  useKeyDownShortcut({
    key: '+',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    mutatesDocument: false,
    onKeyDown: () => stepViewZoom(1.25),
  });

  useKeyDownShortcut({
    key: '=',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    mutatesDocument: false,
    onKeyDown: () => stepViewZoom(1.25),
  });

  useKeyDownShortcut({
    key: '-',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    mutatesDocument: false,
    onKeyDown: () => stepViewZoom(0.8),
  });

  useKeyDownShortcut({
    key: '_',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    mutatesDocument: false,
    onKeyDown: () => stepViewZoom(0.8),
  });

  useKeyDownShortcut({
    key: 'v',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: () => goToTool('reposition'),
  });

  // `shift: true` is required rather than optional: `matchesShortcut` compares `event.shiftKey`
  // against the field whenever it is declared, so a shifted `I` would fall through to the plain
  // registration without it — the omission the Eyedropper's own `appNotes` used to record as a
  // divergence and no longer does.
  useKeyDownShortcut({
    key: 'i',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectMeasurementTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'i',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectMeasurementTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'j',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    // `hasImage` alone, deliberately NOT `hasImage && hasActiveSelection`. `enabled` is
    // resolved BEFORE `preventDefault` (`matchesShortcut()` continues out of the loop body),
    // so gating on the selection would hand the key back to the browser
    // — Ctrl+J is Downloads in Chrome on Windows and Linux — and replace a silent no-op with an
    // out-of-app page. `preventDefault: true` is what claims the key, so the registration stays
    // enabled and the empty case is answered where it belongs, in the handler. That is also what
    // the rest of this file already does for "nothing to act on": Meta+Z on an empty history is a
    // silent no-op (see the undo describe block), and every `copyActiveSelection` button guard
    // returns BEFORE calling rather than logging a refusal that never happened.
    enabled: hasImage,
    onKeyDown: async () => {
      // No selection is a state, not a failure: `layerViaCopy` would return `false` at
      // in `useSelectionClipboard` before touching anything. Reporting it would put a failure
      // in the console for the ordinary state of a document the user has not selected in yet.
      if (!hasActiveSelection) return;

      // The keyboard dispatcher does not await this handler. Report a rejected copy
      // here with its original error, and retain the existing false-result diagnostic.
      const message = 'Failed to create a layer from the active selection';
      let copied: boolean;
      try {
        copied = await layerViaCopy();
      } catch (error) {
        console.error(message, error);
        return;
      }
      if (!copied) console.error(message);
    },
  });

  /**
   * `mod+S`: Adobe's Save on both platforms at once. `mod: true` is what covers the pair —
   * `matchesShortcut` compares `(event.metaKey || event.ctrlKey)` against the declared `mod`, so
   * this one registration IS `Cmd+S` on macOS and `Ctrl+S` on Windows and Linux, which is exactly
   * the split Adobe documents. Declaring `meta` or `ctrl` instead would bind one platform and
   * silently unbind the other.
   *
   * **Position is NOT load-bearing here, unlike the Sponge's two mode keys.** Every other `s`
   * registration in this file declares `mod: false`, so a press carrying either modifier fails
   * their `mod` test before their undeclared `shift`/`alt` are ever compared, and last-registered-
   * wins never gets to arbitrate. It sits here with the other document chords rather than beside
   * the Clone Stamp because that is where it belongs by kind; a future bare-`s` registration that
   * DID declare `mod: true` would need this moved last.
   *
   * `preventDefault` is the whole reason the key is registered at all: `Ctrl+S`/`Cmd+S` is the
   * browser's own Save Page in every engine, and an in-app Save that also saved the HTML would be
   * worse than the missing shortcut this replaces.
   *
   * `enabled: hasImage` is the file's uniform gate and nothing more is claimed for it. Unlike the
   * Meta+J chord above, `saveDocument` has no narrower precondition to lose — there is no selection
   * to check — so the tempting "claim the key even when there is nothing to save" argument does not
   * apply. What DOES apply is the ordering: `useKeyboardEvents.tsx` resolves `enabled` with a
   * `continue` that runs BEFORE `preventDefault`, so with no document loaded this registration is
   * skipped and the browser's own Save Page is left alone. That consequence is deliberate here, it
   * matches every other registration in this file, and the save tests pin it as the behaviour rather
   * than papering over it. Widening the claim to the no-document case would mean answering a
   * document-less keypress outside the handler, which is a different design than this one.
   *
   * `mutatesDocument` is left at its `true` default and that is deliberate: the handler commits a
   * live tool preview, and `useKeyboardEvents.tsx` refuses a document-committing registration at
   * `keydown` — before dispatch, therefore before `commitDirtyTool` — while a gesture holds the
   * document. A mid-gesture save would consume the preview the gesture's own commit is about to
   * write. The refusal costs the press, which is the correct trade.
   */
  useKeyDownShortcut({
    key: 's',
    scope: 'editor',
    mod: true,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: saveDocument,
  });

  useKeyDownShortcut({
    key: 'b',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectBrushTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'b',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectBrushTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'c',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: () => goToTool('crop'),
  });

  useKeyDownShortcut({
    key: 'u',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectShapeTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'u',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectShapeTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 't',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: () => goToTool('text'),
  });

  useKeyDownShortcut({
    key: 't',
    scope: 'editor',
    mod: true,
    shift: false,
    alt: false,
    preventDefault: true,
    enabled: hasImage,
    onKeyDown: () => goToTool('transform'),
  });

  useKeyDownShortcut({
    key: 'l',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectLassoTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'l',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectLassoTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'w',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectObjectSelectionTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'w',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectObjectSelectionTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'g',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectFillTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'g',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectFillTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'o',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectTonalTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'o',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectTonalTool(event.shiftKey),
  });

  // The two tiles that hold a single tool get one plain registration each, exactly as
  // `t` and the old `w` did: there is nothing to cycle, so a `shift: true` twin would
  // select the same tool twice. Each key matches the `shortcut` on its `toolbar-mapping.ts`
  // line — E for the eraser (:70), S for the clone stamp (:74).
  //
  // `i` is NOT one of them and used to be: it was registered twice here and above with identical
  // bodies, and the later registration won on `useKeyboardEvents`' last-registered-wins, so the
  // earlier one was dead code. The pair that replaced the dead arm is the `I`-family cycle, and a
  // tile's key belongs to the tile rather than to one member of it.
  useKeyDownShortcut({
    key: 'e',
    scope: 'tool',
    mod: false,
    shift: false,
    enabled: hasImage,
    onKeyDown: (event) => selectEraserTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'e',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectEraserTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 's',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: () => goToTool('clone-stamp'),
  });

  useKeyDownShortcut({
    key: 'm',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectMarqueeTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'm',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectMarqueeTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'p',
    scope: 'tool',
    mod: false,
    enabled: hasImage,
    onKeyDown: (event) => selectPenTool(event.shiftKey),
  });

  useKeyDownShortcut({
    key: 'p',
    scope: 'tool',
    mod: false,
    shift: true,
    enabled: hasImage,
    onKeyDown: (event) => selectPenTool(event.shiftKey),
  });

  // Adobe's painting keys. <https://helpx.adobe.com/photoshop/using/painting-tools.html>
  // "[ and ]", and "To set Opacity to 100%, press 0; to set it to 10%, press 1".
  //
  // `mod: false` is load-bearing on all four: the brackets and the digits are plain keystrokes in
  // Photoshop, and a bare `key` with no modifier test would let Ctrl+[ and Cmd+] step the tip
  // instead of reaching the platform chord the user asked for. The brackets therefore do not
  // match Shift either — `{` is the key Shift+[ produces, and it is not a tip step.
  //
  // `preventDefault` is on the two digit keys only. They are the ones a browser would otherwise
  // do something with, and a shortcut that is disabled (a tool with no Opacity) leaves the key
  // alone, because the provider skips `preventDefault` for a registration that did not match.
  useKeyDownShortcut({
    key: '[',
    mod: false,
    repeat: true,
    repeatTarget: toolName,
    enabled: hasImage && tipSizeTool(toolName) !== null,
    onKeyDown: () => nudgeTipSize(-1),
  });

  useKeyDownShortcut({
    key: ']',
    mod: false,
    repeat: true,
    repeatTarget: toolName,
    enabled: hasImage && tipSizeTool(toolName) !== null,
    onKeyDown: () => nudgeTipSize(1),
  });

  useKeyDownShortcut({
    key: '0',
    mod: false,
    shift: false,
    alt: false,
    preventDefault: true,
    enabled: hasImage && opacityTool(toolName) !== null,
    onKeyDown: () => setOpacity(OPACITY_FULL),
  });

  useKeyDownShortcut({
    key: '1',
    mod: false,
    shift: false,
    alt: false,
    preventDefault: true,
    enabled: hasImage && opacityTool(toolName) !== null,
    onKeyDown: () => setOpacity(OPACITY_TEN_PERCENT),
  });

  /**
   * `X` and `D`: Switch Foreground and Background Colors, and Default Foreground and Background
   * Colors — the two controls Adobe names beside the swatches in "Set colors with the toolbar"
   * (`helpx.adobe.com/photoshop/using/choosing-colors.html`), the default being black over white.
   *
   * Every modifier is declared `false` so neither key depends on registration order: the Sponge's
   * `Shift+Alt+D` below never reaches the reset, and the unbound `mod+D`/`mod+X` chords are left
   * unclaimed. `repeat` is left off so a held `X` is one swap rather than a flicker.
   *
   * `mutatesDocument` stays at its default even though a colour is not document state: the Paint
   * options bar mirrors the store colour into the active tool's args (`PaintToolbar`'s store-colour
   * effect in `Paint.tsx`), so a swap mid-stroke would reach the stroke in flight. The cost is that
   * both keys are also refused while a lasso or polygon draft holds the gesture.
   */
  useKeyDownShortcut({
    key: 'x',
    mod: false,
    shift: false,
    alt: false,
    enabled: hasImage,
    onKeyDown: () => dispatch({ type: 'SWAP_COLORS' }),
  });

  useKeyDownShortcut({
    key: 'd',
    mod: false,
    shift: false,
    alt: false,
    enabled: hasImage,
    onKeyDown: () => dispatch({ type: 'RESET_COLORS' }),
  });

  /**
   * The Sponge's two mode keys: `Shift+Alt+D` for Desaturate and `Shift+Alt+S` for
   * Saturate, with the Sponge selected.
   *
   * Adobe's own manual shortcut tables give both rows verbatim — "Desaturate (Sponge Tool)
   * Alt+Shift+D" and "Saturate (Sponge Tool) Alt+Shift+S" — and Julieanne Kost restates
   * them on Adobe's behalf. They are **tool-conditional**, which is load-bearing rather
   * than a workaround: the SAME `Alt+Shift+S` is Shadows on the Dodge and the Burn, on the
   * same page of the same table, so Photoshop resolves the collision by which tool is
   * active. The `enabled` gates on these handlers and the Dodge/Burn handlers below are
   * that resolution.
   *
   * `preventDefault` is on because `Alt+S` is a browser and OS chord on several platforms
   * and an unbound one would otherwise act on the user's document.
   *
   * **They are registered after the tool selectors on purpose, and that position is load-bearing.**
   * `matchesShortcut` only compares a modifier the registration actually DECLARES
   * (`matchesShortcut()`), and the Clone Stamp's bare `s` at
   * `key: 's', mod: false` declares neither `shift` nor `alt` — so it matches `Alt+Shift+S`
   * as readily as a bare `s`. Dispatch is last-registered-wins in `useKeyboardEvents`, which is
   * why a registration sitting earlier in
   * this function loses to one sitting later. Registered up here with the other tool
   * selectors, `Alt+Shift+S` reached the Clone Stamp instead of the Sponge and Adobe's
   * Saturate key was dead on arrival; `Alt+Shift+D` was unaffected because no registration
   * for `d` leaves its modifiers undeclared. Moving the pair to the end fixes it without
   * touching the Clone Stamp's own `Shift+S`, which is pinned behaviour.
   *
   * The alternative — declaring `shift: false, alt: false` on the Clone Stamp — was rejected
   * because `Shift+S` selecting the Clone Stamp is itself pinned by
   * `src/components/Common/__tests__/AppKeyboardShortcuts.test.tsx`. The dependency this
   * creates is on ORDER rather than on the flag, so the reason is recorded here and in the
   * tests that pin it.
   *
   * The Dodge and Burn use `Alt+Shift+S/M/H` for Shadows, Midtones and Highlights,
   * respectively. Those handlers are gated to the active Dodge or Burn tool, matching
   * Photoshop's tool-dependent resolution of the shared chords.
   */
  const setSpongeMode = (mode: SpongeMode) => patchToolArgs('sponge', { mode });
  const setDodgeBurnRange = (range: TonalRange) => {
    if (toolName === 'dodge' || toolName === 'burn') patchToolArgs(toolName, { range });
  };

  useKeyDownShortcut({
    key: 'd',
    mod: false,
    shift: true,
    alt: true,
    preventDefault: true,
    enabled: hasImage && toolName === 'sponge',
    onKeyDown: () => setSpongeMode('desaturate'),
  });

  useKeyDownShortcut({
    key: 's',
    mod: false,
    shift: true,
    alt: true,
    preventDefault: true,
    enabled: hasImage && toolName === 'sponge',
    onKeyDown: () => setSpongeMode('saturate'),
  });

  const dodgeBurnActive = hasImage && (toolName === 'dodge' || toolName === 'burn');

  useKeyDownShortcut({
    key: 's',
    mod: false,
    shift: true,
    alt: true,
    preventDefault: true,
    enabled: dodgeBurnActive,
    onKeyDown: () => setDodgeBurnRange('shadows'),
  });

  useKeyDownShortcut({
    key: 'm',
    mod: false,
    shift: true,
    alt: true,
    preventDefault: true,
    enabled: dodgeBurnActive,
    onKeyDown: () => setDodgeBurnRange('midtones'),
  });

  useKeyDownShortcut({
    key: 'h',
    mod: false,
    shift: true,
    alt: true,
    preventDefault: true,
    enabled: dodgeBurnActive,
    onKeyDown: () => setDodgeBurnRange('highlights'),
  });

  return null;
};
