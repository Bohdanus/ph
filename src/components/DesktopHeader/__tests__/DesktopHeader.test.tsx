import { createOpenDecodeLane } from '../../../contexts/open-decode-lane.ts';
import { openPhysicalScope } from '../../../contexts/open-physical-scope.ts';
import { documentRequestCount } from '../../../hooks/document-requests.ts';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DesktopHeader from '../DesktopHeader.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { createMockLayer, createMockLayers } from '../../../__tests__/fixtures/layer.ts';
import { setViewportWidth } from '../../../test/setup.ts';
import type { ToolArgs, ToolName } from '../../../contexts/tool-types.ts';
import { DEFAULT_VIEW_STATE, type ViewState } from '../../../contexts/view-state.ts';
import {
  SECOND_PHOTO_UNAVAILABLE_REASON,
  SecondPhotoOpenContext,
  type SecondPhotoOpenContextValue,
} from '../../../contexts/second-photo-open-context.ts';

const committedLayers = createMockLayers(1);

const storeState = vi.hoisted(() => ({
  canvasRef: { current: null as HTMLCanvasElement | null },
  currentArgs: { current: { toolName: 'draw' } as ToolArgs },
  // A REF, like `currentArgs`, because `UnsavedChangesProvider` reads
  // `previewLayers.current` for an in-flight tool transaction. Without it the provider
  // throws `Cannot convert undefined or null to object` on `Object.keys`.
  previewLayers: { current: {} as Record<string, unknown> },
  isWorkspaceShell: () => false,
  fileName: 'test.png',
  history: [] as unknown[],
  hasUnsavedChanges: false,
  totalSize: { width: 800, height: 600 },
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  hasImage: true,
  selections: [] as Array<{ id: string }>,
  toolName: 'draw' as ToolName,
  viewState: {
    panX: 0,
    panY: 0,
    zoom: 1,
    fitScaleCompensation: 1,
    rotation: 0,
    fitToScreen: true,
    scrubbyZoomEnabled: true,
    showPixelGrid: true,
  } as ViewState,
  setViewState: vi.fn(),
  layers: {} as Record<string, unknown>,
  activeLayerId: null as string | null,
}));

const dispatch = vi.hoisted(() => vi.fn());

const history = vi.hoisted(() => ({
  canUndo: vi.fn(() => false),
  undo: vi.fn(),
  canRedo: vi.fn(() => false),
  redo: vi.fn(),
}));

const app = vi.hoisted(() => ({
  goToTool: vi.fn(),
  setBlankImage: vi.fn(),
  setImageFromUpload: vi.fn(),
  handleImageSave: vi.fn(),
}));

// The import revision `documentImportRevision()` reports; a test moves it to model a replacement that began meanwhile.
const importRevision = vi.hoisted(() => ({ current: 0 }));

// The one open custody (PEWORK-1642): a test makes it `busy`, and counts the holds a command gave back.
const custody = vi.hoisted(() => ({
  busy: false,
  released: 0,
  retired: false,
  /** When a test sets a real lane, the hold is that lane's own (teardown, remount and replacement are then the real ones). */
  lane: null as null | { reserve: () => unknown },
}));
const reserveOpen = vi.hoisted(
  () => () =>
    custody.lane
      ? (custody.lane.reserve() as { isLive: () => boolean; release: () => void } | null)
      : custody.busy
        ? null
        : {
            // A test retires the hold (its lane was torn down and another command may hold the custody) by setting `retired`.
            isLive: () => !custody.retired,
            release: () => {
              custody.released += 1;
            },
          }
);

const file = vi.hoisted(() => ({
  openNewImageDialog: vi.fn(),
  openLoadImageDialog: vi.fn(),
  openSaveImageDialog: vi.fn(),
  reserveOpen,
}));

const layers = vi.hoisted(() => ({
  commitDirtyTool: vi.fn(),
}));

const invertActiveLayer = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const invert = vi.hoisted(() => ({ refusal: null as { code: string; message: string } | null }));

const canvasSize = vi.hoisted(() => ({
  documentId: 'first-document',
  currentSize: { width: 800, height: 600 },
  refusal: null as string | null,
  applyCanvasSize: vi.fn(() => true),
}));

const imageSize = vi.hoisted(() => ({
  documentId: 'first-document',
  currentSize: { width: 800, height: 600 },
  refusal: null as string | null,
  currentResolution: 300,
  refusalFor: vi.fn(() => null),
  applyImageSize: vi.fn(() => null),
}));

const selectionHistory = vi.hoisted(() => ({ clearSelections: vi.fn() }));

const themeState = vi.hoisted(() => ({ theme: 'light' as 'light' | 'dark', toggleTheme: vi.fn() }));

const visibilityFlags = vi.hoisted(() => ({ experimentalTools: false, toolsMenu: false }));
vi.mock('../../../tools/tool-visibility.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/tool-visibility.ts')>();
  return {
    ...actual,
    toolVisibilityFlags: visibilityFlags,
    isToolVisible: (name: Parameters<typeof actual.isToolVisible>[0]) => actual.isToolVisible(name, visibilityFlags),
  };
});
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => ({ patchToolArgs: vi.fn() }) }));
// `getCurrentState`: an Open's approval (PEWORK-601) re-reads the store after the decode.
vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ ...storeState, getCurrentState: () => storeState }, dispatch],
}));
vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => app,
  documentImportRevision: () => importRevision.current,
}));
vi.mock('../../../contexts/useFile.tsx', () => ({ useFile: () => file }));
vi.mock('../../../contexts/useHistory.ts', () => ({ useHistory: () => history }));
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => layers }));
vi.mock('../../../contexts/useSelectionHistory.ts', () => ({ useSelectionHistory: () => selectionHistory }));
vi.mock('../../../hooks/useInvertLayer.ts', () => ({
  useInvertLayer: () => ({ invertActiveLayer, refusal: invert.refusal }),
}));
vi.mock('../../../hooks/useCanvasSize.ts', () => ({ useCanvasSize: () => canvasSize }));
vi.mock('../../../hooks/useImageSize.ts', () => ({ useImageSize: () => imageSize }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 2 }));
// The dialog's own behaviour is `FilterDialog.test.tsx`'s and `useFilterDialog.store.test.tsx`'s;
// here it is only what the menu opens and closes.
vi.mock('../../FilterDialog/FilterDialog.tsx', () => ({
  default: ({ type, onClose }: { type: string; onClose: () => void }) => (
    <div data-testid="filter-dialog-stub" data-type={type}>
      <button type="button" onClick={onClose}>
        close stub
      </button>
    </div>
  ),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 0.25 }));
/** The GPU lifecycle the menu reads (PEWORK-1027); `probe` records whether it asked to settle `unknown`. */
const gpu = vi.hoisted(() => ({
  state: { state: 'available', reason: null } as { state: string; reason: string | null },
  probes: [] as boolean[],
}));
vi.mock('../../../hooks/useGpuState.ts', () => ({
  useGpuState: (probe = false) => {
    gpu.probes.push(probe);
    return gpu.state;
  },
}));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => themeState,
}));

const NEW_CONFIRM_MESSAGE = 'Discard unsaved changes and start a new image?';
const OPEN_CONFIRM_MESSAGE = 'Discard unsaved changes and open another file?';

const defaultStore = {
  canvasRef: { current: null as HTMLCanvasElement | null },
  currentArgs: { current: { toolName: 'draw' } as ToolArgs },
  previewLayers: { current: {} as Record<string, unknown> },
  isWorkspaceShell: () => false,
  fileName: 'test.png',
  hasUnsavedChanges: false,
  totalSize: { width: 800, height: 600 },
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  hasImage: true,
  selections: [] as Array<{ id: string }>,
  toolName: 'draw' as ToolName,
  viewState: {
    panX: 0,
    panY: 0,
    zoom: 1,
    fitScaleCompensation: 1,
    rotation: 0,
    fitToScreen: true,
    scrubbyZoomEnabled: true,
    showPixelGrid: true,
  },
  setViewState: vi.fn(),
};

/**
 * The real `UnsavedChangesProvider`, not a mock of it: the guard under test is the one the
 * provider owns, and it reads the same mocked `useStore` this file already installs.
 */
function renderHeader(
  secondPhoto: SecondPhotoOpenContextValue = {
    enabled: false,
    available: false,
    busy: false,
    unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON,
    openPicker: vi.fn(),
    newPhoto: vi.fn(),
  }
) {
  return render(
    <SecondPhotoOpenContext.Provider value={secondPhoto}>
      <UnsavedChangesProvider>
        <DesktopHeader />
      </UnsavedChangesProvider>
    </SecondPhotoOpenContext.Provider>
  );
}

function openMenu(name: 'File' | 'Tools' | 'Image' | 'Select' | 'Edit' | 'View') {
  fireEvent.click(screen.getByRole('button', { name }));
}

describe('Add Photo', () => {
  it.each([
    ['another add is running', true, true],
    ['there is no photo to add to', false, false],
  ])('disables Add Photo while %s', (_when, busy, hasImage) => {
    storeState.hasImage = hasImage;
    try {
      renderHeader({
        enabled: true,
        available: true,
        busy,
        unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON,
        openPicker: vi.fn(),
        newPhoto: vi.fn(),
      });
      openMenu('File');
      expect(screen.getByTestId('header-file-add-photo-button')).toBeDisabled();
    } finally {
      storeState.hasImage = true;
    }
  });

  it('hides Add Photo when the default-off feature flag is disabled', () => {
    renderHeader();
    openMenu('File');

    expect(screen.queryByTestId('header-file-add-photo-button')).not.toBeInTheDocument();
  });

  it('shows Add Photo as unavailable when the flag is on but admission is not installed', () => {
    renderHeader({
      enabled: true,
      available: false,
      busy: false,
      unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON,
      openPicker: vi.fn(),
      newPhoto: vi.fn(),
    });
    openMenu('File');

    const addPhoto = screen.getByTestId('header-file-add-photo-button');
    expect(addPhoto).toBeDisabled();
    expect(addPhoto).toHaveAttribute('title', SECOND_PHOTO_UNAVAILABLE_REASON);
  });
});

