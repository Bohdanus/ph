/**
 * PROPOSED (independent review of PEWORK-1075). Paste as src/contexts/__tests__/save-dialog-live-store-matrix.test.tsx.
 * Passes at 8e48be410 (HEAD). Written to kill the mutants of the freshness guard that the card's own 25 tests and the
 * neighbouring FileProvider suites let survive: each document-version field on its own (documentRevision,
 * branchRevision, store size/frame, presentationBounds), the registration contract of the bridge (registered once, not
 * re-registered on a re-render of FileProvider or of the bridge, the reader follows the latest store object).
 *
 * Same composition as save-dialog-live-store-bridge.test.tsx: REAL FileProvider, bridge and SaveDialog; MOCKED store
 * context, encoder sinks, canvas renderer. The store is reachable ONLY through the bridge (the real app's composition).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useContext, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type FileContextType, FileProvider, useFile } from '../useFile.tsx';
import {
  SaveDialogLiveStoreBridge,
  SaveDialogLiveStoreContext,
  type ConnectLiveStore,
} from '../save-dialog-live-store.tsx';
import { downloadBlob, saveImageToDisk } from '../image-load-save-utils.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { Size } from '../general-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { StoreData } from '../StoreContext.tsx';

const stores = vi.hoisted(() => ({ ancestor: null as unknown, bridged: null as unknown }));

vi.mock('../StoreContext.tsx', () => ({
  useOptionalStore: () => stores.ancestor,
  useStore: () => stores.bridged,
  getForceLegacyMode: () => false,
}));
vi.mock('../export-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../export-canvas.ts')>();
  return {
    ...actual,
    renderExportCanvas: vi.fn((_: LayersRecord, exportSize: Size, exportFrame?: DocumentFrame) => {
      const canvas = document.createElement('canvas');
      canvas.width = exportFrame?.width ?? exportSize.width;
      canvas.height = exportFrame?.height ?? exportSize.height;
      return canvas;
    }),
  };
});
vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));

const REOPEN_GUIDANCE = /Close and reopen it before exporting/;

const filesRef = { current: null as FileContextType | null };
function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

const size: Size = { width: 40, height: 30 };
const frame: DocumentFrame = { x: 0, y: 0, width: 40, height: 30 };

function layer(id: string, order: number, overrides: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    bitmap: null,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 2, y: 3, width: 10, height: 8 },
    presentationBounds: null,
    operations: [],
    ...overrides,
  } as Layer;
}

/** A store with no durable document: the bridge can only ever lead to the legacy route anyway. */
function baseState(layers: LayersRecord = { 'layer-a': layer('layer-a', 0) }): StoreData {
  return {
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 1,
    historyIndex: 0,
    history: [],
    layers,
    totalSize: size,
    documentFrame: frame,
    activeLayerId: 'layer-a',
    hasUnsavedChanges: true,
    fileName: 'x.png',
    durableStatus: 'stale',
  } as unknown as StoreData;
}

/** A context value whose `getCurrentState` reads whatever the slot holds now, like the real store's ref. */
function storeValue(state: StoreData) {
  const exposed = {
    ...state,
    getCurrentState: () => ((stores.bridged as [StoreData] | null)?.[0] ?? exposed) as StoreData,
  };
  return [exposed, vi.fn()] as const;
}

/** A store whose `getCurrentState` is pinned to its own state: a NEW object is a NEW answer. */
function pinnedStoreValue(state: StoreData) {
  const exposed: StoreData & { getCurrentState: () => StoreData } = { ...state, getCurrentState: () => exposed };
  return [exposed, vi.fn()] as const;
}

function Tree({ bridge = true, children }: { bridge?: boolean; children?: ReactNode }) {
  return (
    <FileProvider>
      {bridge && <SaveDialogLiveStoreBridge />}
      {children}
      <Consumer />
    </FileProvider>
  );
}

function openDialog(layers: LayersRecord, input: { size?: Size; documentFrame?: DocumentFrame } = {}) {
  act(() => {
    void filesRef.current!.openSaveImageDialog({
      fileName: 'x.png',
      layers,
      size: input.size ?? size,
      documentFrame: input.documentFrame ?? frame,
    });
  });
}

const press = () => fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

