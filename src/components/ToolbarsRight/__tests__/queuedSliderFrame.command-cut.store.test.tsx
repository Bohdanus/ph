import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoSaveProvider } from '../../../contexts/AutoSaveContext.tsx';
import { PanelLayoutProvider } from '../../../contexts/PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../../../contexts/RightPanelVisibility.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { FileProvider, type ImageSaveInput } from '../../../contexts/useFile.tsx';
import { useApp } from '../../../hooks/useApp.ts';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import { CanvasFilterUnsupportedError, overrideCanvasFilterSupport } from '../../../util/canvas-filter.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import DesktopHeader from '../../DesktopHeader/DesktopHeader.tsx';
import Main from '../../Main/Main.tsx';
import Levels from '../Levels/Levels.tsx';

const captured = vi.hoisted(() => ({ inputs: [] as Array<import('../../../contexts/useFile.tsx').ImageSaveInput> }));
vi.mock('../../../contexts/useFile.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useFile.tsx')>();
  return {
    ...actual,
    useFile: () => {
      const file = actual.useFile();
      return {
        ...file,
        openSaveImageDialog: (input: ImageSaveInput) => {
          captured.inputs.push(input);
          return file.openSaveImageDialog(input);
        },
      };
    },
  };
});
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

const probe = {} as {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  app: ReturnType<typeof useApp>;
  tool: ReturnType<typeof useCurrentTool>;
};
function Probe() {
  const [store, dispatch] = useStore();
  const app = useApp();
  const tool = useCurrentTool();
  useLayoutEffect(() => {
    Object.assign(probe, { store, dispatch, app, tool });
  });
  return null;
}
function ActiveLevels() {
  const [{ toolName }] = useStore();
  return toolName === 'levels' ? <Levels /> : null;
}
let queued: Map<number, FrameRequestCallback>;
let nextId: number;
const runFrames = () =>
  act(() => {
    const callbacks = [...queued.values()];
    queued.clear();
    callbacks.forEach((f) => f(0));
  });
const flush = () => act(async () => {});
const current = () => probe.store.getCurrentState();
const slider = (value: number) =>
  fireEvent.change(document.querySelector('#brightness-slider')!, { target: { value: String(value) } });
const save = () => {
  if (!screen.queryByTestId('header-file-save-button')) fireEvent.click(screen.getByTestId('header-file-menu-button'));
  fireEvent.click(screen.getByTestId('header-file-save-button'));
};