describe('File > New and Open in the multi-photo editor (PEWORK-1774)', () => {
  const multiPhoto = () => ({
    enabled: true,
    available: true,
    busy: false,
    unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON,
    openPicker: vi.fn(),
    newPhoto: vi.fn(),
  });

  it.each([
    ['New', 'header-file-new-button', 'newPhoto', NEW_CONFIRM_MESSAGE],
    ['Open', 'header-file-open-button', 'openPicker', OPEN_CONFIRM_MESSAGE],
  ] as const)('%s adds a tab beside an unsaved photo, asking nothing', async (_name, testId, command, question) => {
    storeState.hasUnsavedChanges = true;
    const secondPhoto = multiPhoto();
    renderHeader(secondPhoto);
    openMenu('File');
    await act(async () => {
      fireEvent.click(screen.getByTestId(testId));
    });

    expect(secondPhoto[command]).toHaveBeenCalledOnce();
    expect(screen.queryByText(question)).not.toBeInTheDocument();
    expect(file.openNewImageDialog).not.toHaveBeenCalled();
    expect(file.openLoadImageDialog).not.toHaveBeenCalled();
  });

  it.each([
    ['New', 'header-file-new-button'],
    ['Open', 'header-file-open-button'],
  ] as const)('%s leaves no empty tab behind an untitled canvas nothing was done to', async (_name, testId) => {
    const { fileName } = storeState;
    storeState.fileName = '';
    storeState.hasUnsavedChanges = false;
    try {
      const secondPhoto = multiPhoto();
      renderHeader(secondPhoto);
      openMenu('File');
      await act(async () => {
        fireEvent.click(screen.getByTestId(testId));
      });

      expect(secondPhoto.newPhoto).not.toHaveBeenCalled();
      expect(secondPhoto.openPicker).not.toHaveBeenCalled();
    } finally {
      storeState.fileName = fileName;
    }
  });

  it('New keeps a named photo that has no unsaved change', async () => {
    storeState.hasUnsavedChanges = false;
    const secondPhoto = multiPhoto();
    renderHeader(secondPhoto);
    openMenu('File');
    await act(async () => {
      fireEvent.click(screen.getByTestId('header-file-new-button'));
    });

    expect(secondPhoto.newPhoto).toHaveBeenCalledTimes(1);
  });

  it('New keeps an untitled, saved canvas that has an edit not yet committed', async () => {
    const { fileName } = storeState;
    storeState.fileName = '';
    storeState.hasUnsavedChanges = false;
    storeState.previewLayers.current = { preview: {} };
    try {
      const secondPhoto = multiPhoto();
      renderHeader(secondPhoto);
      openMenu('File');
      await act(async () => {
        fireEvent.click(screen.getByTestId('header-file-new-button'));
      });

      expect(secondPhoto.newPhoto).toHaveBeenCalledTimes(1);
    } finally {
      storeState.fileName = fileName;
      storeState.previewLayers.current = {};
    }
  });

  it.each([
    ['New', 'header-file-new-button', NEW_CONFIRM_MESSAGE],
    ['Open', 'header-file-open-button', OPEN_CONFIRM_MESSAGE],
  ] as const)('%s still asks before replacing when tabs are not switched on', async (_name, testId, question) => {
    storeState.hasUnsavedChanges = true;
    const secondPhoto = { ...multiPhoto(), enabled: false, available: false };
    renderHeader(secondPhoto);
    openMenu('File');
    await act(async () => {
      fireEvent.click(screen.getByTestId(testId));
    });

    expect(screen.getByText(question)).toBeInTheDocument();
    expect(secondPhoto.newPhoto).not.toHaveBeenCalled();
    expect(secondPhoto.openPicker).not.toHaveBeenCalled();
  });
});

/**
 * `Image ▸ Adjustments` is a two-level menu, so reaching an item needs the host opened and
 * then the submenu parent clicked. There is no hover affordance on purpose — a hover-only
 * submenu is unreachable by keyboard — so a spec that skips the second click is asserting
 * against a menu that does not exist.
 */
function openAdjustments() {
  openMenu('Image');
  fireEvent.click(screen.getByTestId('image-menu-adjustments-button'));
}

function pathDataOf(accessibleName: string) {
  const button = screen.getByRole('button', { name: accessibleName });
  return button.querySelector('path')?.getAttribute('d');
}

async function clickFileMenuItem(testId: string) {
  openMenu('File');
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
}

/**
 * Click a File menu item and read the prompt the guard raises, if it raises one.
 *
 * The handler is async: `confirmDiscard` resolves straight through when there is nothing to
 * discard, and renders the dialog on a `setState` when there is. `findBy*` rather than
 * `getByTestId` because a prompt on a clean document would not be there yet.
 *
 * The copy is then asserted with `toHaveAccessibleDescription`, not a testid: the prompt
 * `<p>` carries `id="confirm-dialog-message"` and no `data-testid`, and the dialog's
 * `aria-describedby` already points at it. That reads the accessibility wiring as well as
 * the string, and keeps working if the testid is added later.
 */
async function openDiscardPrompt(testId: string) {
  await clickFileMenuItem(testId);
  return screen.findByTestId('confirm-dialog');
}

/** Answer "Discard". The picker that follows is the thing under test, not the dialog. */
async function acceptDiscard() {
  fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
  await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
}

/**
 * Answer "Cancel", then drain the microtasks the awaiting handler still owes.
 *
 * The second half is the load-bearing one: `answer(false)` resolves the guard's promise on
 * its way out of the click, and the `await` in the handler resumes a microtask later. A
 * test that asserted `expect(openNewImageDialog).not.toHaveBeenCalled()` without it would
 * be asserting before the code under test had finished deciding, and a regression that
 * opened the picker anyway could pass.
 */
async function declineDiscard() {
  fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
  await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  importRevision.current = 0;
  custody.busy = false;
  custody.released = 0;
  custody.retired = false;
  custody.lane = null;
  invert.refusal = null;
  storeState.canvasRef = { current: null };
  storeState.currentArgs = { current: { toolName: 'draw' } as ToolArgs };
  storeState.previewLayers = { current: {} };
  storeState.fileName = 'test.png';
  storeState.hasUnsavedChanges = false;
  storeState.hasImage = true;
  storeState.selections = [];
  storeState.toolName = 'draw';
  storeState.totalSize = { width: 800, height: 600 };
  storeState.documentFrame = { x: 0, y: 0, width: 800, height: 600 };
  storeState.viewState = { ...DEFAULT_VIEW_STATE };
  storeState.layers = {};
  storeState.activeLayerId = null;
  history.canUndo.mockReturnValue(false);
  history.canRedo.mockReturnValue(false);
  layers.commitDirtyTool.mockReturnValue(committedLayers);
  themeState.theme = 'light';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.assign(storeState, { ...defaultStore });
  themeState.theme = 'light';
});

const HEADER_MENU_RENDER_TIMEOUT_MS = 10_000;

function itWithHeaderMenuRenderTimeout(name: string, run: () => void): void {
  it(name, run, HEADER_MENU_RENDER_TIMEOUT_MS);
}

