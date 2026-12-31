import { noteDocumentRequest } from '../../hooks/document-requests.ts';
import { applyApprovedReplacement } from '../../hooks/replacement-approval.ts';
import { publishUpload, runAsReservedOwner } from '../../contexts/open-decode-lane.ts';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useTheme } from '../../contexts/ThemeContext.tsx';
import HistoryControls from '../HistoryControls/HistoryControls';
import { useStore } from '../../contexts/StoreContext.tsx';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { useFile } from '../../contexts/useFile.tsx';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { MENU_ITEM_BUTTON } from '../ToolbarsRight/buttonStyles.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { flushSync } from 'react-dom';
import { useUnsavedChanges } from '../../contexts/UnsavedChangesContext.tsx';
import { slugifyToolLabel } from '../../../toolbar-mapping.ts';
import { isToolVisible, toolVisibilityFlags } from '../../tools/tool-visibility.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import type { FigureType } from '../../tools/shape.ts';
import { useRightPanelVisibility } from '../../contexts/RightPanelVisibility.tsx';
import { usePanelLayout } from '../../contexts/PanelLayout.tsx';
import type { ToolName } from '../../contexts/tool-types.ts';
import { useInvertLayer } from '../../hooks/useInvertLayer.ts';
import {
  absoluteViewZoom,
  DEFAULT_VIEW_STATE,
  MAX_SLIDER_ZOOM,
  MIN_VIEW_ZOOM,
  relativeViewZoomForMagnification,
  resetViewTransformPreservingPreferences,
} from '../../contexts/view-state.ts';
import { useDevicePixelRatio } from '../../hooks/useDevicePixelRatio.ts';
import { useWorkspaceFitScale } from '../../hooks/useWorkspaceFitScale.ts';
import { useIsMobileViewport } from '../../hooks/useMediaQuery.ts';
import { rasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';
import { filterMenuGpuRefusal } from '../../hooks/filter-gpu-refusal.ts';
import { useGpuState } from '../../hooks/useGpuState.ts';
import { useSecondPhotoOpen } from '../../contexts/second-photo-open-context.ts';
import { isStartupPlaceholder } from '../../contexts/new-document.ts';
import { useParkedShell } from '../../contexts/WorkspaceContext.tsx';
import { PARKED_SHELL_NEW_OPEN_REASON } from '../Common/parked-shell-reason.ts';
import { getActiveSelection } from '../../util/selection.ts';
import { FILTER_MENU, getFilterDefinition, type FilterMenuType } from '../../filters/filter-registry.ts';
import FilterDialog from '../FilterDialog/FilterDialog.tsx';
import CanvasSizeDialog from '../CanvasSizeDialog/CanvasSizeDialog.tsx';
import { useCanvasSize } from '../../hooks/useCanvasSize.ts';
import ImageSizeDialog from '../ImageSizeDialog/ImageSizeDialog.tsx';
import { useImageSize } from '../../hooks/useImageSize.ts';
import { refuseWhileDocumentGestureOpen } from '../../hooks/document-gesture.ts';
import lightshopyLogo from '../../assets/lightshopy-logo.svg';

const TOOL_MENU_ITEMS: Array<{ toolName: ToolName; label: string; figure?: FigureType }> = [
  { toolName: 'reposition', label: 'Reposition' },
  { toolName: 'hand', label: 'Hand Tool' },
  { toolName: 'zoom', label: 'Zoom Tool' },
  { toolName: 'rotate-view', label: 'Rotate View Tool' },
  { toolName: 'blur', label: 'Blur' },
  { toolName: 'sharpen', label: 'Sharpen Tool' },
  { toolName: 'smudge', label: 'Smudge Tool' },
  { toolName: 'crop', label: 'Crop' },
  { toolName: 'draw', label: 'Draw' },
  { toolName: 'shape', label: 'Shape' },
  { toolName: 'text', label: 'Text' },
  { toolName: 'polygonal-lasso', label: 'Polygonal Lasso' },
  { toolName: 'freehand-lasso', label: 'Freehand Lasso' },
  { toolName: 'feather-magnetic-lasso', label: 'Feather Magnetic Lasso' },
  { toolName: 'magic-wand', label: 'Magic Wand' },
  { toolName: 'quick-selection', label: 'Quick Selection Tool' },
  { toolName: 'rectangular-selection', label: 'Rectangular Selection' },
  { toolName: 'elliptical-selection', label: 'Elliptical Marquee Tool' },
  { toolName: 'single-row-marquee', label: 'Single Row Marquee Tool' },
  { toolName: 'single-column-marquee', label: 'Single Column Marquee Tool' },
  { toolName: 'brush', label: 'Brush Tool' },
  { toolName: 'pencil', label: 'Pencil Tool' },
  { toolName: 'color-replacement', label: 'Color Replacement Tool' },
  { toolName: 'spot-healing', label: 'Spot Healing Brush Tool' },
  { toolName: 'healing-brush', label: 'Healing Brush Tool' },
  { toolName: 'patch', label: 'Patch Tool' },
  { toolName: 'red-eye', label: 'Red Eye Correction Tool' },
  { toolName: 'eraser', label: 'Eraser Tool' },
  { toolName: 'clone-stamp', label: 'Clone Stamp Tool' },
  { toolName: 'ruler', label: 'Ruler Tool' },
  { toolName: 'paint-bucket', label: 'Paint Bucket Tool' },
  { toolName: 'magic-eraser', label: 'Magic Eraser Tool' },
  { toolName: 'gradient', label: 'Gradient Tool' },
  { toolName: 'dodge', label: 'Dodge Tool' },
  { toolName: 'burn', label: 'Burn Tool' },
  { toolName: 'sponge', label: 'Sponge Tool' },
  { toolName: 'eyedropper', label: 'Eyedropper Tool' },
  { toolName: 'color-sampler', label: 'Color Sampler Tool' },
  { toolName: 'pen', label: 'Pen Tool' },
  { toolName: 'freeform-pen', label: 'Freeform Pen Tool' },
  { toolName: 'curvature-pen', label: 'Curvature Pen Tool' },
  { toolName: 'rectangle', label: 'Rectangle Tool' },
  { toolName: 'ellipse', label: 'Ellipse Tool' },
  { toolName: 'triangle', label: 'Triangle Tool' },
  { toolName: 'polygon', label: 'Polygon Tool' },
  { toolName: 'line', label: 'Line Tool' },
  { toolName: 'shape', label: 'Star Tool', figure: 'star' },
  { toolName: 'custom-shape', label: 'Custom Shape Tool' },
];

// The restored menu uses the same shape state as the toolbar.
const FIGURE_TOOLS: Partial<Record<ToolName, FigureType>> = {
  rectangle: 'rectangle',
  ellipse: 'oval',
  triangle: 'triangle',
  polygon: 'polygon',
  line: 'line',
};

/**
 * A menu entry without a tool or command represents an unbuilt capability.
 * Such entries are shown disabled only in the experimental build.
 */
/** One-shot `Image ▸ Adjustments` commands that apply on click instead of opening a tool's bar. */
type AdjustmentCommand = 'invert';

type MenuHostItem = {
  label: string;
  toolName?: ToolName;
  command?: AdjustmentCommand;
};

/**
 * `Image ▸ Adjustments`, as close to Adobe's order as Adobe's own pages allow.
 *
 * Membership is Adobe-confirmed item by item. The ORDER is reconstructed, and the
 * reconstruction is not uniform across the list, so the confidence is not either:
 *
 * - **The tonal head is settled.** Adobe publishes no page that enumerates this submenu top
 *   to bottom — `helpx.adobe.com/photoshop/using/adjusting-image-color.html` is a 404 and
 *   `…/using/panels-menus.html` has an "Image adjustments" TOC entry with no body under it.
 *   Two Adobe pages do order the tonal group identically, though neither calls it a menu:
 *   `…/using/color-adjustments.html`'s command list runs `Levels · Curves · Exposure`, and
 *   `…/desktop/create-manage-layers/color-adjustment-fill-layers/adjustment-layers-options.html`
 *   (last updated 2026-02-23) runs `Brightness/Contrast · Levels · Curves · Exposure`. That is
 *   why `Levels` is second here and `Curves` precedes `Exposure`; `Levels` used to be last,
 *   which no source supports.
 * - **Everything from `Vibrance` down is a hypothesis.** Those two pages disagree with each
 *   other from `Vibrance` on — one puts `Photo Filter` immediately after `Vibrance`, the other
 *   after `Black & White` — and neither orders `Shadows/Highlights`, `HDR Toning`, `Desaturate`,
 *   `Match Color`, `Replace Color` or `Equalize` at all. No reputable third party transcribes
 *   the submenu in order either. Treat the rest as a good guess under the same provenance rule
 *   `docs/PHOTOSHOP-UX.md`'s "Confidence and provenance" section applies to the rail, and
 *   re-derive it if Adobe ever documents the menu itself.
 * - Three near-misses are deliberately NOT here: `Auto Tone`, `Auto Contrast` and `Auto Color`
 *   are `Image` items rather than submenu items (Adobe, `…/using/making-quick-tonal-adjustments.html`),
 *   and `Color Blindness Simulation` is not in this menu at all.
 *
 * Four items are enabled, and each is enabled because its computation is the Adobe command
 * it is named for:
 *
 * - **`Brightness/Contrast` → the `levels` id.** `LevelsToolArgs` is
 *   `{ brightness, contrast }` (`src/tools/levels.ts`) and the processor emits one
 *   `brightness(…) contrast(…)` filter, which is Adobe's Brightness/Contrast and not
 *   Adobe's Levels. Naming it `Levels` under a menu that is supposed to be a clone is the
 *   falsehood this rename removes.
 * - **`Desaturate` → the `color` id.** Adobe's Desaturate "converts a color image to
 *   grayscale values, but leaves the image in the same color mode", and "assigns equal red,
 *   green, and blue values to each pixel in an RGB image" — which is what the bar's
 *   **Grayscale** slider does at 100. Adobe adds that the command "has the same effect as
 *   setting Saturation to minus (-)100 in the Hue/Saturation adjustment", which is the bar's
 *   **Saturation** slider
 *   (<https://helpx.adobe.com/photoshop/using/applying-special-color-effects-images.html>). **`Sepia` is the bounded divergence**: it belongs to neither command, and
 *   Adobe's Desaturate is a one-shot command with no dialog at all, where this bar is three
 *   continuous sliders.
 *
 *   **This item used to be `Photo Filter`.** Adobe's Photo Filter is a lens filter applied
 *   "from a preset filter or a custom color filter", with a **Density** slider and a
 *   **Preserve Luminosity** option, and the bar reproduced **none** of those three — so an
 *   enabled item opened a bar whose controls did not contain the command its label named.
 *   `Photo Filter` is a `disabled` item now, which is this file's own rule applied: the
 *   capability is unbuilt. `Desaturate` is the Adobe name in the same submenu the bar's
 *   leading control actually computes, which is what `docs/TOOLS-TOO-HARD.md`'s enabled-items
 *   entry requires of an adjustment command — an item whose computation does not match its
 *   Adobe name is a falsehood and does not get enabled. Moving the row rather than dropping
 *   it is what keeps `color` reachable at all: it has no rail tile, so this submenu is the
 *   only path into the panel.
 *
 * - **`Curves` → the `curves` id.** A composite RGB curve and one curve each for red, green and
 *   blue, built as monotone cubic splines, baked into 8-bit lookup tables and applied to the
 *   layer's pixels on Apply (`src/util/curves-adjust.ts`), clipped to the active selection. That is
 *   the tonal mapping Adobe's Curves command performs. The dialog around it is not reproduced:
 *   there is no Preset menu, Auto, on-image adjustment, eyedroppers or Show Clipping, and no live
 *   preview, and the order in which the composite and channel curves combine is an unverified
 *   assumption stated at `buildCurvesLuts`.
 *
 * - **`Invert` → the `invert` command.** Adobe: "a pixel … with a value of 255 is changed to 0,
 *   and a pixel with a value of 5 is changed to 250", which is `invertPixels` per RGB channel
 *   (same page as above). It is the one item that applies on click, as Adobe's does, through
 *   `useInvertLayer` — the same call `mod+I` makes — and so it carries a `command` rather than
 *   a `toolName`.
 *
 * **`Levels`, `Exposure`, `Black and White`, `Hue/Saturation`, `Vibrance`,
 * `Color Balance`, `Channel Mixer`, `Selective Color`, `Photo Filter`,
 * `Posterize`, `Threshold`, `Gradient Map`, `Equalize`, `Shadows/Highlights`, `HDR Toning`,
 * `Match Color`, `Replace Color` and `Color Lookup` are all disabled**, which is the
 * accurate state of this app: it has no adjustment layers at all, and
 * `src/contexts/psd-utils.ts` reports `adjustment` as unsupported on import. What exists
 * instead is a retained per-layer operation stack, which keeps an adjustment but cannot
 * re-edit it and has no properties panel.
 */
const ADJUSTMENTS_ITEMS: readonly MenuHostItem[] = [
  { label: 'Brightness/Contrast', toolName: 'levels' },
  { label: 'Levels' },
  { label: 'Curves', toolName: 'curves' },
  { label: 'Exposure' },
  { label: 'Vibrance' },
  { label: 'Hue/Saturation' },
  { label: 'Color Balance' },
  { label: 'Black and White' },
  { label: 'Photo Filter' },
  { label: 'Channel Mixer' },
  { label: 'Color Lookup' },
  { label: 'Selective Color' },
  { label: 'Shadows/Highlights' },
  { label: 'HDR Toning' },
  { label: 'Desaturate', toolName: 'color' },
  { label: 'Match Color' },
  { label: 'Replace Color' },
  { label: 'Invert', command: 'invert' },
  { label: 'Equalize' },
  { label: 'Gradient Map' },
  { label: 'Posterize' },
  { label: 'Threshold' },
];

/**
 * `Filter`'s command submenus, from `FILTER_MENU`: one per category (`menuPath`'s middle item), in
 * the order the first command of each appears, each holding its commands in `FILTER_MENU`'s order.
 */
const FILTER_SUBMENUS: readonly Readonly<{ label: string; items: readonly FilterMenuType[] }>[] = FILTER_MENU.reduce<
  { label: string; items: FilterMenuType[] }[]
>((submenus, type) => {
  const label = getFilterDefinition(type).menuPath[1]!;
  const submenu = submenus.find((candidate) => candidate.label === label);
  if (submenu) submenu.items.push(type);
  else submenus.push({ label, items: [type] });
  return submenus;
}, []);

const DesktopHeader = () => {
  const secondPhoto = useSecondPhotoOpen();
  // With photos parked and none active there is no document: New, Open and every command on one are not offered (PEWORK-1421).
  const parkedShell = useParkedShell();
  const [
    {
      fileName,
      totalSize,
      documentFrame,
      hasImage,
      selections,
      activeSelectionId,
      viewState,
      setViewState,
      layers,
      activeLayerId,
      previewLayers,
      history,
    },
  ] = useStore();
  const { commitDirtyTool } = useLayers();
  const { goToTool, setBlankImage, setImageFromUpload, handleImageSave } = useApp();
  const { patchToolArgs } = useCurrentTool();
  const { openNewImageDialog, openLoadImageDialog, openSaveImageDialog, reserveOpen } = useFile();
  const { clearSelections } = useSelectionHistory();
  const { requestReplacement, isDocumentDirty } = useUnsavedChanges();
  /** Whether New and Open have an image to keep beside what they open, in the multi-photo editor (PEWORK-1774). */
  const keepsCurrent = () =>
    hasImage && !isStartupPlaceholder({ fileName, hasUnsavedChanges: isDocumentDirty(), history });
  const { invertActiveLayer, refusal: invertRefusal } = useInvertLayer();
  const canvasSize = useCanvasSize();
  const imageSize = useImageSize();

  const { theme, toggleTheme } = useTheme();
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  // Which submenu is expanded inside the open host. Keyed by the host, so switching from
  // `image` to `edit` cannot leave a stale submenu expanded — and it is deliberately not
  // two booleans, because a single value cannot disagree with itself.
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);
  // The open filter command's dialog. The header stays mounted below 768px (only hidden), so the
  // phone viewport closes the dialog here: there is no phone layout for it. Unmounting it cancels.
  const [filterDialog, setFilterDialog] = useState<FilterMenuType | null>(null);
  // The document the open Canvas Size or Image Size dialog was opened for, so it never sizes the one that replaces it.
  const [canvasSizeFor, setCanvasSizeFor] = useState<string | null>(null);
  const [imageSizeFor, setImageSizeFor] = useState<string | null>(null);
  const isMobile = useIsMobileViewport();
  if (isMobile && filterDialog !== null) setFilterDialog(null);
  if (canvasSizeFor !== null && (isMobile || canvasSizeFor !== canvasSize.documentId)) setCanvasSizeFor(null);
  if (imageSizeFor !== null && (isMobile || imageSizeFor !== imageSize.documentId)) setImageSizeFor(null);
  const toolsMenuRef = useRef<HTMLLIElement>(null);
  const fileMenuRef = useRef<HTMLLIElement>(null);
  const imageMenuRef = useRef<HTMLLIElement>(null);
  const editMenuRef = useRef<HTMLLIElement>(null);
  const viewMenuRef = useRef<HTMLLIElement>(null);
  const windowMenuRef = useRef<HTMLLIElement>(null);
  const selectMenuRef = useRef<HTMLLIElement>(null);
  const filterMenuRef = useRef<HTMLLIElement>(null);
  const helpMenuRef = useRef<HTMLLIElement>(null);

  // One toggle for both hosts, so the click that opens a menu is also the click that
  // collapses whatever submenu it had expanded.
  const toggleMenu = (id: string) => {
    setOpenMenu((current) => (current === id ? null : id));
    setOpenSubmenu(null);
  };

  const toggleSubmenu = (id: string) => setOpenSubmenu((current) => (current === id ? null : id));

  // The menu hosts, addressed by the same ids `openMenu` holds, so one close path can put
  // focus back on whichever button opened what it just closed.
  const menuHostRefs: Record<string, React.RefObject<HTMLLIElement | null>> = {
    tools: toolsMenuRef,
    file: fileMenuRef,
    image: imageMenuRef,
    edit: editMenuRef,
    view: viewMenuRef,
    window: windowMenuRef,
    select: selectMenuRef,
    filter: filterMenuRef,
    help: helpMenuRef,
  };

  // The item that was activated unmounts with its dropdown, and nothing else holds focus,
  // so the browser drops it to `<body>` and the next Tab restarts at the top of the
  // document. Focus belongs back on the host that opened the menu, which stays mounted.
  const closeMenus = () => {
    if (openMenu !== null) menuHostRefs[openMenu]?.current?.querySelector('button')?.focus();
    setOpenMenu(null);
    setOpenSubmenu(null);
  };

  const handleToolSelection = (toolName: ToolName) => {
    if (goToTool(toolName) !== false) closeMenus();
  };

  const handleFreeTransform = () => {
    if (goToTool('transform') !== false) closeMenus();
  };

  const handleFitOnScreen = () => {
    setViewState(resetViewTransformPreservingPreferences(viewState ?? DEFAULT_VIEW_STATE));
    closeMenus();
  };

  const handleActualPixels = () => {
    setViewState({
      panX: 0,
      panY: 0,
      zoom: relativeViewZoomForMagnification(1, fitScale, 1, devicePixelRatio),
      fitScaleCompensation: 1,
      rotation: 0,
      minimumZoomOverride: undefined,
    });
    closeMenus();
  };

  const handleDeselect = () => {
    clearSelections();
    closeMenus();
  };

  const handleZoomStep = (factor: number) => {
    const state = viewState ?? DEFAULT_VIEW_STATE;
    const magnification = absoluteViewZoom(state, fitScale, devicePixelRatio);
    const next = Math.min(MAX_SLIDER_ZOOM, Math.max(MIN_VIEW_ZOOM, magnification * factor));
    setViewState({
      zoom: relativeViewZoomForMagnification(next, fitScale, state.fitScaleCompensation, devicePixelRatio),
    });
    closeMenus();
  };

  const adjustmentCommands: Record<AdjustmentCommand, () => void> = {
    invert: () => void invertActiveLayer(),
  };
  // The reason a command cannot run on the active layer, known before the click. The item is
  // disabled and names the reason underneath, as well as in its tooltip, so the menu never offers a
  // click that silently does nothing. A refusal only known by trying goes to the footer instead.
  const adjustmentCommandRefusals: Record<AdjustmentCommand, string | null> = {
    invert: hasImage ? (invertRefusal?.message ?? null) : null,
  };

  // A filter command's reason, known before the click, shown the way an adjustment's is. The checks
  // are `rasterCommandRefusal`'s for `filter`, named for the command; the dialog checks again.
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  // A filter with a GPU form is disabled, with the reason, once the GPU is known to be unusable.
  // The probe creates the shared context: only once there is an image a filter could run on.
  const gpuState = useGpuState(openMenu === 'filter' && hasImage);
  const filterCommandRefusal = (type: FilterMenuType): string | null =>
    hasImage
      ? (rasterCommandRefusal(
          'filter',
          {
            layer: activeLayer,
            layers,
            foreignPreview: Boolean(activeLayer && previewLayers.current[activeLayer.id]),
            hasSelection: Boolean(getActiveSelection(selections ?? [], activeSelectionId ?? null)),
          },
          getFilterDefinition(type).label
        )?.message ??
        (getFilterDefinition(type).execution === 'async-cpu-sliced'
          ? null
          : filterMenuGpuRefusal(gpuState, getFilterDefinition(type).label)?.message) ??
        null)
      : null;

  // PEWORK-1036: every Gallery entry is a GPU form, so the Gallery item is disabled as they are.
  const galleryRefusal = hasImage ? (filterMenuGpuRefusal(gpuState, 'Filter Gallery')?.message ?? null) : null;

  const openFilterDialog = (type: FilterMenuType) => {
    closeMenus();
    setFilterDialog(type);
  };

  const canvasSizeRefusal = hasImage ? canvasSize.refusal : null;
  const openCanvasSize = () => {
    closeMenus();
    if (refuseWhileDocumentGestureOpen()) return;
    setCanvasSizeFor(canvasSize.documentId);
  };

  const imageSizeRefusal = hasImage ? imageSize.refusal : null;
  const openImageSize = () => {
    closeMenus();
    if (refuseWhileDocumentGestureOpen()) return;
    setImageSizeFor(imageSize.documentId);
  };

  const handleAdjustmentCommand = (command: AdjustmentCommand) => {
    adjustmentCommands[command]();
    closeMenus();
  };

  const handleResetWorkspace = () => {
    resetWorkspace();
    closeMenus();
  };

  const handleClickOutside = useCallback(
    (event: MouseEvent) => {
      if (openMenu === 'tools' && toolsMenuRef.current && !toolsMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'file' && fileMenuRef.current && !fileMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'image' && imageMenuRef.current && !imageMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'edit' && editMenuRef.current && !editMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'view' && viewMenuRef.current && !viewMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'window' && windowMenuRef.current && !windowMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'select' && selectMenuRef.current && !selectMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'filter' && filterMenuRef.current && !filterMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
      if (openMenu === 'help' && helpMenuRef.current && !helpMenuRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    },
    [openMenu]
  );

  const {
    isCollapsible: isRightPanelCollapsible,
    isOpen: isRightPanelOpen,
    toggle: toggleRightPanel,
  } = useRightPanelVisibility();

  const { resetWorkspace } = usePanelLayout();

  useEffect(() => {
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [handleClickOutside]);

  // Escape closes whatever is open, and the listener exists only while something is. With
  // no menu open the key belongs to whoever else handles it — the Transform panel cancels a
  // pending transform on Escape in `Transform` — so this must not consume
  // it. It does consume it while a menu IS open, because `stopPropagation` on `document`
  // stops the event reaching a `window` listener: the menu is the topmost thing open, so it
  // takes the first press and the panel takes the second. The dropdowns had no keyboard
  // dismissal at all before this, while the rail's flyout closes the same way
  // (`SidebarLeft`).
  useEffect(() => {
    if (openMenu === null) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      closeMenus();
      event.stopPropagation();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  });

  return (
    // Every button in here keeps its Enter (PEWORK-1884, PEWORK-1887): the crop tool listens at window capture, ahead
    // of a button's own activation. A button focused by a click therefore takes the next Enter, as with any other tool.
    <header
      data-chrome="header"
      data-own-enter
      // An open menu takes Escape wherever focus is: a clicked menu button does not get focus in every browser, and Tab
      // leaves a menu open (PEWORK-1904). The crop tool listens at window capture, so this is how it knows to wait.
      data-escape-first={openMenu !== null || undefined}
      className="flex h-[50px] items-center bg-[#212529] px-3 max-md:hidden [grid-area:header] dark:bg-gray-950"
    >
      {/* The document's top-level heading, so a screen-reader user has something to
          navigate by and axe's `page-has-heading-one` has something to find. It sits
          INSIDE the header landmark: a bare grid child would fail axe's `region` rule
          instead, which is the rule that caught it here. `sr-only` keeps it out of the
          visual design. `MobileHeader` carries the same heading for the mobile shell. */}
      <h1 className="sr-only">Photo App</h1>
      <img className="mr-3 h-8 w-16 shrink-0 object-contain" src={lightshopyLogo} alt="Lightshopy logo" />
      <ul className="mr-auto flex list-none items-center p-0">
        <li className="relative" ref={fileMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('file')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'file'}
            data-testid="header-file-menu-button"
          >
            File
          </button>
          {openMenu === 'file' && (
            <ul
              className="absolute left-0 top-full z-10 m-0 min-w-[160px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-file-menu"
            >
              {parkedShell && (
                <li
                  className="max-w-[220px] px-4 py-1 text-xs text-gray-600 dark:text-gray-400"
                  id="header-file-parked-reason"
                >
                  {PARKED_SHELL_NEW_OPEN_REASON}
                </li>
              )}
              <li>
                <button
                  className="w-full bg-transparent px-4 py-1 text-left text-gray-800 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-200 dark:hover:bg-gray-700"
                  type="button"
                  disabled={parkedShell}
                  aria-describedby={parkedShell ? 'header-file-parked-reason' : undefined}
                  onClick={async () => {
                    let reservation: ReturnType<typeof reserveOpen> = null;
                    try {
                      // Dismissing the menu is what activating an item means, so it happens
                      // FIRST and unconditionally. It used to sit after the action, which
                      // made the decline path — the one branch that returns early — leave the
                      // dropdown hanging over the top-left of the canvas, and left it hanging
                      // on the `catch` path too. `handleClickOutside` cannot rescue either:
                      // the mousedown that opened this state already fired inside
                      // `fileMenuRef`, so `!contains(target)` is false and it does not close.
                      setOpenMenu(null);
                      // The multi-photo editor (PEWORK-1774) adds a tab. Nothing is replaced, so nothing is asked about, and there is
                      // no falling back to replacing: a route that cannot admit another photo says so and changes nothing.
                      if (secondPhoto.enabled && keepsCurrent()) {
                        secondPhoto.newPhoto();
                        return;
                      }
                      // The one open custody, taken before anything else changes (PEWORK-1672): a New is a command that replaces
                      // the document like an Open, a drop and a Recover, so the first of them to be admitted wins and a New that
                      // finds it taken is refused, and counts as no request, asks nothing and opens no dialog.
                      reservation = reserveOpen();
                      if (!reservation) return;
                      // The revision this New began under, taken before the prompt and the dialog (see Open below).
                      const startedAtRevision = documentImportRevision();
                      noteDocumentRequest();
                      // The yes covers the document as it was asked about: the dialog can stay open while it changes.
                      const approval = await requestReplacement('new-document');
                      // A hold whose lane was retired while the question was open opens no dialog: another command may hold the custody now.
                      if (!approval || !reservation.isLive()) return;
                      const data = await openNewImageDialog();
                      if (data)
                        await applyApprovedReplacement(
                          approval,
                          startedAtRevision,
                          () => runAsReservedOwner(reservation!, () => setBlankImage(data)),
                          reservation.isLive
                        );
                    } catch (error) {
                      console.error('Unable to create document', error);
                    } finally {
                      // Declined, cancelled, replaced meanwhile, created or failed: the custody is given back.
                      reservation?.release();
                    }
                  }}
                  data-testid="header-file-new-button"
                >
                  New
                </button>
              </li>
              <li>
                <button
                  className="w-full bg-transparent px-4 py-1 text-left text-gray-800 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-200 dark:hover:bg-gray-700"
                  type="button"
                  disabled={parkedShell}
                  aria-describedby={parkedShell ? 'header-file-parked-reason' : undefined}
                  onClick={async () => {
                    let reservation: ReturnType<typeof reserveOpen> = null;
                    try {
                      // Same ordering rule as New above, and for the same reason: the decline
                      // path returns before the close used to run.
                      setOpenMenu(null);
                      // The multi-photo editor (PEWORK-1774) adds a tab. Nothing is replaced, so nothing is asked about, and there is
                      // no falling back to replacing: a route that cannot admit another photo says so and changes nothing.
                      if (secondPhoto.enabled && keepsCurrent()) {
                        secondPhoto.openPicker();
                        return;
                      }
                      // The one open custody, taken before anything else changes: a second Open or a drop while this one
                      // is asked about, in the picker or decoding is refused, and counts as no request (PEWORK-1642).
                      reservation = reserveOpen();
                      if (!reservation) return;
                      // The revision this Open began under, taken before the prompt, the picker and the decode. A
                      // replacement that begins while the file decodes (another Open, a drop, a New, a recovery)
                      // overtakes this Open, and `setImageFromUpload` then opens nothing instead of replacing the
                      // newer document.
                      const startedAtRevision = documentImportRevision();
                      noteDocumentRequest();
                      const approval = await requestReplacement('open-document');
                      if (!approval) return;
                      const data = await openLoadImageDialog({
                        isWanted: () => documentImportRevision() === startedAtRevision,
                        reservation,
                      });
                      if (data)
                        await publishUpload(data, (guard, isLive, runAsOwner, receipt) =>
                          setImageFromUpload(data, {
                            startedAtRevision,
                            approval: guard(approval),
                            callerIsLive: isLive,
                            runAsOwner,
                            receipt,
                          })
                        );
                    } catch (error) {
                      console.error('Unable to open document', error);
                    } finally {
                      // Declined, cancelled, refused or failed before a decode took it over; a no-op after.
                      reservation?.release();
                    }
                  }}
                  data-testid="header-file-open-button"
                >
                  Open
                </button>
              </li>
              {secondPhoto.enabled && (
                <li>
                  <button
                    className="w-full bg-transparent px-4 py-1 text-left text-gray-800 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-200 dark:hover:bg-gray-700"
                    type="button"
                    disabled={!hasImage || !secondPhoto.available || secondPhoto.busy}
                    title={!secondPhoto.available ? secondPhoto.unavailableReason : undefined}
                    aria-describedby={parkedShell ? 'header-file-parked-reason' : undefined}
                    onClick={() => {
                      setOpenMenu(null);
                      secondPhoto.openPicker();
                    }}
                    data-testid="header-file-add-photo-button"
                  >
                    Add Photo…
                  </button>
                </li>
              )}
              <li>
                <button
                  className="w-full bg-transparent px-4 py-1 text-left text-gray-800 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-gray-200 dark:hover:bg-gray-700"
                  type="button"
                  disabled={parkedShell || !hasImage}
                  aria-describedby={parkedShell ? 'header-file-parked-reason' : undefined}
                  onClick={async () => {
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
                      setOpenMenu(null);
                    } catch (error) {
                      console.error('Unable to prepare document export', error);
                    }
                  }}
                  data-testid="header-file-save-button"
                >
                  Save
                </button>
              </li>
            </ul>
          )}
        </li>
        {toolVisibilityFlags.toolsMenu && (
          <li className="relative" ref={toolsMenuRef}>
            <button
              className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
              type="button"
              onClick={() => toggleMenu('tools')}
              aria-haspopup="true"
              aria-expanded={openMenu === 'tools'}
              data-testid="header-tools-menu-button"
            >
              Tools
            </button>
            {openMenu === 'tools' && (
              <ul
                className="absolute left-0 top-full z-10 m-0 min-w-[200px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
                data-testid="header-tools-menu"
              >
                {TOOL_MENU_ITEMS.filter(({ toolName }) => isToolVisible(toolName)).map(
                  ({ toolName, label, figure: menuFigure }) => (
                    <li key={label}>
                      <button
                        className={MENU_ITEM_BUTTON}
                        type="button"
                        disabled={!hasImage}
                        onClick={() => {
                          const figure = menuFigure ?? FIGURE_TOOLS[toolName];
                          if (goToTool(figure ? 'shape' : toolName) === false) return;
                          if (figure) patchToolArgs('shape', { figure });
                          closeMenus();
                        }}
                        data-testid={`tools-menu-${menuFigure ?? toolName}-button`}
                      >
                        {label}
                      </button>
                    </li>
                  )
                )}
              </ul>
            )}
          </li>
        )}
        <li className="relative" ref={imageMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('image')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'image'}
            data-testid="header-image-menu-button"
          >
            Image
          </button>
          {openMenu === 'image' && (
            <ul
              className="absolute left-0 top-full z-10 m-0 min-w-[180px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-image-menu"
            >
              <li className="relative">
                {/* A real `<button>` that owns the submenu, not a hover-only `<span>`: a
                    hover affordance would put every item in this submenu out of reach of a
                    keyboard, which is the one input that cannot recover from a missing
                    `:hover`. `aria-expanded` is what tells a screen reader the same thing. */}
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  aria-haspopup="true"
                  aria-expanded={openSubmenu === 'image-adjustments'}
                  onClick={() => toggleSubmenu('image-adjustments')}
                  data-testid="image-menu-adjustments-button"
                >
                  Adjustments
                </button>
                {openSubmenu === 'image-adjustments' && (
                  <ul
                    className="absolute left-full top-0 z-20 m-0 min-w-[220px] list-none rounded border border-gray-300 bg-white py-2 shadow-lg dark:border-gray-600 dark:bg-gray-800"
                    data-testid="image-menu-adjustments"
                  >
                    {parkedShell && (
                      <li
                        className="max-w-[260px] px-4 py-1 text-xs text-gray-600 dark:text-gray-400"
                        id="image-menu-parked-reason"
                      >
                        {PARKED_SHELL_NEW_OPEN_REASON}
                      </li>
                    )}
                    {ADJUSTMENTS_ITEMS.filter(
                      (item) =>
                        toolVisibilityFlags.experimentalTools ||
                        item.toolName !== undefined ||
                        item.command !== undefined
                    ).map((item) => {
                      const slug = slugifyToolLabel(item.label);
                      // Bound to a `const` before the closure so the check is one read and
                      // the handler carries no narrowing of its own.
                      const toolName = item.toolName;
                      const command = item.command;
                      const refusal = command !== undefined ? adjustmentCommandRefusals[command] : null;
                      const reasonId = `image-menu-adjustments-${slug}-reason`;
                      return (
                        <li key={slug}>
                          <button
                            className={MENU_ITEM_BUTTON}
                            type="button"
                            disabled={
                              !hasImage ||
                              parkedShell ||
                              (toolName === undefined && command === undefined) ||
                              refusal !== null
                            }
                            title={refusal ?? undefined}
                            aria-describedby={
                              parkedShell ? 'image-menu-parked-reason' : refusal !== null ? reasonId : undefined
                            }
                            onClick={() => {
                              if (command !== undefined) handleAdjustmentCommand(command);
                              else if (toolName !== undefined) handleToolSelection(toolName);
                            }}
                            data-testid={`image-menu-adjustments-${slug}-button`}
                          >
                            {item.label}
                          </button>
                          {refusal !== null && (
                            <p
                              id={reasonId}
                              className="m-0 max-w-[260px] px-4 pb-1 text-[11px] leading-snug text-gray-600 dark:text-gray-300"
                              data-testid={`image-menu-adjustments-${slug}-reason`}
                            >
                              {refusal}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage || imageSizeRefusal !== null}
                  title={imageSizeRefusal ?? undefined}
                  aria-describedby={imageSizeRefusal !== null ? 'image-menu-image-size-reason' : undefined}
                  onClick={openImageSize}
                  data-testid="image-menu-image-size-button"
                >
                  Image Size…
                </button>
                {imageSizeRefusal !== null && (
                  <p
                    id="image-menu-image-size-reason"
                    className="m-0 max-w-[260px] break-words px-4 pb-1 text-[11px] leading-snug text-gray-600 dark:text-gray-300"
                    data-testid="image-menu-image-size-reason"
                  >
                    {imageSizeRefusal}
                  </p>
                )}
              </li>
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage || canvasSizeRefusal !== null}
                  title={canvasSizeRefusal ?? undefined}
                  aria-describedby={canvasSizeRefusal !== null ? 'image-menu-canvas-size-reason' : undefined}
                  onClick={openCanvasSize}
                  data-testid="image-menu-canvas-size-button"
                >
                  Canvas Size…
                </button>
                {canvasSizeRefusal !== null && (
                  <p
                    id="image-menu-canvas-size-reason"
                    className="m-0 max-w-[260px] px-4 pb-1 text-[11px] leading-snug text-gray-600 dark:text-gray-300"
                    data-testid="image-menu-canvas-size-reason"
                  >
                    {canvasSizeRefusal}
                  </p>
                )}
              </li>
            </ul>
          )}
          {imageSizeFor !== null && (
            <ImageSizeDialog
              currentSize={imageSize.currentSize}
              currentResolution={imageSize.currentResolution}
              refusalFor={imageSize.refusalFor}
              onApply={imageSize.applyImageSize}
              onClose={() => setImageSizeFor(null)}
            />
          )}
          {canvasSizeFor !== null && (
            <CanvasSizeDialog
              currentSize={canvasSize.currentSize}
              layers={canvasSize.layers}
              onApply={canvasSize.applyCanvasSize}
              onClose={() => setCanvasSizeFor(null)}
            />
          )}
        </li>
        <li className="relative" ref={selectMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('select')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'select'}
            data-testid="header-select-menu-button"
          >
            Select
          </button>
          {openMenu === 'select' && (
            <ul
              className="absolute left-0 top-full z-10 m-0 min-w-[160px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-select-menu"
            >
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage || selections.length === 0}
                  onClick={handleDeselect}
                  data-testid="select-menu-deselect-button"
                >
                  Deselect
                </button>
              </li>
            </ul>
          )}
        </li>
        {/* Adobe's `Filter` menu opens the Filter Gallery from `Filter ▸ Filter Gallery`
            (https://helpx.adobe.com/photoshop/desktop/effects-filters/get-started-with-filters/apply-filters-from-the-filter-gallery.html),
            and the filter categories follow it: Gaussian Blur is `Filter ▸ Blur ▸ Gaussian Blur…`
            (https://helpx.adobe.com/photoshop/desktop/effects-filters/blur-sharpen-filters/overview-of-adding-blur-to-images.html)
            and Unsharp Mask is `Filter ▸ Sharpen ▸ Unsharp Mask…`
            (https://helpx.adobe.com/photoshop/desktop/effects-filters/smart-filters/sharpen-images-with-unsharp-mask.html).
            Those two pages were read for PEWORK-246 by its coordinator in the built-in browser; the
            fetch tool is refused by that site (HTTP 403). `Filter ▸ Other ▸ High Pass…` is listed under
            "Other filters" in Adobe's filter effects reference, which gives no Radius range; see
            `FILTER_MENU`. `Filter ▸ Other ▸ Reduce Color Fringing…` is this app's own filter, not an Adobe
            command (ADR 0011 D9). Only
            commands that work end to end are offered, one category submenu each, from `FILTER_MENU`;
            the commands Adobe lists that are not built yet are not shown until each is verified. */}
        <li className="relative" ref={filterMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('filter')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'filter'}
            data-testid="header-filter-menu-button"
          >
            Filter
          </button>
          {openMenu === 'filter' && (
            <ul
              className="absolute left-0 top-full z-10 m-0 min-w-[160px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-filter-menu"
            >
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage || galleryRefusal !== null}
                  title={galleryRefusal ?? undefined}
                  aria-describedby={galleryRefusal !== null ? 'filter-menu-filter-gallery-reason' : undefined}
                  onClick={() => handleToolSelection('filter')}
                  data-testid="filter-menu-filter-gallery-button"
                >
                  Filter Gallery…
                </button>
                {galleryRefusal !== null && (
                  <p
                    id="filter-menu-filter-gallery-reason"
                    className="m-0 max-w-[260px] px-4 pb-1 text-[11px] leading-snug text-gray-600 dark:text-gray-300"
                    data-testid="filter-menu-filter-gallery-reason"
                  >
                    {galleryRefusal}
                  </p>
                )}
              </li>
              {FILTER_SUBMENUS.map(({ label, items }) => {
                const slug = slugifyToolLabel(label);
                const submenuId = `filter-${slug}`;
                return (
                  <li className="relative" key={submenuId}>
                    <button
                      className={MENU_ITEM_BUTTON}
                      type="button"
                      aria-haspopup="true"
                      aria-expanded={openSubmenu === submenuId}
                      onClick={() => toggleSubmenu(submenuId)}
                      data-testid={`filter-menu-${slug}-button`}
                    >
                      {label}
                    </button>
                    {openSubmenu === submenuId && (
                      <ul
                        className="absolute left-full top-0 z-20 m-0 min-w-[200px] list-none rounded border border-gray-300 bg-white py-2 shadow-lg dark:border-gray-600 dark:bg-gray-800"
                        data-testid={`filter-menu-${slug}`}
                      >
                        {items.map((type) => {
                          const definition = getFilterDefinition(type);
                          const itemSlug = slugifyToolLabel(definition.label);
                          const refusal = filterCommandRefusal(type);
                          const reasonId = `filter-menu-${itemSlug}-reason`;
                          return (
                            <li key={type}>
                              <button
                                className={`${MENU_ITEM_BUTTON} whitespace-nowrap`}
                                type="button"
                                disabled={!hasImage || refusal !== null}
                                title={refusal ?? undefined}
                                aria-describedby={refusal !== null ? reasonId : undefined}
                                onClick={() => openFilterDialog(type)}
                                data-testid={`filter-menu-${itemSlug}-button`}
                              >
                                {definition.menuPath.at(-1)}
                              </button>
                              {refusal !== null && (
                                <p
                                  id={reasonId}
                                  className="m-0 max-w-[260px] px-4 pb-1 text-[11px] leading-snug text-gray-600 dark:text-gray-300"
                                  data-testid={`filter-menu-${itemSlug}-reason`}
                                >
                                  {refusal}
                                </p>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {filterDialog !== null && (
            <FilterDialog key={filterDialog} type={filterDialog} onClose={() => setFilterDialog(null)} />
          )}
        </li>
        <li className="relative" ref={editMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('edit')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'edit'}
            data-testid="header-edit-menu-button"
          >
            Edit
          </button>
          {/* Adobe's `Edit` menu holds `Free Transform` at the top level rather than inside the
              `Transform` submenu, and the submenu is a separate command besides — the same Adobe
              page documents both (https://helpx.adobe.com/photoshop/desktop/crop-resize-transform/transform-manipulate-reshape/transformation-options-in-adobe-photoshop.html).
              So this host is one item and not a bag of tool switches. `blur`, `draw` and
              `text` used to live here; all three are Tools-panel tools, so a menu is the
              wrong surface for each of them and they stay in the rail.

              Only `Free Transform` ships. The rest of Adobe's submenu — `Scale`, `Rotate`,
              `Skew`, `Distort`, `Perspective`, `Warp`, `Rotate 180°`, `Rotate 90° Clockwise`,
              `Rotate 90° Counter Clockwise`, `Flip Horizontal`, `Flip Vertical` — needs each
              item to preset that tool's args AND repaint, and `HANDOFF.md` §167 records why
              that is not a one-liner. Nine items that all select the same tool and repaint
              nothing is the falsehood this host exists to prevent. */}
          {openMenu === 'edit' && (
            <ul
              className="absolute left-0 top-full z-10 m-0 min-w-[160px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-edit-menu"
            >
              {parkedShell && (
                <li
                  className="max-w-[220px] px-4 py-1 text-xs text-gray-600 dark:text-gray-400"
                  id="header-edit-parked-reason"
                >
                  {PARKED_SHELL_NEW_OPEN_REASON}
                </li>
              )}
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={parkedShell || !hasImage}
                  aria-describedby={parkedShell ? 'header-edit-parked-reason' : undefined}
                  onClick={handleFreeTransform}
                  data-testid="edit-menu-free-transform-button"
                >
                  Free Transform
                </button>
              </li>
            </ul>
          )}
        </li>
        <li className="relative" ref={viewMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('view')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'view'}
            data-testid="header-view-menu-button"
          >
            View
          </button>
          {openMenu === 'view' && (
            <ul
              className="absolute left-0 top-full z-10 m-0 min-w-[180px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-view-menu"
            >
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage}
                  onClick={() => handleZoomStep(1.25)}
                  data-testid="view-menu-zoom-in-button"
                >
                  Zoom In
                </button>
              </li>
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage}
                  onClick={() => handleZoomStep(0.8)}
                  data-testid="view-menu-zoom-out-button"
                >
                  Zoom Out
                </button>
              </li>
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage}
                  onClick={handleFitOnScreen}
                  data-testid="view-menu-fit-on-screen-button"
                >
                  Fit on Screen
                </button>
              </li>
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  disabled={!hasImage}
                  onClick={handleActualPixels}
                  data-testid="view-menu-100-percent-button"
                >
                  100%
                </button>
              </li>
            </ul>
          )}
        </li>
        {/* `Window`, because that is where Photoshop keeps the panel commands: "Select Window
            from the menu bar. Select the panel name to remove it from the workspace" and
            "Window > Workspace > Reset > Essentials (Default)". Only the reset is here, and
            only because a draggable layout that persists needs the documented way back —
            "Select Window > Workspace > Reset to restore the last arrangement you had before
            a panel went missing."
            (https://helpx.adobe.com/photoshop/desktop/get-started/learn-the-basics/move-panels.html) */}
        <li className="relative" ref={windowMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('window')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'window'}
            data-testid="header-window-menu-button"
          >
            Window
          </button>
          {openMenu === 'window' && (
            <ul
              className="absolute left-0 top-full z-10 m-0 min-w-[180px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-window-menu"
            >
              <li>
                <button
                  className={MENU_ITEM_BUTTON}
                  type="button"
                  onClick={handleResetWorkspace}
                  data-testid="window-menu-reset-workspace-button"
                >
                  Reset Workspace
                </button>
              </li>
            </ul>
          )}
        </li>
        <li className="relative" ref={helpMenuRef}>
          <button
            className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
            type="button"
            onClick={() => toggleMenu('help')}
            aria-haspopup="true"
            aria-expanded={openMenu === 'help'}
            data-testid="header-help-menu-button"
          >
            Help
          </button>
          {openMenu === 'help' && (
            <ul
              className="absolute right-0 top-full z-10 m-0 min-w-[200px] list-none rounded bg-white py-2 shadow-lg dark:bg-gray-800"
              data-testid="header-help-menu"
            >
              <li>
                <a className={`${MENU_ITEM_BUTTON} block`} href="/about.html" target="_blank" rel="noopener noreferrer">
                  About
                </a>
              </li>
              <li>
                <a
                  className={`${MENU_ITEM_BUTTON} block`}
                  href="/ourTeam.html"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Our team
                </a>
              </li>
              <li>
                <a
                  className={`${MENU_ITEM_BUTTON} block`}
                  href="/termsAndConditions.html"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Terms and conditions
                </a>
              </li>
            </ul>
          )}
        </li>
      </ul>
      <div className="ml-auto flex items-center gap-4">
        <button
          className="bg-transparent px-2 py-1 text-white opacity-75 hover:opacity-100"
          type="button"
          onClick={toggleTheme}
          aria-label="Toggle theme"
          data-testid="theme-toggle-button"
        >
          {theme === 'light' ? (
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" fill="currentColor" viewBox="0 0 16 16">
              <path d="M6 .278a.77.77 0 0 1 .08.858 7.2 7.2 0 0 0-.878 3.46c0 4.021 3.278 7.277 7.318 7.277q.792-.001 1.533-.16a.79.79 0 0 1 .81.316.73.73 0 0 1-.031.893A8.35 8.35 0 0 1 8.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.75.75 0 0 1 6 .278" />
            </svg>
          ) : (
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" fill="currentColor" viewBox="0 0 16 16">
              <path d="M8 11a3 3 0 1 1 0-6 3 3 0 0 1 0 6m0 1a4 4 0 1 0 0-8 4 4 0 0 0 0 8M8 0a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 0m0 13a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 13m8-5a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2a.5.5 0 0 1 .5.5M3 8a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2A.5.5 0 0 1 3 8m10.657-5.657a.5.5 0 0 1 0 .707l-1.414 1.415a.5.5 0 1 1-.707-.708l1.414-1.414a.5.5 0 0 1 .707 0m-9.193 9.193a.5.5 0 0 1 0 .707L3.05 13.657a.5.5 0 0 1-.707-.707l1.414-1.414a.5.5 0 0 1 .707 0m9.193 2.121a.5.5 0 0 1-.707 0l-1.414-1.414a.5.5 0 0 1 .707-.707l1.414 1.414a.5.5 0 0 1 0 .707M4.464 4.465a.5.5 0 0 1-.707 0L2.343 3.05a.5.5 0 1 1 .707-.707l1.414 1.414a.5.5 0 0 1 0 .708" />
            </svg>
          )}
        </button>
        <HistoryControls />

        {/* Tablet only. `lg:hidden` hides it from 1024px up, and the header itself is
            `max-md:hidden`, so the button is visible in exactly the tablet band and at no
            other width — desktop keeps no trace of it, including no extra grid area, no
            state and no layout shift when the window crosses 1024px. */}
        {isRightPanelCollapsible && (
          <button
            type="button"
            onClick={toggleRightPanel}
            aria-expanded={isRightPanelOpen}
            aria-controls="right-panel"
            aria-label={isRightPanelOpen ? 'Hide layers panel' : 'Show layers panel'}
            title={isRightPanelOpen ? 'Hide layers panel' : 'Show layers panel'}
            className="ml-2 rounded p-1 text-white/75 transition-colors hover:bg-white/10 hover:text-white focus:outline-none focus:ring-2 focus:ring-blue-400 lg:hidden"
            data-testid="right-panel-toggle"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="20"
              height="20"
              fill="currentColor"
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path d="M2 2.5A2.5 2.5 0 0 1 4.5 0h8A2.5 2.5 0 0 1 15 2.5v11a2.5 2.5 0 0 1-2.5 2.5h-8A2.5 2.5 0 0 1 2 13.5zm10.5-1h-9a1.5 1.5 0 0 0-1.5 1.5v10A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V3A1.5 1.5 0 0 0 13.5 1.5" />
            </svg>
          </button>
        )}
      </div>
    </header>
  );
};

export default DesktopHeader;