beforeEach(async () => {
  localStorage.clear();
  captured.inputs.length = 0;
  Object.assign(lastSavedSettings.levels, defaultSettings.levels);
  overrideCanvasFilterSupport(true);
  queued = new Map();
  nextId = 0;
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => {
    queued.set(++nextId, f);
    return nextId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void queued.delete(id));
  render(
    <FileProvider>
      <StoreProvider>
        <UnsavedChangesProvider>
          <KeyboardEventsProvider>
            <CurrentToolProvider>
              <AutoSaveProvider>
                <PanelLayoutProvider>
                  <RightPanelVisibilityProvider>
                    <Probe />
                    <DesktopHeader />
                    <ActiveLevels />
                    <Main />
                  </RightPanelVisibilityProvider>
                </PanelLayoutProvider>
              </AutoSaveProvider>
            </CurrentToolProvider>
          </KeyboardEventsProvider>
        </UnsavedChangesProvider>
      </StoreProvider>
    </FileProvider>
  );
  await flush();
  act(() =>
    probe.app.setBlankImage({ color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true })
  );
  await flush();
  act(() => probe.dispatch({ type: 'SET_TOOL_NAME', payload: 'levels' }));
  await flush();
  runFrames();
});
afterEach(() => {
  cleanup();
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Save receives the real FileProvider input; the wrapper above only observes it and
// delegates immediately. Operations are the actual retained layer edits, not a
// pixel oracle; browser rendering and encoding still need separate qualification.
const exportedBrightness = () =>
  captured.inputs.flatMap((input) =>
    Object.values(input.layers).flatMap((layer) =>
      layer.operations.map((operation) =>
        'args' in operation ? (operation.args as { brightness?: number }).brightness : undefined
      )
    )
  );
const previewBrightness = () =>
  Object.values(probe.store.previewLayers.current).flatMap((preview) =>
    preview.layer.operations.map((operation) =>
      'args' in operation ? (operation.args as { brightness?: number }).brightness : undefined
    )
  );

describe('Save while a Levels slider frame waits', () => {
  it('saves an already applied final value exactly once', () => {
    slider(30);
    runFrames();
    expect(previewBrightness()).toEqual([30]);
    save();
    expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
    expect(exportedBrightness()).toEqual([30]);
    expect(current().historyIndex).toBe(1);
    runFrames();
    expect(Object.keys(probe.store.previewLayers.current)).toHaveLength(0);
    expect(current().historyIndex).toBe(1);
  });

  it('includes the queued value, or refuses Save without losing it', () => {
    slider(20);
    expect(queued.size).toBeGreaterThan(0);
    save();
    if (screen.queryByTestId('save-dialog')) {
      const exported = exportedBrightness();
      const historyAtSave = current().historyIndex;
      runFrames();
      expect({
        exported,
        historyAtSave,
        latePreview: previewBrightness(),
        historyAfterFrame: current().historyIndex,
      }).toEqual({ exported: [20], historyAtSave: 1, latePreview: [], historyAfterFrame: 1 });
    } else {
      expect(captured.inputs).toHaveLength(0);
      expect(current().historyIndex).toBe(0);
      runFrames();
      expect(previewBrightness()).toEqual([20]);
      save();
      expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
      expect(exportedBrightness()).toEqual([20]);
      expect(current().historyIndex).toBe(1);
    }
  });

  it('saves the final value rather than the earlier staged value', () => {
    slider(20);
    runFrames();
    expect(previewBrightness()).toEqual([20]);
    slider(30);
    save();
    if (screen.queryByTestId('save-dialog')) {
      const exported = exportedBrightness();
      const historyAtSave = current().historyIndex;
      runFrames();
      expect({
        exported,
        historyAtSave,
        latePreview: previewBrightness(),
        historyAfterFrame: current().historyIndex,
      }).toEqual({ exported: [30], historyAtSave: 1, latePreview: [], historyAfterFrame: 1 });
    } else {
      expect(captured.inputs).toHaveLength(0);
      expect(current().historyIndex).toBe(0);
      runFrames();
      expect(previewBrightness()).toEqual([30]);
      save();
      expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
      expect(exportedBrightness()).toEqual([30]);
      expect(current().historyIndex).toBe(1);
    }
  });

  it('retains the newer value when its preview is refused, for one fresh Save after recovery', () => {
    slider(20);
    runFrames();
    expect(previewBrightness()).toEqual([20]);
    slider(30);

    // Controlled platform refusal: the real preview path checks this support flag.
    // The target stays live; no layer or document switch invalidates the intent.
    overrideCanvasFilterSupport(false);
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
    runFrames();
    expect(diagnostics).toHaveBeenCalledWith(expect.any(CanvasFilterUnsupportedError));
    expect(previewBrightness()).toEqual([20]);
    expect(current().historyIndex).toBe(0);

    overrideCanvasFilterSupport(true);
    save();
    if (!screen.queryByTestId('save-dialog')) {
      expect(captured.inputs).toHaveLength(0);
      expect(current().historyIndex).toBe(0);
      runFrames();
      expect(previewBrightness()).toEqual([30]);
      save();
    }
    expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
    expect(exportedBrightness()).toEqual([30]);
    expect(current().historyIndex).toBe(1);
    runFrames();
    expect(previewBrightness()).toEqual([]);
    expect(current().historyIndex).toBe(1);
  });

  it('commits the queued value or refuses a tool switch without losing it', () => {
    slider(20);
    let switched = false;
    act(() => {
      switched = probe.app.goToTool('reposition');
    });
    if (switched) {
      expect(current().toolName).toBe('reposition');
      expect(
        Object.values(current().layers).flatMap((layer) =>
          layer.operations.map((operation) =>
            'args' in operation ? (operation.args as { brightness?: number }).brightness : undefined
          )
        )
      ).toEqual([20]);
      expect(current().historyIndex).toBe(1);
      runFrames();
      expect(current().historyIndex).toBe(1);
    } else {
      expect(current().toolName).toBe('levels');
      runFrames();
      expect(previewBrightness()).toEqual([20]);
    }
  });
});