describe('DesktopHeader', () => {
  it('uses the bundled Lightshopy logo with a stable accessible name and header footprint', () => {
    renderHeader();

    const logo = screen.getByRole('img', { name: 'Lightshopy logo' });
    expect(logo).toHaveAttribute('src', expect.stringContaining('lightshopy-logo.svg'));
    expect(logo).toHaveClass('h-8', 'w-16', 'shrink-0', 'object-contain');
  });
  itWithHeaderMenuRenderTimeout('renders the File, Image, Select, Edit, View and Window menu buttons', () => {
    renderHeader();

    expect(screen.getByRole('button', { name: 'File' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Image' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Window' })).toBeInTheDocument();
  });

  it('opens View with Zoom In, Zoom Out, Fit on Screen and 100% commands', () => {
    renderHeader();

    openMenu('View');

    expect(screen.getByTestId('view-menu-zoom-in-button')).toBeInTheDocument();
    expect(screen.getByTestId('view-menu-zoom-out-button')).toBeInTheDocument();
    expect(screen.getByTestId('view-menu-fit-on-screen-button')).toBeInTheDocument();
    expect(screen.getByTestId('view-menu-100-percent-button')).toBeInTheDocument();
  });

  it('applies the existing zoom-step behavior and closes the menu', () => {
    renderHeader();

    openMenu('View');
    fireEvent.click(screen.getByTestId('view-menu-zoom-in-button'));
    expect(storeState.setViewState).toHaveBeenLastCalledWith({ zoom: 1.25 });
    expect(screen.queryByTestId('header-view-menu')).toBeNull();

    openMenu('View');
    fireEvent.click(screen.getByTestId('view-menu-zoom-out-button'));
    expect(storeState.setViewState).toHaveBeenLastCalledWith({ zoom: 0.8 });
    expect(screen.queryByTestId('header-view-menu')).toBeNull();
  });

  it('resets the view to Fit on Screen and closes the menu', () => {
    renderHeader();

    openMenu('View');
    fireEvent.click(screen.getByTestId('view-menu-fit-on-screen-button'));

    expect(storeState.setViewState).toHaveBeenCalledWith(DEFAULT_VIEW_STATE);
    expect(screen.queryByTestId('header-view-menu')).toBeNull();
  });

  it('sets 100% magnification with DPR-aware scale and resets pan and rotation', () => {
    renderHeader();

    openMenu('View');
    fireEvent.click(screen.getByTestId('view-menu-100-percent-button'));

    expect(storeState.setViewState).toHaveBeenCalledWith({
      panX: 0,
      panY: 0,
      zoom: 2,
      fitScaleCompensation: 1,
      rotation: 0,
      minimumZoomOverride: undefined,
    });
    expect(screen.queryByTestId('header-view-menu')).toBeNull();
  });

  it('hides the Tools menu by default and restores it when enabled', () => {
    const initial = renderHeader();
    expect(screen.queryByTestId('header-tools-menu-button')).toBeNull();
    initial.unmount();
    visibilityFlags.toolsMenu = true;
    try {
      renderHeader();
      fireEvent.click(screen.getByTestId('header-tools-menu-button'));
      expect(screen.getByTestId('tools-menu-brush-button')).toBeInTheDocument();
      expect(screen.queryByTestId('tools-menu-pen-button')).toBeNull();
      fireEvent.click(screen.getByTestId('tools-menu-ellipse-button'));
      expect(app.goToTool).toHaveBeenCalledWith('shape');
      expect(screen.queryByTestId('header-tools-menu')).toBeNull();
      visibilityFlags.experimentalTools = true;
      fireEvent.click(screen.getByTestId('header-tools-menu-button'));
      expect(screen.getAllByTestId('tools-menu-smudge-button')).toHaveLength(1);
      expect(screen.getByTestId('tools-menu-pen-button')).toBeInTheDocument();
    } finally {
      visibilityFlags.toolsMenu = false;
      visibilityFlags.experimentalTools = false;
    }
  });

  it('toggles the file menu open and closed', () => {
    renderHeader();

    const fileButton = screen.getByRole('button', { name: 'File' });

    fireEvent.click(fileButton);
    expect(screen.getByTestId('header-file-new-button')).toBeInTheDocument();

    fireEvent.click(fileButton);
    expect(screen.queryByTestId('header-file-new-button')).toBeNull();
  });

  it('toggles the edit menu open and closed', () => {
    renderHeader();

    const editButton = screen.getByRole('button', { name: 'Edit' });

    fireEvent.click(editButton);
    expect(screen.getByTestId('edit-menu-free-transform-button')).toBeInTheDocument();

    fireEvent.click(editButton);
    expect(screen.queryByTestId('edit-menu-free-transform-button')).toBeNull();
  });

  it('goes to the correct tool when the Image menu adjustment is clicked', () => {
    renderHeader();

    openAdjustments();
    fireEvent.click(screen.getByTestId('image-menu-adjustments-desaturate-button'));
    expect(app.goToTool).toHaveBeenCalledWith('color');

    vi.clearAllMocks();

    openAdjustments();
    fireEvent.click(screen.getByTestId('image-menu-adjustments-brightness-contrast-button'));
    expect(app.goToTool).toHaveBeenCalledWith('levels');
  });

  it('applies Invert on click without selecting a tool, and closes the menu', () => {
    renderHeader();

    openAdjustments();
    fireEvent.click(screen.getByTestId('image-menu-adjustments-invert-button'));

    expect(invertActiveLayer).toHaveBeenCalledTimes(1);
    expect(app.goToTool).not.toHaveBeenCalled();
    expect(screen.queryByTestId('image-menu-adjustments')).toBeNull();
  });

  it('disables Invert and names the reason when the active layer is refused', () => {
    const message = 'Invert cannot change a locked layer. Unlock it in the Layers panel first.';
    invert.refusal = { code: 'locked', message };
    renderHeader();

    openAdjustments();
    const item = screen.getByTestId('image-menu-adjustments-invert-button');
    expect(item).toBeDisabled();
    expect(item).toHaveAttribute('title', message);
    const reason = screen.getByTestId('image-menu-adjustments-invert-reason');
    expect(reason).toHaveTextContent(message);
    expect(item).toHaveAttribute('aria-describedby', reason.id);

    fireEvent.click(item);
    expect(invertActiveLayer).not.toHaveBeenCalled();
  });

  it('offers Invert with no reason when the active layer can be inverted', () => {
    renderHeader();

    openAdjustments();
    const item = screen.getByTestId('image-menu-adjustments-invert-button');
    expect(item).not.toBeDisabled();
    expect(item).not.toHaveAttribute('title');
    expect(screen.queryByTestId('image-menu-adjustments-invert-reason')).toBeNull();
  });

  it('toggles the Adjustments submenu open and closed on its own button', () => {
    renderHeader();

    openMenu('Image');
    expect(screen.queryByTestId('image-menu-adjustments')).toBeNull();

    const submenuButton = screen.getByTestId('image-menu-adjustments-button');
    expect(submenuButton).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(submenuButton);
    expect(screen.getByTestId('image-menu-adjustments')).toBeInTheDocument();
    expect(submenuButton).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(submenuButton);
    expect(screen.queryByTestId('image-menu-adjustments')).toBeNull();
  });

  describe('Filter ▸ Blur ▸ Gaussian Blur…', () => {
    const paintedLayer = (overrides = {}) =>
      createMockLayer({ id: 'a', bitmap: {} as ImageBitmap, ...overrides }) as unknown as Record<string, unknown>;

    beforeEach(() => {
      storeState.layers = { a: paintedLayer() };
      storeState.activeLayerId = 'a';
      gpu.state = { state: 'available', reason: null };
      gpu.probes = [];
    });
    afterEach(() => act(() => setViewportWidth(1024)));

    function openBlur() {
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      fireEvent.click(screen.getByTestId('filter-menu-blur-button'));
    }

    it('follows Filter Gallery… with the Blur, Noise, Sharpen and Other submenus, Blur holding Gaussian Blur… and Surface Blur…', () => {
      renderHeader();
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      const menu = screen.getByTestId('header-filter-menu');
      expect(
        within(menu)
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toEqual(['Filter Gallery…', 'Blur', 'Noise', 'Sharpen', 'Other']);

      const blur = screen.getByTestId('filter-menu-blur-button');
      expect(blur).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(blur);
      expect(blur).toHaveAttribute('aria-expanded', 'true');
      expect(
        within(screen.getByTestId('filter-menu-blur'))
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toEqual(['Gaussian Blur…', 'Surface Blur…']);

      fireEvent.click(screen.getByTestId('filter-menu-noise-button'));
      expect(
        within(screen.getByTestId('filter-menu-noise'))
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toEqual(['Median…', 'Dust & Scratches…']);
    });

    it('opens the Gaussian Blur dialog, closes the menu, and closes the dialog when it ends', () => {
      renderHeader();
      openBlur();
      const item = screen.getByTestId('filter-menu-gaussian-blur-button');
      expect(item).not.toBeDisabled();
      expect(screen.queryByTestId('filter-menu-gaussian-blur-reason')).toBeNull();

      fireEvent.click(item);

      expect(screen.getByTestId('filter-dialog-stub')).toHaveAttribute('data-type', 'blur.gaussian');
      expect(screen.queryByTestId('header-filter-menu')).toBeNull();
      expect(app.goToTool, 'a filter command is not a tool switch').not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'close stub' }));
      expect(screen.queryByTestId('filter-dialog-stub')).toBeNull();
    });

    it.each([
      ['locked', { locked: true }, 'Gaussian Blur cannot change a locked layer. Unlock it in the Layers panel first.'],
      ['empty', { bitmap: null }, 'Gaussian Blur cannot run: this layer has no pixels.'],
    ] as const)('is disabled with its reason on a %s layer', (_label, overrides, message) => {
      storeState.layers = { a: paintedLayer(overrides) };
      renderHeader();
      openBlur();

      const item = screen.getByTestId('filter-menu-gaussian-blur-button');
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title', message);
      const reason = screen.getByTestId('filter-menu-gaussian-blur-reason');
      expect(reason).toHaveTextContent(message);
      expect(item).toHaveAttribute('aria-describedby', reason.id);
      fireEvent.click(item);
      expect(screen.queryByTestId('filter-dialog-stub')).toBeNull();
    });

    // PEWORK-1027: no usable GPU disables the GPU filters, with the reason; the sliced ones stay.
    it.each([
      [
        'no-webgl2',
        'Gaussian Blur needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.',
      ],
      [
        'context-lost',
        'Gaussian Blur needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.',
      ],
    ])('is disabled with its reason when the GPU is blocked (%s); Surface Blur is not', (reason, message) => {
      gpu.state = { state: 'blocked', reason };
      renderHeader();
      openBlur();
      const item = screen.getByTestId('filter-menu-gaussian-blur-button');
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title', message);
      expect(screen.getByTestId('filter-menu-gaussian-blur-reason')).toHaveTextContent(message);
      expect(screen.getByTestId('filter-menu-surface-blur-button')).not.toBeDisabled();
      fireEvent.click(screen.getByTestId('filter-menu-noise-button'));
      expect(screen.getByTestId('filter-menu-median-button')).not.toBeDisabled();
      expect(screen.getByTestId('filter-menu-dust-scratches-button')).not.toBeDisabled();
      fireEvent.click(screen.getByTestId('filter-menu-sharpen-button'));
      expect(screen.getByTestId('filter-menu-unsharp-mask-button')).toBeDisabled();
      fireEvent.click(screen.getByTestId('filter-menu-other-button'));
      expect(screen.getByTestId('filter-menu-high-pass-button')).toBeDisabled();
      expect(screen.getByTestId('filter-menu-reduce-color-fringing-button')).toBeDisabled();
    });

    // PEWORK-1039 (DF-5): Reduce Color Fringing has no CPU path; a blocked GPU disables it with its own sentence.
    it.each([
      [
        'no-webgl2',
        'Reduce Color Fringing needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.',
      ],
      [
        'context-lost',
        'Reduce Color Fringing needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.',
      ],
      [
        'compile',
        'Reduce Color Fringing needs the GPU, and the GPU could not be set up for filters in this session. Reload the page to try again. Nothing was changed.',
      ],
    ])('Reduce Color Fringing… is disabled with its reason when the GPU is blocked (%s)', (reason, message) => {
      gpu.state = { state: 'blocked', reason };
      renderHeader();
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      fireEvent.click(screen.getByTestId('filter-menu-other-button'));
      const item = screen.getByTestId('filter-menu-reduce-color-fringing-button');
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title', message);
      const reasonNode = screen.getByTestId('filter-menu-reduce-color-fringing-reason');
      expect(reasonNode).toHaveTextContent(message);
      expect(item).toHaveAttribute('aria-describedby', reasonNode.id);
      fireEvent.click(item);
      expect(screen.queryByTestId('filter-dialog-stub')).toBeNull();
    });

    it.each(['unknown', 'lost', 'restoring'])('stays offered while the GPU is %s: the dialog asks again', (state) => {
      gpu.state = { state, reason: state === 'unknown' ? null : 'context-lost' };
      renderHeader();
      openBlur();
      expect(screen.getByTestId('filter-menu-gaussian-blur-button')).not.toBeDisabled();
    });

    // PEWORK-1036: every Gallery entry is a GPU form, so Filter Gallery… follows the lifecycle as Gaussian Blur does.
    it.each([
      [
        'no-webgl2',
        'Filter Gallery needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.',
      ],
      [
        'context-lost',
        'Filter Gallery needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.',
      ],
      [
        'gl-error',
        'Filter Gallery needs the GPU, and the GPU could not be set up for filters in this session. Reload the page to try again. Nothing was changed.',
      ],
    ])('Filter Gallery… is disabled with its reason when the GPU is blocked (%s)', (reason, message) => {
      gpu.state = { state: 'blocked', reason };
      renderHeader();
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      const item = screen.getByTestId('filter-menu-filter-gallery-button');
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title', message);
      const shown = screen.getByTestId('filter-menu-filter-gallery-reason');
      expect(shown).toHaveTextContent(message);
      expect(item).toHaveAttribute('aria-describedby', shown.id);
      fireEvent.click(item);
      expect(app.goToTool).not.toHaveBeenCalled();
      // The same state the Gaussian item is in.
      fireEvent.click(screen.getByTestId('filter-menu-blur-button'));
      expect(screen.getByTestId('filter-menu-gaussian-blur-button')).toBeDisabled();
    });

    it.each(['unknown', 'available', 'lost', 'restoring'])(
      'Filter Gallery… stays offered, with no reason, while the GPU is %s, as Gaussian Blur does',
      (state) => {
        gpu.state = { state, reason: state === 'lost' || state === 'restoring' ? 'context-lost' : null };
        renderHeader();
        fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
        const item = screen.getByTestId('filter-menu-filter-gallery-button');
        expect(item).not.toBeDisabled();
        expect(item).not.toHaveAttribute('title');
        expect(item).not.toHaveAttribute('aria-describedby');
        expect(screen.queryByTestId('filter-menu-filter-gallery-reason')).toBeNull();
        fireEvent.click(screen.getByTestId('filter-menu-blur-button'));
        expect(screen.getByTestId('filter-menu-gaussian-blur-button')).not.toBeDisabled();
        fireEvent.click(item);
        expect(app.goToTool).toHaveBeenCalled();
      }
    );

    it('Filter Gallery… with no image is disabled without a reason, even with the GPU blocked', () => {
      storeState.hasImage = false;
      gpu.state = { state: 'blocked', reason: 'no-webgl2' };
      renderHeader();
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      expect(screen.getByTestId('filter-menu-filter-gallery-button')).toBeDisabled();
      expect(screen.queryByTestId('filter-menu-filter-gallery-reason')).toBeNull();
    });

    it('asks the GPU lifecycle to settle only while the Filter menu is open', () => {
      renderHeader();
      expect(gpu.probes.at(-1)).toBe(false);
      openBlur();
      expect(gpu.probes.at(-1)).toBe(true);
    });

    it('with no image open, the Filter menu creates no GPU context', () => {
      storeState.hasImage = false;
      renderHeader();
      openBlur();
      expect(gpu.probes).not.toContain(true);
    });

    it('is enabled on a 24 megapixel layer taken whole', () => {
      storeState.layers = { a: paintedLayer({ pos: { x: 0, y: 0, width: 6000, height: 4000 } }) };
      renderHeader();
      openBlur();
      expect(screen.getByTestId('filter-menu-gaussian-blur-button')).not.toBeDisabled();
      expect(screen.queryByTestId('filter-menu-gaussian-blur-reason')).toBeNull();
    });

    it('is disabled with the selection-mask reason on a 24 megapixel layer inside a selection', () => {
      storeState.layers = { a: paintedLayer({ pos: { x: 0, y: 0, width: 6000, height: 4000 } }) };
      storeState.selections = [{ id: 'sel', isActive: true }] as unknown as Array<{ id: string }>;
      renderHeader();
      openBlur();
      const message =
        'Gaussian Blur inside a selection works on layers up to 16,777,216 pixels. This layer has 24,000,000 pixels. Deselect to apply it to the whole layer.';
      const item = screen.getByTestId('filter-menu-gaussian-blur-button');
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title', message);
      expect(screen.getByTestId('filter-menu-gaussian-blur-reason')).toHaveTextContent(message);
    });

    it('is disabled with its reason while another tool’s preview is on the layer', () => {
      storeState.previewLayers = { current: { a: {} } };
      renderHeader();
      openBlur();
      expect(screen.getByTestId('filter-menu-gaussian-blur-button')).toBeDisabled();
      expect(screen.getByTestId('filter-menu-gaussian-blur-reason')).toHaveTextContent(
        "Another tool's change to this layer is not applied yet. Switch tools to apply it, then use Gaussian Blur."
      );
    });

    it('is disabled without a reason when there is no image', () => {
      storeState.hasImage = false;
      renderHeader();
      openBlur();
      expect(screen.getByTestId('filter-menu-gaussian-blur-button')).toBeDisabled();
      expect(screen.queryByTestId('filter-menu-gaussian-blur-reason')).toBeNull();
    });

    it('closes the dialog when the viewport becomes a phone, and does not reopen it after', () => {
      act(() => setViewportWidth(1024));
      renderHeader();
      openBlur();
      fireEvent.click(screen.getByTestId('filter-menu-gaussian-blur-button'));
      expect(screen.getByTestId('filter-dialog-stub')).toBeInTheDocument();

      act(() => setViewportWidth(700));
      expect(screen.queryByTestId('filter-dialog-stub')).toBeNull();
      act(() => setViewportWidth(1024));
      expect(screen.queryByTestId('filter-dialog-stub')).toBeNull();
    });
  });

  describe.each([
    {
      category: 'Sharpen',
      categoryTestId: 'filter-menu-sharpen',
      label: 'Unsharp Mask',
      text: 'Unsharp Mask…',
      itemId: 'filter-menu-unsharp-mask',
      type: 'sharpen.unsharp-mask',
      siblings: ['Unsharp Mask…'],
    },
    {
      category: 'Other',
      categoryTestId: 'filter-menu-other',
      label: 'High Pass',
      text: 'High Pass…',
      itemId: 'filter-menu-high-pass',
      type: 'other.high-pass',
      siblings: ['High Pass…', 'Reduce Color Fringing…'],
    },
    // PEWORK-1039: this app's own filter (not an Adobe command, never "Defringe"), after High Pass.
    {
      category: 'Other',
      categoryTestId: 'filter-menu-other',
      label: 'Reduce Color Fringing',
      text: 'Reduce Color Fringing…',
      itemId: 'filter-menu-reduce-color-fringing',
      type: 'other.fringe-reduction',
      siblings: ['High Pass…', 'Reduce Color Fringing…'],
    },
  ])('Filter ▸ $category ▸ $text', ({ category, categoryTestId, label, text, itemId, type, siblings }) => {
    const paintedLayer = (overrides = {}) =>
      createMockLayer({ id: 'a', bitmap: {} as ImageBitmap, ...overrides }) as unknown as Record<string, unknown>;

    beforeEach(() => {
      storeState.layers = { a: paintedLayer() };
      storeState.activeLayerId = 'a';
    });

    function openCategory() {
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      fireEvent.click(screen.getByTestId(`${categoryTestId}-button`));
    }

    it('sits in its submenu, in menu order, named as the menu names it', () => {
      renderHeader();
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      const submenu = screen.getByTestId(`${categoryTestId}-button`);
      expect(submenu).toHaveTextContent(category);
      expect(submenu).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(submenu);
      expect(submenu).toHaveAttribute('aria-expanded', 'true');
      expect(
        within(screen.getByTestId(categoryTestId))
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toEqual(siblings);
      expect(siblings).toContain(text);
      expect(screen.getByTestId(`${itemId}-button`)).toHaveTextContent(text);
    });

    it('opens its own dialog, closes the menu, and closes the dialog when it ends', () => {
      renderHeader();
      openCategory();
      const item = screen.getByTestId(`${itemId}-button`);
      expect(item).not.toBeDisabled();
      expect(screen.queryByTestId(`${itemId}-reason`)).toBeNull();

      fireEvent.click(item);

      expect(screen.getByTestId('filter-dialog-stub')).toHaveAttribute('data-type', type);
      expect(screen.queryByTestId('header-filter-menu')).toBeNull();
      expect(app.goToTool, 'a filter command is not a tool switch').not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'close stub' }));
      expect(screen.queryByTestId('filter-dialog-stub')).toBeNull();
    });

    it.each([
      ['locked', { locked: true }, `${label} cannot change a locked layer. Unlock it in the Layers panel first.`],
      ['empty', { bitmap: null }, `${label} cannot run: this layer has no pixels.`],
    ] as const)('is disabled with its reason on a %s layer', (_state, overrides, message) => {
      storeState.layers = { a: paintedLayer(overrides) };
      renderHeader();
      openCategory();

      const item = screen.getByTestId(`${itemId}-button`);
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title', message);
      const reason = screen.getByTestId(`${itemId}-reason`);
      expect(reason).toHaveTextContent(message);
      expect(item).toHaveAttribute('aria-describedby', reason.id);
      fireEvent.click(item);
      expect(screen.queryByTestId('filter-dialog-stub')).toBeNull();
    });

    it('is disabled with its reason while another tool’s preview is on the layer', () => {
      storeState.previewLayers = { current: { a: {} } };
      renderHeader();
      openCategory();
      expect(screen.getByTestId(`${itemId}-button`)).toBeDisabled();
      expect(screen.getByTestId(`${itemId}-reason`)).toHaveTextContent(
        `Another tool's change to this layer is not applied yet. Switch tools to apply it, then use ${label}.`
      );
    });

    it('is disabled without a reason when there is no image', () => {
      storeState.hasImage = false;
      renderHeader();
      openCategory();
      expect(screen.getByTestId(`${itemId}-button`)).toBeDisabled();
      expect(screen.queryByTestId(`${itemId}-reason`)).toBeNull();
    });
  });

  // PEWORK-248: the three filters that run in slices are menu items like the others; what differs
  // (no live preview, progress, Cancel) is the dialog's, which `FilterDialog.test.tsx` covers.
  describe.each([
    {
      category: 'Blur',
      categoryTestId: 'filter-menu-blur',
      label: 'Surface Blur',
      text: 'Surface Blur…',
      itemId: 'filter-menu-surface-blur',
      type: 'blur.surface',
    },
    {
      category: 'Noise',
      categoryTestId: 'filter-menu-noise',
      label: 'Median',
      text: 'Median…',
      itemId: 'filter-menu-median',
      type: 'noise.median',
    },
    {
      category: 'Noise',
      categoryTestId: 'filter-menu-noise',
      label: 'Dust & Scratches',
      text: 'Dust & Scratches…',
      itemId: 'filter-menu-dust-scratches',
      type: 'noise.dust-and-scratches',
    },
  ])('Filter ▸ $category ▸ $text', ({ categoryTestId, label, text, itemId, type }) => {
    const paintedLayer = (overrides = {}) =>
      createMockLayer({ id: 'a', bitmap: {} as ImageBitmap, ...overrides }) as unknown as Record<string, unknown>;

    beforeEach(() => {
      storeState.layers = { a: paintedLayer() };
      storeState.activeLayerId = 'a';
    });

    function openItem() {
      fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
      fireEvent.click(screen.getByTestId(`${categoryTestId}-button`));
    }

    it('is in its submenu, named as the card names it, and opens its own dialog', () => {
      renderHeader();
      openItem();
      expect(
        within(screen.getByTestId(categoryTestId))
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toContain(text);
      const item = screen.getByTestId(`${itemId}-button`);
      expect(item).not.toBeDisabled();
      fireEvent.click(item);
      expect(screen.getByTestId('filter-dialog-stub')).toHaveAttribute('data-type', type);
      expect(screen.queryByTestId('header-filter-menu')).toBeNull();
      expect(app.goToTool, 'a filter command is not a tool switch').not.toHaveBeenCalled();
    });

    it.each([
      ['locked', { locked: true }, `${label} cannot change a locked layer. Unlock it in the Layers panel first.`],
      ['empty', { bitmap: null }, `${label} cannot run: this layer has no pixels.`],
    ] as const)('is disabled with its reason on a %s layer', (_state, overrides, message) => {
      storeState.layers = { a: paintedLayer(overrides) };
      renderHeader();
      openItem();
      const item = screen.getByTestId(`${itemId}-button`);
      expect(item).toBeDisabled();
      expect(item).toHaveAttribute('title', message);
      expect(screen.getByTestId(`${itemId}-reason`)).toHaveTextContent(message);
    });

    it('is disabled without a reason when there is no image', () => {
      storeState.hasImage = false;
      renderHeader();
      openItem();
      expect(screen.getByTestId(`${itemId}-button`)).toBeDisabled();
      expect(screen.queryByTestId(`${itemId}-reason`)).toBeNull();
    });
  });

  /**
   * A disabled item is the recorded shape of a capability this app does not have, so the
   * whole Adobe list has to be present with the unbuilt ones inert. If a label is dropped
   * the gap stops being visible; if one is wrongly enabled the app does something it
   * cannot do.
   */
  it("carries Adobe's Adjustments list with only the four implemented commands enabled", () => {
    renderHeader();

    openAdjustments();

    const enabled = within(screen.getByTestId('image-menu-adjustments'))
      .getAllByRole('button')
      .filter((button) => !(button as HTMLButtonElement).disabled)
      .map((button) => button.textContent);
    expect(enabled).toEqual(['Brightness/Contrast', 'Curves', 'Desaturate', 'Invert']);

    for (const label of ['Levels', 'Exposure', 'Black and White', 'Photo Filter', 'Threshold']) {
      expect(screen.queryByRole('button', { name: label })).toBeNull();
    }
  });

  /**
   * `photo-filter` is the second case and it is the load-bearing one. The Colors bar's
   * leading control is what Adobe's `Desaturate` computes; it is not what `Photo Filter`
   * computes, so an enabled `Photo Filter` opened a bar its own label did not describe, and
   * Adobe's real command is unbuilt — which is what a `disabled` item records. Two
   * assertions above are what hold that, and this one only holds that the row does not act:
   * `expect(enabled).toEqual(['Brightness/Contrast', 'Desaturate', 'Invert'])`, which fails if
   * `Photo Filter` is enabled again, and the disabled-label loop, which asserts
   * `Photo Filter` carries `disabled`.
   */
  it.each(['levels', 'photo-filter'])('does not select a tool when the disabled %s adjustment is clicked', (slug) => {
    renderHeader();

    openAdjustments();
    expect(screen.queryByTestId(`image-menu-adjustments-${slug}-button`)).toBeNull();

    expect(app.goToTool).not.toHaveBeenCalled();
  });

  it('renders theme toggle button', () => {
    renderHeader();

    expect(screen.getByRole('button', { name: 'Toggle theme' })).toBeInTheDocument();
  });

  it('calls toggleTheme when the theme toggle button is clicked', () => {
    renderHeader();

    fireEvent.click(screen.getByRole('button', { name: 'Toggle theme' }));

    expect(themeState.toggleTheme).toHaveBeenCalledTimes(1);
  });

  it('opens the new file dialog when File > New is clicked', async () => {
    file.openNewImageDialog.mockResolvedValue(undefined);
    renderHeader();

    await clickFileMenuItem('header-file-new-button');

    await waitFor(() => expect(file.openNewImageDialog).toHaveBeenCalledTimes(1));
  });

  it('opens the load file dialog when File > Open is clicked', async () => {
    file.openLoadImageDialog.mockResolvedValue(undefined);
    renderHeader();

    await clickFileMenuItem('header-file-open-button');

    await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(1));
  });

  it('takes the open custody before it counts the request, and gives it back when the picker is cancelled', async () => {
    file.openLoadImageDialog.mockResolvedValue(null);
    renderHeader();
    const requests = documentRequestCount();

    await clickFileMenuItem('header-file-open-button');

    await waitFor(() => expect(custody.released).toBe(1));
    expect(documentRequestCount()).toBe(requests + 1);
    expect(file.openLoadImageDialog).toHaveBeenCalledExactlyOnceWith({
      isWanted: expect.any(Function),
      reservation: expect.objectContaining({ release: expect.any(Function) }),
    });
  });

  it('is refused before it counts a request, asks a question or opens a chooser while another open holds the custody', async () => {
    custody.busy = true;
    storeState.hasUnsavedChanges = true;
    renderHeader();
    const requests = documentRequestCount();

    await clickFileMenuItem('header-file-open-button');

    expect(documentRequestCount()).toBe(requests);
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(file.openLoadImageDialog).not.toHaveBeenCalled();
    expect(custody.released).toBe(0);
  });

  describe('New takes the same open custody (PEWORK-1672)', () => {
    const params = { color: '#ff0000', opacity: 0.5, size: { width: 640, height: 480 }, isBedrock: true };

    it('takes it before it counts the request, and gives it back when the New dialog is cancelled', async () => {
      file.openNewImageDialog.mockResolvedValue(null);
      renderHeader();
      const requests = documentRequestCount();

      await clickFileMenuItem('header-file-new-button');

      await waitFor(() => expect(custody.released).toBe(1));
      expect(documentRequestCount()).toBe(requests + 1);
      expect(file.openNewImageDialog).toHaveBeenCalledTimes(1);
      expect(app.setBlankImage).not.toHaveBeenCalled();
    });

    it('is refused before it counts a request, asks a question or opens the dialog while another open holds the custody', async () => {
      custody.busy = true;
      storeState.hasUnsavedChanges = true;
      renderHeader();
      const requests = documentRequestCount();

      await clickFileMenuItem('header-file-new-button');

      expect(documentRequestCount()).toBe(requests);
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expect(file.openNewImageDialog).not.toHaveBeenCalled();
      expect(app.setBlankImage).not.toHaveBeenCalled();
      expect(custody.released).toBe(0);
    });

    it('gives the custody back when the discard question is declined', async () => {
      storeState.hasUnsavedChanges = true;
      renderHeader();

      await openDiscardPrompt('header-file-new-button');
      await declineDiscard();

      expect(custody.released).toBe(1);
      expect(file.openNewImageDialog).not.toHaveBeenCalled();
    });

    it('opens no dialog and creates nothing when the hold was retired while the discard question was open', async () => {
      storeState.hasUnsavedChanges = true;
      renderHeader();

      await openDiscardPrompt('header-file-new-button');
      custody.retired = true;
      await acceptDiscard();

      expect(file.openNewImageDialog).not.toHaveBeenCalled();
      expect(app.setBlankImage).not.toHaveBeenCalled();
      // Whatever it holds, a stale release is the lane's to ignore: the command still gives its own hold back, once.
      expect(custody.released).toBe(1);
    });

    it('creates nothing when the hold was retired while the New dialog was open, though the consent still stands', async () => {
      let finish!: (value: typeof params) => void;
      file.openNewImageDialog.mockReturnValue(
        new Promise<typeof params>((resolve) => {
          finish = resolve;
        })
      );
      renderHeader();
      await clickFileMenuItem('header-file-new-button');
      await waitFor(() => expect(file.openNewImageDialog).toHaveBeenCalledTimes(1));

      custody.retired = true;
      await act(async () => finish(params));

      expect(app.setBlankImage).not.toHaveBeenCalled();
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expect(custody.released).toBe(1);
    });

    it('creates nothing when the hold was retired while a renewed consent was asked', async () => {
      storeState.hasUnsavedChanges = true;
      let finish!: (value: typeof params) => void;
      file.openNewImageDialog.mockReturnValue(
        new Promise<typeof params>((resolve) => {
          finish = resolve;
        })
      );
      renderHeader();
      await clickFileMenuItem('header-file-new-button');
      await acceptDiscard();
      await waitFor(() => expect(file.openNewImageDialog).toHaveBeenCalledTimes(1));
      // The document changed while the dialog was open: the consent is asked for again.
      Object.assign(storeState, { documentRevision: 2 });
      await act(async () => finish(params));
      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();

      custody.retired = true;
      await acceptDiscard();

      expect(app.setBlankImage).not.toHaveBeenCalled();
      delete (storeState as Record<string, unknown>).documentRevision;
    });

    it('creates nothing when its lane was torn down and another command took the custody, and its release ends nothing of that one', async () => {
      const lane = createOpenDecodeLane(
        async () => {
          throw new Error('nothing decodes in this test');
        },
        { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() }
      );
      custody.lane = lane;
      let finish!: (value: typeof params) => void;
      file.openNewImageDialog.mockReturnValue(
        new Promise<typeof params>((resolve) => {
          finish = resolve;
        })
      );
      renderHeader();
      await clickFileMenuItem('header-file-new-button');
      await waitFor(() => expect(file.openNewImageDialog).toHaveBeenCalledTimes(1));

      // The lane is retired and remounted, and another command is admitted while the New dialog is still up.
      lane.unmount();
      lane.mount();
      const other = lane.reserve()!;
      expect(other.isLive()).toBe(true);
      await act(async () => finish(params));

      expect(app.setBlankImage).not.toHaveBeenCalled();
      // The New gave its own (stale) hold back in its `finally`, which is the lane's to ignore: the other command still holds.
      expect(other.isLive()).toBe(true);
      expect(lane.reserve()).toBeNull();
      other.release();
      expect(lane.reserve()).not.toBeNull();
    });

    it('holds it while the New dialog is open and gives it back only after the document is created', async () => {
      let finish!: (value: typeof params) => void;
      file.openNewImageDialog.mockReturnValue(
        new Promise<typeof params>((resolve) => {
          finish = resolve;
        })
      );
      renderHeader();

      await clickFileMenuItem('header-file-new-button');
      await waitFor(() => expect(file.openNewImageDialog).toHaveBeenCalledTimes(1));
      expect(custody.released).toBe(0);

      await act(async () => finish(params));

      await waitFor(() => expect(app.setBlankImage).toHaveBeenCalledExactlyOnceWith(params));
      expect(custody.released).toBe(1);
    });

    it('gives it back when the New dialog throws', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      file.openNewImageDialog.mockRejectedValue(new Error('dialog failed'));
      renderHeader();

      await clickFileMenuItem('header-file-new-button');

      await waitFor(() => expect(custody.released).toBe(1));
    });
  });

  it('gives the custody back when the discard question is declined', async () => {
    storeState.hasUnsavedChanges = true;
    renderHeader();

    await openDiscardPrompt('header-file-open-button');
    await declineDiscard();

    expect(custody.released).toBe(1);
    expect(file.openLoadImageDialog).not.toHaveBeenCalled();
  });

  it.each(['header-file-new-button', 'header-file-open-button'])(
    'counts %s as a request at the click, before the discard prompt is answered',
    async (testId) => {
      storeState.hasUnsavedChanges = true;
      renderHeader();
      const requests = documentRequestCount();
      await openDiscardPrompt(testId);
      // PEWORK-628: a photo still loading must give way to a choice made while this prompt is up.
      expect(documentRequestCount()).toBe(requests + 1);
      await declineDiscard();
    }
  );

  it('shows Confirm dialog when opening file with unsaved changes', async () => {
    storeState.hasUnsavedChanges = true;
    file.openLoadImageDialog.mockResolvedValue(undefined);

    renderHeader();

    const dialog = await openDiscardPrompt('header-file-open-button');

    expect(dialog).toHaveAccessibleDescription(OPEN_CONFIRM_MESSAGE);
    await declineDiscard();
    expect(file.openLoadImageDialog).not.toHaveBeenCalled();
    expect(app.setImageFromUpload).not.toHaveBeenCalled();
  });
});