afterEach(() => {
  stores.ancestor = null;
  stores.bridged = null;
  filesRef.current = null;
  vi.clearAllMocks();
});

type Change = {
  name: string;
  change: (state: StoreData) => StoreData;
  outcome: 'refuse' | 'save';
};

const matrix: Change[] = [
  // Not a change at all: the export goes through, from the live records.
  { name: 'nothing changes', change: (s) => s, outcome: 'save' },
  // Each document-version field ALONE. The real store moves several together, which hides a dropped comparison.
  { name: 'documentId alone', change: (s) => ({ ...s, documentId: 'doc-2' }) as StoreData, outcome: 'refuse' },
  {
    name: 'documentRevision alone',
    change: (s) => ({ ...s, documentRevision: s.documentRevision + 1 }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'branchRevision alone',
    change: (s) => ({ ...s, branchRevision: s.branchRevision + 1 }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'historyIndex alone',
    change: (s) => ({ ...s, historyIndex: s.historyIndex + 1 }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'totalSize.width alone',
    change: (s) => ({ ...s, totalSize: { ...s.totalSize, width: 41 } }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'totalSize.height alone',
    change: (s) => ({ ...s, totalSize: { ...s.totalSize, height: 31 } }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'documentFrame.x alone',
    change: (s) => ({ ...s, documentFrame: { ...s.documentFrame, x: 1 } }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'documentFrame.y alone',
    change: (s) => ({ ...s, documentFrame: { ...s.documentFrame, y: 1 } }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'a layer property (opacity) alone',
    change: (s) => ({ ...s, layers: { 'layer-a': layer('layer-a', 0, { opacity: 0.5 }) } }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'a layer is added',
    change: (s) => ({ ...s, layers: { ...s.layers, 'layer-z': layer('layer-z', 1) } }) as StoreData,
    outcome: 'refuse',
  },
  {
    name: 'presentationBounds alone (geometry of the disposable cache moved)',
    change: (s) =>
      ({
        ...s,
        layers: { 'layer-a': layer('layer-a', 0, { presentationBounds: { x: 0, y: 0, width: 5, height: 5 } }) },
      }) as StoreData,
    outcome: 'refuse',
  },
  // Fields the guard deliberately does not compare: the export is still the accepted document.
  {
    name: 'hasUnsavedChanges alone',
    change: (s) => ({ ...s, hasUnsavedChanges: !s.hasUnsavedChanges }) as StoreData,
    outcome: 'save',
  },
  { name: 'fileName alone', change: (s) => ({ ...s, fileName: 'other.png' }) as StoreData, outcome: 'save' },
  { name: 'activeLayerId alone', change: (s) => ({ ...s, activeLayerId: 'layer-q' }) as StoreData, outcome: 'save' },
  {
    name: 'only the disposable presentation cache (tmpCanvas -> bitmap, same bounds)',
    change: (s) =>
      ({
        ...s,
        layers: {
          'layer-a': layer('layer-a', 0, { bitmap: document.createElement('canvas') as unknown as ImageBitmap }),
        },
      }) as StoreData,
    outcome: 'save',
  },
];

describe('the document-version fields, one at a time, through the bridge (the real app composition)', () => {
  for (const { name, change, outcome } of matrix) {
    it(`${outcome === 'refuse' ? 'REFUSES' : 'exports'}: ${name}`, async () => {
      const opened = baseState();
      stores.bridged = storeValue(opened);
      render(<Tree />);
      openDialog(opened.layers);
      const changed = change(opened);
      stores.bridged = storeValue(changed);
      press();

      if (outcome === 'refuse') {
        expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
        expect(renderExportCanvas).not.toHaveBeenCalled();
        expect(saveImageToDisk).not.toHaveBeenCalled();
        expect(downloadBlob).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
        expect(screen.queryByTestId('save-dialog-error')).toBeNull();
        // The export reads the LIVE records, never the staged ones.
        expect(vi.mocked(renderExportCanvas).mock.calls[0]![0]).toBe(changed.layers);
      }
    });
  }
});

describe('the caller hands Save something other than the live document', () => {
  it('REFUSES a staged size that differs from the live document at open time, with nothing changing afterwards', async () => {
    const opened = baseState();
    stores.bridged = storeValue(opened);
    render(<Tree />);
    openDialog(opened.layers, { size: { width: 41, height: 30 } });
    press();
    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('REFUSES a staged height that differs from the live document at open time', async () => {
    const opened = baseState();
    stores.bridged = storeValue(opened);
    render(<Tree />);
    openDialog(opened.layers, { size: { width: 40, height: 31 } });
    press();
    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('REFUSES a staged frame that differs from the document frame at open time', async () => {
    const opened = baseState();
    stores.bridged = storeValue(opened);
    render(<Tree />);
    openDialog(opened.layers, { documentFrame: { ...frame, x: 3 } });
    press();
    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('REFUSES a store that is resized to the size the caller staged (the open-time size is what counts)', async () => {
    const opened = baseState();
    stores.bridged = storeValue(opened);
    render(<Tree />);
    // The caller staged 41 x 30 while the document was 40 x 30; the document then becomes 41 x 30 itself.
    openDialog(opened.layers, { size: { width: 41, height: 30 }, documentFrame: frame });
    stores.bridged = storeValue({ ...opened, totalSize: { width: 41, height: 30 } } as StoreData);
    press();
    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('REFUSES a store that is resized in height to the height the caller staged', async () => {
    const opened = baseState();
    stores.bridged = storeValue(opened);
    render(<Tree />);
    openDialog(opened.layers, { size: { width: 40, height: 31 }, documentFrame: frame });
    stores.bridged = storeValue({ ...opened, totalSize: { width: 40, height: 31 } } as StoreData);
    press();
    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });
});

describe('the bridge registration contract', () => {
  /** Wraps the real bridge so the test sees every connect and disconnect the bridge asks FileProvider for. */
  function SpiedBridge({ log }: { log: string[] }) {
    const connect = useContext(SaveDialogLiveStoreContext);
    const spied = useMemo<ConnectLiveStore | null>(
      () =>
        connect === null
          ? null
          : (reader) => {
              log.push('connect');
              const disconnect = connect(reader);
              return () => {
                log.push('disconnect');
                disconnect();
              };
            },
      [connect, log]
    );
    return (
      <SaveDialogLiveStoreContext.Provider value={spied}>
        <SaveDialogLiveStoreBridge />
      </SaveDialogLiveStoreContext.Provider>
    );
  }

  it('registers once; FileProvider re-renders (dialog open, close), store changes and parent re-renders do not re-register; unmount unregisters once', async () => {
    const log: string[] = [];
    const opened = baseState();
    stores.bridged = storeValue(opened);
    const { rerender, unmount } = render(
      <Tree bridge={false}>
        <SpiedBridge log={log} />
      </Tree>
    );
    expect(log).toEqual(['connect']);

    openDialog(opened.layers); // FileProvider state changes: it re-renders
    expect(screen.getByTestId('save-dialog')).toBeInTheDocument();
    stores.bridged = storeValue({ ...opened, historyIndex: 5 } as StoreData); // a new store object, as after a dispatch
    rerender(
      <Tree bridge={false}>
        <SpiedBridge log={log} />
      </Tree>
    );
    fireEvent.click(screen.getByTestId('save-dialog-cancel-button')); // FileProvider re-renders again
    await waitFor(() => expect(screen.queryByTestId('save-dialog')).toBeNull());
    expect(log).toEqual(['connect']);

    unmount();
    expect(log).toEqual(['connect', 'disconnect']);
  });

  it('the reader follows the LATEST store object the bridge rendered with, not the first one', async () => {
    const opened = baseState();
    stores.bridged = pinnedStoreValue(opened);
    const { rerender } = render(<Tree />);
    openDialog(opened.layers);
    // A re-render hands the bridge a new store object whose own answer is a moved document.
    stores.bridged = pinnedStoreValue({ ...opened, historyIndex: 1 } as StoreData);
    rerender(<Tree />);
    press();

    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('a dialog opened after the bridge reconnected sees the new reader, not a stale one', async () => {
    const opened = baseState();
    stores.bridged = storeValue(opened);
    const { rerender } = render(<Tree />);
    rerender(<Tree bridge={false} />); // disconnect
    rerender(<Tree />); // reconnect (a fresh bridge instance)
    openDialog(opened.layers);
    stores.bridged = storeValue({ ...opened, historyIndex: 1 } as StoreData);
    press();

    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(REOPEN_GUIDANCE);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });
});