describe('DesktopHeader theme icon', () => {
  it('renders the moon glyph while the light theme is active', () => {
    themeState.theme = 'light';
    renderHeader();

    expect(pathDataOf('Toggle theme')).toBe(
      'M6 .278a.77.77 0 0 1 .08.858 7.2 7.2 0 0 0-.878 3.46c0 4.021 3.278 7.277 7.318 7.277q.792-.001 1.533-.16a.79.79 0 0 1 .81.316.73.73 0 0 1-.031.893A8.35 8.35 0 0 1 8.344 16C3.734 16 0 12.286 0 7.71 0 4.266 2.114 1.312 5.124.06A.75.75 0 0 1 6 .278'
    );
  });

  it('renders the sun glyph while the dark theme is active', () => {
    themeState.theme = 'dark';
    renderHeader();

    expect(pathDataOf('Toggle theme')).toBe(
      'M8 11a3 3 0 1 1 0-6 3 3 0 0 1 0 6m0 1a4 4 0 1 0 0-8 4 4 0 0 0 0 8M8 0a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 0m0 13a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-1 0v-2A.5.5 0 0 1 8 13m8-5a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2a.5.5 0 0 1 .5.5M3 8a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1 0-1h2A.5.5 0 0 1 3 8m10.657-5.657a.5.5 0 0 1 0 .707l-1.414 1.415a.5.5 0 1 1-.707-.708l1.414-1.414a.5.5 0 0 1 .707 0m-9.193 9.193a.5.5 0 0 1 0 .707L3.05 13.657a.5.5 0 0 1-.707-.707l1.414-1.414a.5.5 0 0 1 .707 0m9.193 2.121a.5.5 0 0 1-.707 0l-1.414-1.414a.5.5 0 0 1 .707-.707l1.414 1.414a.5.5 0 0 1 0 .707M4.464 4.465a.5.5 0 0 1-.707 0L2.343 3.05a.5.5 0 1 1 .707-.707l1.414 1.414a.5.5 0 0 1 0 .708'
    );
  });
});

describe('DesktopHeader menu lifecycle', () => {
  it('keeps only one menu open at a time', () => {
    renderHeader();

    openMenu('File');
    expect(screen.getByTestId('header-file-new-button')).toBeInTheDocument();

    openMenu('Image');
    expect(screen.queryByTestId('header-file-new-button')).toBeNull();
    expect(screen.getByTestId('image-menu-adjustments-button')).toBeInTheDocument();

    openMenu('Edit');
    expect(screen.queryByTestId('image-menu-adjustments-button')).toBeNull();
    expect(screen.getByTestId('edit-menu-free-transform-button')).toBeInTheDocument();
  });

  it.each([
    ['File', 'header-file-new-button'],
    ['Image', 'image-menu-adjustments-button'],
    ['Edit', 'edit-menu-free-transform-button'],
  ] as const)('closes the open %s menu when a mousedown lands outside of it', (menu, itemTestId) => {
    renderHeader();

    openMenu(menu);
    expect(screen.getByTestId(itemTestId)).toBeInTheDocument();

    fireEvent.mouseDown(document.body);

    expect(screen.queryByTestId(itemTestId)).toBeNull();
  });

  it('keeps the menu open when a mousedown lands inside it', () => {
    renderHeader();

    openMenu('File');
    fireEvent.mouseDown(screen.getByTestId('header-file-new-button'));

    expect(screen.getByTestId('header-file-new-button')).toBeInTheDocument();
  });

  it('ignores a mousedown outside while no menu is open', () => {
    renderHeader();

    fireEvent.mouseDown(document.body);

    expect(screen.queryByTestId('header-file-new-button')).toBeNull();
    expect(screen.queryByTestId('image-menu-adjustments-button')).toBeNull();
    expect(screen.queryByTestId('edit-menu-free-transform-button')).toBeNull();
  });

  it('stops reacting to outside mousedowns after unmount', () => {
    const { unmount } = renderHeader();

    openMenu('File');
    unmount();

    expect(() => fireEvent.mouseDown(document.body)).not.toThrow();
  });
});

describe('DesktopHeader menu commands', () => {
  it.each([['edit-menu-free-transform-button', 'transform']])(
    'routes %s to exactly one goToTool call and closes the menu',
    (testId, toolName) => {
      renderHeader();

      openMenu('Edit');
      fireEvent.click(screen.getByTestId(testId));

      expect(app.goToTool).toHaveBeenCalledExactlyOnceWith(toolName);
      expect(screen.queryByTestId(testId)).toBeNull();
    }
  );

  it.each([
    ['image-menu-adjustments-brightness-contrast-button', 'levels'],
    ['image-menu-adjustments-desaturate-button', 'color'],
  ] as const)('routes %s to exactly one goToTool call and closes the whole menu', (testId, toolName) => {
    renderHeader();

    openAdjustments();
    fireEvent.click(screen.getByTestId(testId));

    expect(app.goToTool).toHaveBeenCalledExactlyOnceWith(toolName);
    expect(screen.queryByTestId(testId)).toBeNull();
    expect(screen.queryByTestId('header-image-menu')).toBeNull();
  });

  it('opens Image Size from the Image menu, applies it, and returns focus to the menu button', () => {
    renderHeader();
    openMenu('Image');
    fireEvent.click(screen.getByTestId('image-menu-image-size-button'));

    expect(screen.queryByTestId('header-image-menu')).toBeNull();
    expect(screen.getByLabelText('Resolution (pixels/inch)')).toHaveValue(300);
    fireEvent.change(screen.getByLabelText('Width'), { target: { value: '400' } });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(imageSize.applyImageSize).toHaveBeenCalledExactlyOnceWith({ width: 400, height: 300 }, 'smooth');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('header-image-menu-button')).toHaveFocus();
  });

  it.each([
    ['image-menu-image-size-button', 'Image Size'],
    ['image-menu-canvas-size-button', 'Canvas Size'],
  ])('opens no %s dialog while a file is being opened', (testId, dialog) => {
    const held = Symbol('held open');
    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'held.png')).toBe(true);
    try {
      renderHeader();
      openMenu('Image');
      fireEvent.click(screen.getByTestId(testId));
      expect(screen.queryByRole('dialog', { name: dialog })).toBeNull();
      expect(screen.queryByTestId('header-image-menu')).toBeNull();
    } finally {
      openPhysicalScope().release(held);
    }
  });

  it('disables Image Size without a document, and says why it is unavailable with one', () => {
    storeState.hasImage = false;
    const { unmount } = renderHeader();
    openMenu('Image');
    expect(screen.getByTestId('image-menu-image-size-button')).toBeDisabled();
    unmount();

    storeState.hasImage = true;
    imageSize.refusal = 'A crop is not finished.';
    try {
      renderHeader();
      openMenu('Image');
      const item = screen.getByTestId('image-menu-image-size-button');
      expect(item).toBeDisabled();
      expect(item).toHaveAccessibleDescription('A crop is not finished.');
    } finally {
      imageSize.refusal = null;
    }
  });

  it('closes Image Size for a phone viewport and when another document takes its place', () => {
    renderHeader();
    const open = () => {
      openMenu('Image');
      fireEvent.click(screen.getByTestId('image-menu-image-size-button'));
      expect(screen.getByRole('dialog', { name: 'Image Size' })).toBeInTheDocument();
    };
    open();
    act(() => setViewportWidth(500));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => setViewportWidth(1280));
    open();
    try {
      imageSize.documentId = 'second-document';
      openMenu('View');
      expect(screen.queryByRole('dialog', { name: 'Image Size' })).toBeNull();
    } finally {
      imageSize.documentId = 'first-document';
    }
  });

  it('closes Canvas Size when another document takes the place of the one it was opened for', () => {
    renderHeader();
    openMenu('Image');
    fireEvent.click(screen.getByTestId('image-menu-canvas-size-button'));
    try {
      canvasSize.documentId = 'second-document';
      openMenu('View');
      expect(screen.queryByRole('dialog', { name: 'Canvas Size' })).toBeNull();
    } finally {
      canvasSize.documentId = 'first-document';
    }
  });

  it('opens Canvas Size from the Image menu, applies it, and returns focus to the menu button', () => {
    canvasSize.applyCanvasSize.mockClear();
    renderHeader();
    openMenu('Image');
    fireEvent.click(screen.getByTestId('image-menu-canvas-size-button'));

    expect(screen.queryByTestId('header-image-menu')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Canvas Size' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '900' } });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(canvasSize.applyCanvasSize).toHaveBeenCalledExactlyOnceWith({ width: 900, height: 600 }, 'center');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('header-image-menu-button')).toHaveFocus();
  });

  it('disables Canvas Size without a document, and names the reason it is unavailable with one', () => {
    storeState.hasImage = false;
    const { unmount } = renderHeader();
    openMenu('Image');
    expect(screen.getByTestId('image-menu-canvas-size-button')).toBeDisabled();
    unmount();

    storeState.hasImage = true;
    canvasSize.refusal = 'A crop is not finished.';
    try {
      renderHeader();
      openMenu('Image');
      const item = screen.getByTestId('image-menu-canvas-size-button');
      expect(item).toBeDisabled();
      expect(item).toHaveAccessibleDescription('A crop is not finished.');
    } finally {
      canvasSize.refusal = null;
    }
  });

  it('closes Canvas Size when the viewport becomes a phone, which has no layout for it', () => {
    renderHeader();
    openMenu('Image');
    fireEvent.click(screen.getByTestId('image-menu-canvas-size-button'));
    act(() => setViewportWidth(500));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => setViewportWidth(1280));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('routes Select > Deselect through the selection-history writer and closes the menu', () => {
    storeState.selections = [{ id: 'selection' }];
    renderHeader();

    openMenu('Select');
    const deselectButton = screen.getByTestId('select-menu-deselect-button');
    expect(deselectButton).toBeEnabled();
    fireEvent.click(deselectButton);

    expect(selectionHistory.clearSelections).toHaveBeenCalledExactlyOnceWith();
    expect(screen.queryByTestId('header-select-menu')).toBeNull();
  });

  it('disables Select > Deselect when there is no selection', () => {
    renderHeader();

    openMenu('Select');

    expect(screen.getByTestId('select-menu-deselect-button')).toBeDisabled();
    expect(selectionHistory.clearSelections).not.toHaveBeenCalled();
  });

  /**
   * Adobe's `Edit` menu holds `Free Transform` at the top level, not inside a `Transform`
   * submenu, and a menu whose items are all tool switches is not Adobe's `Edit` at all.
   * `blur`, `draw` and `text` are all Tools-panel tools, so none of them may appear here.
   */
  it('holds no tool switches in the Edit menu', () => {
    renderHeader();

    openMenu('Edit');

    expect(
      within(screen.getByTestId('header-edit-menu'))
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['Free Transform']);
    for (const toolName of ['blur', 'draw', 'text']) {
      expect(screen.queryByTestId(`edit-menu-${toolName}-button`)).toBeNull();
    }
  });
});

describe('DesktopHeader File > New', () => {
  it('creates a blank image without a discard prompt on a pristine document and closes the menu', async () => {
    const params = { color: '#ff0000', opacity: 0.5, size: { width: 640, height: 480 }, isBedrock: true };
    file.openNewImageDialog.mockResolvedValue(params);
    renderHeader();

    await clickFileMenuItem('header-file-new-button');

    // A pristine document has nothing to discard, so it must never be asked about one —
    // and because the guard resolves `true` on its own, that is now the only thing standing
    // between the click and the picker, so the absence of the dialog IS the assertion.
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    await waitFor(() => expect(app.setBlankImage).toHaveBeenCalledExactlyOnceWith(params));
    expect(screen.queryByTestId('header-file-new-button')).toBeNull();
  });

  it('skips the new document dialog when the user dismisses the confirmation', async () => {
    storeState.hasUnsavedChanges = true;
    file.openNewImageDialog.mockResolvedValue({
      color: '#ffffff',
      opacity: 1,
      size: { width: 8, height: 8 },
      isBedrock: true,
    });
    renderHeader();

    const dialog = await openDiscardPrompt('header-file-new-button');

    expect(dialog).toHaveAccessibleDescription(NEW_CONFIRM_MESSAGE);
    await declineDiscard();
    expect(file.openNewImageDialog).not.toHaveBeenCalled();
    expect(app.setBlankImage).not.toHaveBeenCalled();
    // A declined discard leaves the document exactly as it was, and it also leaves no
    // dropdown behind: `setOpenMenu(null)` now runs before the guard, so the early return
    // cannot skip it. The open menu overlapped the top-left of the workspace canvas, so a
    // spec that captured the canvas after a decline used to read a contaminated region.
    expect(screen.queryByTestId('header-file-new-button')).toBeNull();
  });

  it('asks before discarding a document that really has unsaved changes', async () => {
    storeState.hasUnsavedChanges = true;
    file.openNewImageDialog.mockResolvedValue({
      color: '#ffffff',
      opacity: 1,
      size: { width: 8, height: 8 },
      isBedrock: true,
    });
    renderHeader();

    const dialog = await openDiscardPrompt('header-file-new-button');

    expect(dialog).toHaveAccessibleDescription(NEW_CONFIRM_MESSAGE);
    await declineDiscard();
    expect(file.openNewImageDialog).not.toHaveBeenCalled();
    expect(app.setBlankImage).not.toHaveBeenCalled();
  });

  describe('a New whose dialog stays open while the document changes (PEWORK-1650)', () => {
    const params = { color: '#ffffff', opacity: 1, size: { width: 8, height: 8 }, isBedrock: true };

    /** Agrees to the discard, then holds the New dialog open until the test finishes it. */
    async function holdNewDialog() {
      let finish!: (value: typeof params) => void;
      file.openNewImageDialog.mockReturnValue(
        new Promise<typeof params>((resolve) => {
          finish = resolve;
        })
      );
      renderHeader();
      await clickFileMenuItem('header-file-new-button');
      if (storeState.hasUnsavedChanges) await acceptDiscard();
      await waitFor(() => expect(file.openNewImageDialog).toHaveBeenCalledTimes(1));
      return () => act(async () => finish(params));
    }

    afterEach(() => {
      delete (storeState as Record<string, unknown>).documentRevision;
    });

    it('applies the New it was asked about, with no second question, when nothing changed', async () => {
      storeState.hasUnsavedChanges = true;
      const finishDialog = await holdNewDialog();

      await finishDialog();

      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expect(app.setBlankImage).toHaveBeenCalledExactlyOnceWith(params);
    });

    it('asks again when the document it was clean for has become dirty, and applies nothing until it is answered', async () => {
      const finishDialog = await holdNewDialog();
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      // Another document, with work in it, took the place of the one the user agreed to replace.
      Object.assign(storeState, { documentRevision: 2, hasUnsavedChanges: true });

      await finishDialog();

      expect(await screen.findByTestId('confirm-dialog')).toHaveAccessibleDescription(NEW_CONFIRM_MESSAGE);
      expect(app.setBlankImage).not.toHaveBeenCalled();
      await declineDiscard();
      expect(app.setBlankImage).not.toHaveBeenCalled();
    });

    it('applies once the user agrees to discard the document as it now is', async () => {
      storeState.hasUnsavedChanges = true;
      const finishDialog = await holdNewDialog();
      Object.assign(storeState, { documentRevision: 2 });

      await finishDialog();
      expect(await screen.findByTestId('confirm-dialog')).toBeInTheDocument();
      expect(app.setBlankImage).not.toHaveBeenCalled();
      await acceptDiscard();

      await waitFor(() => expect(app.setBlankImage).toHaveBeenCalledExactlyOnceWith(params));
    });

    it('applies nothing, and asks nothing, once a replacement began while the dialog was open', async () => {
      storeState.hasUnsavedChanges = true;
      const finishDialog = await holdNewDialog();
      importRevision.current += 1;
      Object.assign(storeState, { documentRevision: 2 });

      await finishDialog();

      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expect(app.setBlankImage).not.toHaveBeenCalled();
    });
  });

  it('asks before discarding a text draft the document is not yet tracking as an unsaved change', async () => {
    storeState.currentArgs = {
      current: {
        toolName: 'text',
        text: 'draft',
        rect: { x: 0, y: 0, width: 10, height: 10 },
      },
    } as unknown as { current: ToolArgs };
    file.openNewImageDialog.mockResolvedValue(null);
    renderHeader();

    const dialog = await openDiscardPrompt('header-file-new-button');

    expect(dialog).toHaveAccessibleDescription(NEW_CONFIRM_MESSAGE);
    await declineDiscard();
    expect(file.openNewImageDialog).not.toHaveBeenCalled();
  });

  it('leaves the document untouched when the dialog is cancelled and still closes the menu', async () => {
    storeState.hasUnsavedChanges = true;
    file.openNewImageDialog.mockResolvedValue(null);
    renderHeader();

    await openDiscardPrompt('header-file-new-button');
    // The discard is accepted and the New Image dialog that follows is cancelled: the
    // document is still untouched, which is the claim this test has always made.
    await acceptDiscard();

    expect(file.openNewImageDialog).toHaveBeenCalledTimes(1);
    expect(app.setBlankImage).not.toHaveBeenCalled();
    expect(screen.queryByTestId('header-file-new-button')).toBeNull();
  });

  it('logs the Error when the new document dialog rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    file.openNewImageDialog.mockRejectedValue(new Error('dialog exploded'));
    renderHeader();

    await clickFileMenuItem('header-file-new-button');

    await waitFor(() => expect(consoleError).toHaveBeenCalledWith('Unable to create document', expect.any(Error)));
    expect(app.setBlankImage).not.toHaveBeenCalled();
    // The throw must not strand the dropdown either. It used to skip `setOpenMenu(null)`
    // and leave the menu over the canvas; activating the item dismisses it on every path.
    expect(screen.queryByTestId('header-file-new-button')).toBeNull();
  });

  it('passes a non-Error rejection through to the console unchanged', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    file.openNewImageDialog.mockRejectedValue('plain failure');
    renderHeader();

    await clickFileMenuItem('header-file-new-button');

    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledExactlyOnceWith('Unable to create document', 'plain failure')
    );
  });
});

describe('DesktopHeader File > Open', () => {
  it('opens the picked document and closes the menu', async () => {
    const upload = { fileName: 'picked.png', image: {} as HTMLImageElement };
    file.openLoadImageDialog.mockResolvedValue(upload);
    renderHeader();

    await clickFileMenuItem('header-file-open-button');

    await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(app.setImageFromUpload).toHaveBeenCalledExactlyOnceWith(upload, {
        startedAtRevision: 0,
        approval: expect.any(Object),
        callerIsLive: expect.any(Function),
        runAsOwner: expect.any(Function),
      })
    );
    expect(screen.queryByTestId('header-file-open-button')).toBeNull();
  });

  describe('against a document replacement that begins while the picked file is still decoding', () => {
    /** A picker promise the test settles by hand, so the moment the decode finishes is the test's choice. */
    const deferredUpload = () => {
      let resolve!: (value: { fileName: string; image: HTMLImageElement } | null) => void;
      const promise = new Promise<{ fileName: string; image: HTMLImageElement } | null>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    it('hands the import the revision observed when Open was clicked, not the one at the decode', async () => {
      const upload = { fileName: 'slow.png', image: {} as HTMLImageElement };
      const decode = deferredUpload();
      file.openLoadImageDialog.mockReturnValueOnce(decode.promise);
      importRevision.current = 7;
      renderHeader();

      await clickFileMenuItem('header-file-open-button');
      await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(1));
      // Another Open, a New or a recovery committed while this file decodes.
      importRevision.current = 8;
      await act(async () => {
        decode.resolve(upload);
      });

      // `setImageFromUpload` compares the token with its live counter and opens nothing, so the newer document stays.
      await waitFor(() => expect(app.setImageFromUpload).toHaveBeenCalledTimes(1));
      expect(app.setImageFromUpload).toHaveBeenCalledWith(upload, {
        startedAtRevision: 7,
        approval: expect.any(Object),
        callerIsLive: expect.any(Function),
        runAsOwner: expect.any(Function),
      });
    });

    it('gives each of two overlapping Open requests the revision of its own click', async () => {
      const first = deferredUpload();
      const second = deferredUpload();
      file.openLoadImageDialog.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const slow = { fileName: 'slow.png', image: {} as HTMLImageElement };
      const fast = { fileName: 'fast.png', image: {} as HTMLImageElement };
      importRevision.current = 3;
      renderHeader();

      await clickFileMenuItem('header-file-open-button');
      await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(1));
      await clickFileMenuItem('header-file-open-button');
      await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(2));
      await act(async () => {
        second.resolve(fast);
      });
      // The fast request opened its document, which is a replacement that began after the slow click.
      importRevision.current = 4;
      await act(async () => {
        first.resolve(slow);
      });

      await waitFor(() => expect(app.setImageFromUpload).toHaveBeenCalledTimes(2));
      expect(app.setImageFromUpload).toHaveBeenNthCalledWith(1, fast, {
        startedAtRevision: 3,
        approval: expect.any(Object),
        callerIsLive: expect.any(Function),
        runAsOwner: expect.any(Function),
      });
      expect(app.setImageFromUpload).toHaveBeenNthCalledWith(2, slow, {
        startedAtRevision: 3,
        approval: expect.any(Object),
        callerIsLive: expect.any(Function),
        runAsOwner: expect.any(Function),
      });
    });

    it('takes the revision before the discard prompt, so a replacement during it overtakes the Open', async () => {
      storeState.hasUnsavedChanges = true;
      const upload = { fileName: 'picked.png', image: {} as HTMLImageElement };
      file.openLoadImageDialog.mockResolvedValue(upload);
      importRevision.current = 5;
      renderHeader();

      await openDiscardPrompt('header-file-open-button');
      importRevision.current = 6;
      await acceptDiscard();

      await waitFor(() => expect(app.setImageFromUpload).toHaveBeenCalledTimes(1));
      expect(app.setImageFromUpload).toHaveBeenCalledWith(upload, {
        startedAtRevision: 5,
        approval: expect.any(Object),
        callerIsLive: expect.any(Function),
        runAsOwner: expect.any(Function),
      });
    });
  });

  it('does not ask for confirmation when neither unsaved changes nor pending text exist', async () => {
    file.openLoadImageDialog.mockResolvedValue(null);
    renderHeader();

    await clickFileMenuItem('header-file-open-button');

    // There is no clean-document branch to test at the call site any more: `confirmDiscard`
    // answers `true` itself when nothing can be lost, so the claim becomes "no prompt
    // appeared and the action went through anyway". Both halves are load-bearing — a prompt
    // would be waiting for an answer the test never gives, which is also why the picker
    // being reached at all proves nothing was blocking it.
    await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('asks for confirmation when the text tool holds an uncommitted draft', async () => {
    storeState.currentArgs = {
      current: {
        toolName: 'text',
        text: 'draft',
        rect: { x: 0, y: 0, width: 10, height: 10 },
      },
    } as unknown as { current: ToolArgs };
    file.openLoadImageDialog.mockResolvedValue(null);
    renderHeader();

    const dialog = await openDiscardPrompt('header-file-open-button');

    expect(dialog).toHaveAccessibleDescription(OPEN_CONFIRM_MESSAGE);
    await declineDiscard();
    expect(file.openLoadImageDialog).not.toHaveBeenCalled();
    // Declining the discard dismisses the menu, same as New: the close is no longer after
    // the branch that returns early.
    expect(screen.queryByTestId('header-file-open-button')).toBeNull();
  });

  it('does not ask for confirmation when the text tool holds an empty draft', async () => {
    storeState.currentArgs = {
      current: { toolName: 'text', text: '', rect: { x: 0, y: 0, width: 10, height: 10 } },
    } as unknown as { current: ToolArgs };
    file.openLoadImageDialog.mockResolvedValue(null);
    renderHeader();

    await clickFileMenuItem('header-file-open-button');

    // Same shape as the test above: no prompt, and the action proceeded. A text box the
    // user typed nothing into is not work, so it must not be worth a prompt.
    await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('keeps the current document when the file picker is cancelled', async () => {
    storeState.hasUnsavedChanges = true;
    file.openLoadImageDialog.mockResolvedValue(null);
    renderHeader();

    await openDiscardPrompt('header-file-open-button');
    // The discard is accepted and the picker that follows is cancelled, so the document is
    // still the one it was.
    await acceptDiscard();

    await waitFor(() => expect(file.openLoadImageDialog).toHaveBeenCalledTimes(1));
    expect(app.setImageFromUpload).not.toHaveBeenCalled();
    expect(screen.queryByTestId('header-file-open-button')).toBeNull();
  });

  it('logs the Error when loading rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    file.openLoadImageDialog.mockRejectedValue(new Error('read failed'));
    renderHeader();

    await clickFileMenuItem('header-file-open-button');

    await waitFor(() => expect(consoleError).toHaveBeenCalledWith('Unable to open document', expect.any(Error)));
    expect(app.setImageFromUpload).not.toHaveBeenCalled();
  });

  it('passes a non-Error rejection through to the console unchanged', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    file.openLoadImageDialog.mockRejectedValue({ code: 42 });
    renderHeader();

    await clickFileMenuItem('header-file-open-button');

    await waitFor(() => expect(consoleError).toHaveBeenCalledExactlyOnceWith('Unable to open document', { code: 42 }));
  });
});

describe('DesktopHeader File > Save', () => {
  beforeEach(() => {
    storeState.canvasRef = { current: document.createElement('canvas') };
    storeState.documentFrame = { x: 5, y: 6, width: 800, height: 600 };
  });

  it('commits the dirty tool and forwards the full export payload to the save dialog', async () => {
    const response = { fileName: 'test (copy)', format: 'image/png' };
    file.openSaveImageDialog.mockResolvedValue(response);
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    expect(layers.commitDirtyTool).toHaveBeenCalledTimes(1);
    expect(file.openSaveImageDialog).toHaveBeenCalledExactlyOnceWith({
      fileName: 'test.png',
      layers: committedLayers,
      size: { width: 800, height: 600 },
      documentFrame: { x: 5, y: 6, width: 800, height: 600 },
    });
    // The payload deliberately carries NO canvas. Export renders its own document-
    // resolution surface from `layers` + `documentFrame`, so handing it the display
    // canvas would be the coupling `src/contexts/export-canvas.ts` exists to remove.
    expect(file.openSaveImageDialog.mock.calls[0][0]).not.toHaveProperty('canvas');
    expect(app.handleImageSave).toHaveBeenCalledExactlyOnceWith(response);
    expect(screen.queryByTestId('header-file-save-button')).toBeNull();
  });

  it('never asks for confirmation before saving', async () => {
    storeState.hasUnsavedChanges = true;
    file.openSaveImageDialog.mockResolvedValue(null);
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    // A document with unsaved changes is exactly the case where New and Open do prompt, so
    // the dirtiness here is what makes the absence meaningful: the discard guard is in the
    // provider above this button and Save never consults it. Reaching the save dialog with
    // no `confirm-dialog` in the tree is the whole claim.
    await waitFor(() => expect(file.openSaveImageDialog).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('does not save when the save dialog is dismissed', async () => {
    file.openSaveImageDialog.mockResolvedValue(null);
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    expect(app.handleImageSave).not.toHaveBeenCalled();
    expect(screen.queryByTestId('header-file-save-button')).toBeNull();
  });

  it('does nothing when there is no image', async () => {
    storeState.hasImage = false;
    file.openSaveImageDialog.mockResolvedValue({ fileName: 'test (copy)', format: 'image/png' });
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    expect(layers.commitDirtyTool).not.toHaveBeenCalled();
    expect(file.openSaveImageDialog).not.toHaveBeenCalled();
    expect(app.handleImageSave).not.toHaveBeenCalled();
  });

  it('exports with no canvas ref attached, because the export surface is rendered independently', async () => {
    // This test USED TO read "does nothing when the canvas ref has not been attached yet",
    // pinning the opposite: that a null `canvasRef.current` suppressed the export
    // entirely. That was the coupling — export encoded whatever the visible canvas held —
    // and it is what `src/contexts/export-canvas.ts` removes. `hasImage` remains the guard
    // for "there is no document to export" and is pinned by the test above.
    storeState.canvasRef = { current: null };
    file.openSaveImageDialog.mockResolvedValue({ fileName: 'test (copy)', format: 'image/png' });
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    expect(layers.commitDirtyTool).toHaveBeenCalledTimes(1);
    expect(file.openSaveImageDialog).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fileName: 'test.png', layers: committedLayers })
    );
  });

  it('logs when the save dialog rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    file.openSaveImageDialog.mockRejectedValue(new Error('encoder died'));
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    expect(consoleError).toHaveBeenCalledWith('Unable to prepare document export', expect.any(Error));
    expect(app.handleImageSave).not.toHaveBeenCalled();
  });

  it('logs when committing the dirty tool throws before the dialog opens', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    layers.commitDirtyTool.mockImplementation(() => {
      throw new Error('commit failed');
    });
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    expect(consoleError).toHaveBeenCalledWith('Unable to prepare document export', expect.any(Error));
    expect(file.openSaveImageDialog).not.toHaveBeenCalled();
  });

  it('passes a non-Error rejection through to the console unchanged', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    file.openSaveImageDialog.mockRejectedValue('disk offline');
    renderHeader();

    await clickFileMenuItem('header-file-save-button');

    expect(consoleError).toHaveBeenCalledExactlyOnceWith('Unable to prepare document export', 'disk offline');
  });
});

describe('DesktopHeader history controls', () => {
  it('disables both history buttons when nothing can be undone or redone', () => {
    renderHeader();

    expect((screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('enables undo and redo independently as history allows', () => {
    history.canUndo.mockReturnValue(true);
    renderHeader();

    expect((screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('undoes through the header undo button when the tool is clean', () => {
    history.canUndo.mockReturnValue(true);
    renderHeader();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    expect(history.undo).toHaveBeenCalledTimes(1);
  });

  it('redoes through the header redo button when history allows it', () => {
    history.canRedo.mockReturnValue(true);
    renderHeader();

    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));

    expect(history.redo).toHaveBeenCalledTimes(1);
  });
});

describe('DesktopHeader View menu edge cases', () => {
  it('closes the View menu when Escape is pressed', () => {
    renderHeader();

    openMenu('View');
    expect(screen.getByTestId('header-view-menu')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByTestId('header-view-menu')).toBeNull();
  });

  it('disables View menu items when no image is open', () => {
    storeState.hasImage = false;
    renderHeader();

    openMenu('View');

    expect(screen.getByTestId('view-menu-zoom-in-button')).toBeDisabled();
    expect(screen.getByTestId('view-menu-zoom-out-button')).toBeDisabled();
    expect(screen.getByTestId('view-menu-fit-on-screen-button')).toBeDisabled();
    expect(screen.getByTestId('view-menu-100-percent-button')).toBeDisabled();
  });

  it('View menu items are enabled when an image is open', () => {
    storeState.hasImage = true;
    renderHeader();

    openMenu('View');

    expect(screen.getByTestId('view-menu-zoom-in-button')).not.toBeDisabled();
    expect(screen.getByTestId('view-menu-zoom-out-button')).not.toBeDisabled();
    expect(screen.getByTestId('view-menu-fit-on-screen-button')).not.toBeDisabled();
    expect(screen.getByTestId('view-menu-100-percent-button')).not.toBeDisabled();
  });

  it('Fit on Screen respects fitToScreen false state and toggles it to true', () => {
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
    renderHeader();

    openMenu('View');
    fireEvent.click(screen.getByTestId('view-menu-fit-on-screen-button'));

    expect(storeState.setViewState).toHaveBeenCalledWith({
      ...DEFAULT_VIEW_STATE,
      scrubbyZoomEnabled: false,
      showPixelGrid: false,
    });
  });

  it('100% command works correctly with non-zero pan and rotation', () => {
    storeState.viewState = {
      panX: 200,
      panY: 150,
      zoom: 3,
      fitScaleCompensation: 1,
      rotation: 45,
      fitToScreen: false,
    };
    renderHeader();

    openMenu('View');
    fireEvent.click(screen.getByTestId('view-menu-100-percent-button'));

    expect(storeState.setViewState).toHaveBeenCalledWith({
      panX: 0,
      panY: 0,
      zoom: 2,
      fitScaleCompensation: 1,
      rotation: 0,
      minimumZoomOverride: undefined,
    });
  });

  it('View menu closes when clicking outside after opening', () => {
    renderHeader();

    openMenu('View');
    expect(screen.getByTestId('header-view-menu')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);

    expect(screen.queryByTestId('header-view-menu')).toBeNull();
  });
});

// PEWORK-1769: the audit of the whole menu bar, kept as a test. With no image open, only the commands that need no document
// stay enabled. A new menu command is therefore disabled without one, or is added to this list deliberately.
describe('the menu bar with no image open (PEWORK-1769)', () => {
  const HOSTS = ['File', 'Tools', 'Image', 'Select', 'Filter', 'Edit', 'View', 'Window'] as const;
  const NEEDS_NO_DOCUMENT = ['header-file-new-button', 'header-file-open-button', 'window-menu-reset-workspace-button'];

  beforeEach(() => {
    visibilityFlags.toolsMenu = true;
    visibilityFlags.experimentalTools = true;
  });
  afterEach(() => {
    visibilityFlags.toolsMenu = false;
    visibilityFlags.experimentalTools = false;
  });

  const hostButton = (name: string) => screen.getByRole('button', { name, expanded: false });

  /** Every command of every host, submenus expanded. A submenu opener is not a command, so it is expanded and left out. */
  const collectCommands = () => {
    const commands = new Map<string, boolean>();
    for (const host of HOSTS) {
      const opener = hostButton(host);
      fireEvent.click(opener);
      const menu = screen.getByTestId(`header-${host.toLowerCase()}-menu`);
      const openers = within(menu)
        .queryAllByRole('button')
        .filter((button) => button.getAttribute('aria-haspopup') === 'true');
      const read = () => {
        for (const button of within(menu).queryAllByRole('button')) {
          if (button.getAttribute('aria-haspopup') === 'true') continue;
          // Keyed by test id, so a command without one is named here instead of being folded into the next.
          const id = button.getAttribute('data-testid');
          expect(id, button.textContent ?? '').not.toBeNull();
          commands.set(id!, !(button as HTMLButtonElement).disabled);
        }
      };
      read();
      // One submenu is open at a time, so each is read while it is.
      for (const submenu of openers) {
        fireEvent.click(submenu);
        read();
      }
      fireEvent.click(opener);
    }
    return commands;
  };

  const enabledOf = (commands: Map<string, boolean>) =>
    [...commands].filter(([, enabled]) => enabled).map(([id]) => id);

  it('disables every command that needs a document, in every menu and submenu', () => {
    storeState.hasImage = false;
    renderHeader();

    expect(screen.queryByRole('button', { name: 'Help', expanded: false })).not.toBeInTheDocument();
    const commands = collectCommands();

    expect(enabledOf(commands).sort()).toEqual([...NEEDS_NO_DOCUMENT].sort());
    // The walk reached the submenus and the flagged menu: without these the list above would pass on less than the whole bar.
    expect([...commands.keys()]).toEqual(
      expect.arrayContaining([
        'header-file-save-button',
        'tools-menu-draw-button',
        'image-menu-adjustments-brightness-contrast-button',
        'image-menu-adjustments-invert-button',
        'filter-menu-gaussian-blur-button',
        'edit-menu-free-transform-button',
      ])
    );
  });

  it('does nothing when a disabled command is clicked', () => {
    storeState.hasImage = false;
    renderHeader();

    for (const [host, submenu, item] of [
      ['File', null, 'header-file-save-button'],
      ['Tools', null, 'tools-menu-draw-button'],
      ['Image', 'image-menu-adjustments-button', 'image-menu-adjustments-brightness-contrast-button'],
      ['Image', 'image-menu-adjustments-button', 'image-menu-adjustments-invert-button'],
      ['Edit', null, 'edit-menu-free-transform-button'],
    ] as const) {
      const opener = hostButton(host);
      fireEvent.click(opener);
      if (submenu) fireEvent.click(screen.getByTestId(submenu));
      fireEvent.click(screen.getByTestId(item));
      fireEvent.click(opener);
    }

    expect(app.goToTool).not.toHaveBeenCalled();
    expect(invertActiveLayer).not.toHaveBeenCalled();
    expect(layers.commitDirtyTool).not.toHaveBeenCalled();
    expect(file.openSaveImageDialog).not.toHaveBeenCalled();
  });

  it('follows the last document closing and the next one opening while a menu is up', () => {
    const view = renderHeader();
    openMenu('Edit');
    const item = () => screen.getByTestId('edit-menu-free-transform-button');
    const rerender = () =>
      view.rerender(
        <SecondPhotoOpenContext.Provider
          value={{
            enabled: false,
            available: false,
            busy: false,
            unavailableReason: SECOND_PHOTO_UNAVAILABLE_REASON,
            openPicker: vi.fn(),
            newPhoto: vi.fn(),
          }}
        >
          <UnsavedChangesProvider>
            <DesktopHeader />
          </UnsavedChangesProvider>
        </SecondPhotoOpenContext.Provider>
      );
    expect(item()).not.toBeDisabled();

    storeState.hasImage = false;
    rerender();
    expect(item()).toBeDisabled();

    storeState.hasImage = true;
    rerender();
    expect(item()).not.toBeDisabled();
  });

  it('enables them again with an image', () => {
    renderHeader();

    const commands = collectCommands();

    for (const id of [
      'header-file-save-button',
      'tools-menu-draw-button',
      'image-menu-adjustments-brightness-contrast-button',
      'image-menu-adjustments-invert-button',
      'edit-menu-free-transform-button',
      'view-menu-zoom-in-button',
    ])
      expect(commands.get(id), id).toBe(true);
  });
});
