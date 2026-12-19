/**
 * PEWORK-1075: `SaveDialogLiveStoreBridge` feeds the Save dialog the live store WITHOUT making the durable export route
 * reachable. The fixture is a store that is fully durable-eligible (the same shape the durable parity suite exports
 * through the compositor), so the guard is tested where it matters:
 *  - POSITIVE CONTROL: from an ANCESTOR store (the pre-1075 route, unchanged) that fixture IS exported through the
 *    durable compositor, so the fixture is really eligible and the negative case is not vacuous;
 *  - through the BRIDGE only (the real app's composition), the same fixture is exported through the legacy route, and
 *    the compositor and the replay are never called;
 *  - the bridge's registration lifecycle (unmount disconnects; a stale cleanup cannot disconnect a newer bridge).
 * MOCKED: the store context (so the test chooses what each route sees), the compositor and replay (spies), the encoder
 * sinks and the canvas renderer. REAL: `FileProvider`, the bridge, the `SaveDialog` and the export decision code.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type FileContextType, FileProvider, useFile } from '../useFile.tsx';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { downloadBlob, saveImageToDisk } from '../image-load-save-utils.ts';
import { composeDurableDocument, type DurableComposite } from '../durable-compositor.ts';
import { replayDurableAtCursor, type DurableReplayResult } from '../durable-replay.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { Size } from '../general-types.ts';
import type { DurableDocument } from '../history-model.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { StoreData } from '../StoreContext.tsx';

const stores = vi.hoisted(() => ({ ancestor: null as unknown, bridged: null as unknown }));

vi.mock('../StoreContext.tsx', () => ({
  useOptionalStore: () => stores.ancestor,
  useStore: () => stores.bridged,
  getForceLegacyMode: () => false,
}));
vi.mock('../asset-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../asset-registry.ts')>();
  return { ...actual, getAssetRegistry: () => ({ getDocumentGeneration: () => 1 }) };
});
vi.mock('../durable-compositor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../durable-compositor.ts')>();
  return { ...actual, composeDurableDocument: vi.fn() };
});
vi.mock('../durable-replay.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../durable-replay.ts')>();
  return { ...actual, replayDurableAtCursor: vi.fn() };
});
vi.mock('../export-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../export-canvas.ts')>();
  return {
    ...actual,
    renderExportCanvas: vi.fn((_: LayersRecord, size: Size, frame?: DocumentFrame) => {
      const canvas = document.createElement('canvas');
      canvas.width = frame?.width ?? size.width;
      canvas.height = frame?.height ?? size.height;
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

const filesRef = { current: null as FileContextType | null };
function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

const frame = { x: 0, y: 0, width: 40, height: 30 };
const size = { width: 40, height: 30 };

/** A store the durable route accepts end to end (cursor, selector, projection and replay all agree). */
function eligibleFixture() {
  const snapshot = {
    id: 'layer-a',
    name: 'A',
    isBedrock: false,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over' as const,
    order: 0,
    pos: { x: 2, y: 3, width: 10, height: 8 },
    source: { kind: 'blank' as const, color: '#00ff00', opacity: 1, size: { width: 10, height: 8 } },
  };
  const durableDocument: DurableDocument = {
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 1,
    durableRevision: 4,
    baseline: {
      frame,
      layers: [snapshot],
      selections: { selections: [], activeSelectionId: null },
      activeLayerId: snapshot.id,
    },
    history: [],
    cursor: -1,
  };
  const replay: DurableReplayResult = {
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 1,
    durableRevision: 4,
    cursor: -1,
    frame,
    totalSize: size,
    layers: { [snapshot.id]: { snapshot, operations: [] } },
    selections: { selections: [], activeSelectionId: null },
    activeLayerId: snapshot.id,
  };
  const bitmap = document.createElement('canvas');
  const bounds = { ...snapshot.pos };
  const composite = {
    bitmap,
    frame,
    layers: {
      [snapshot.id]: {
        layerId: snapshot.id,
        bitmap,
        bounds,
        visible: true,
        opacity: 1,
        blendMode: 'source-over',
        lease: { key: snapshot.id, bitmap, byteSize: 1, metadata: bounds, release: vi.fn() },
      },
    },
    takeLayers: () => ({ layers: {}, release: vi.fn() }),
    release: vi.fn(),
  } as unknown as DurableComposite;
  const layers: LayersRecord = {
    [snapshot.id]: {
      id: snapshot.id,
      name: snapshot.name,
      isBedrock: false,
      bitmap: null,
      tmpCanvas: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { ...snapshot.pos },
      presentationBounds: null,
      operations: [],
    } as Layer,
  };
  const store = {
    durableStatus: 'current',
    durableDocument,
    historyIndex: 0,
    history: [],
    documentId: 'doc-1',
    documentRevision: 1,
    branchRevision: 1,
    layers,
    totalSize: size,
    documentFrame: frame,
    durablePresentation: { status: 'durable', cursor: -1, reason: null },
    renderSelector: {
      source: 'durable',
      documentId: 'doc-1',
      documentRevision: 1,
      branchRevision: 1,
      historyCursor: 0,
      frame,
    },
    durableRenderProjection: {
      documentId: 'doc-1',
      documentRevision: 1,
      branchRevision: 1,
      durableRevision: 4,
      historyCursor: -1,
      frame,
      status: 'durable',
      layers,
    },
  } as unknown as StoreData;
  vi.mocked(replayDurableAtCursor).mockReturnValue(replay);
  vi.mocked(composeDurableDocument).mockResolvedValue(composite);
  vi.mocked(saveImageToDisk).mockResolvedValue(undefined);
  return { store, layers };
}

/** A context value whose `getCurrentState` reads whatever the slot holds now, like the real store's ref. */
function storeValue(slot: 'ancestor' | 'bridged', store: StoreData) {
  const exposed = {
    ...store,
    getCurrentState: () => ((stores[slot] as [StoreData] | null)?.[0] ?? exposed) as StoreData,
  };
  return [exposed, vi.fn()] as const;
}

function openAndSave(layers: LayersRecord) {
  act(() => {
    void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
  });
  fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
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

afterEach(() => {
  stores.ancestor = null;
  stores.bridged = null;
  filesRef.current = null;
  vi.clearAllMocks();
});

describe('the bridge does not make durable export reachable (PEWORK-269 rollout unchanged)', () => {
  it('POSITIVE CONTROL: the same fixture from an ANCESTOR store is exported through the durable compositor', async () => {
    const { store, layers } = eligibleFixture();
    stores.ancestor = storeValue('ancestor', store);
    render(<Tree bridge={false} />);
    openAndSave(layers);

    await waitFor(() => expect(renderExportCanvas).toHaveBeenCalledTimes(1));
    expect(replayDurableAtCursor).toHaveBeenCalledTimes(1);
    expect(composeDurableDocument).toHaveBeenCalledTimes(1);
  });

  it('with an ancestor AND a bridge, durable selection still follows the ancestor exactly as before', async () => {
    const { store, layers } = eligibleFixture();
    stores.ancestor = storeValue('ancestor', store);
    stores.bridged = storeValue('bridged', store);
    render(<Tree />);
    openAndSave(layers);

    await waitFor(() => expect(renderExportCanvas).toHaveBeenCalledTimes(1));
    expect(composeDurableDocument).toHaveBeenCalledTimes(1);
  });

  it('through the bridge only (the real app), the eligible fixture takes the legacy route: no replay, no compositor', async () => {
    const { store, layers } = eligibleFixture();
    stores.bridged = storeValue('bridged', store);
    render(<Tree />);
    openAndSave(layers);

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(replayDurableAtCursor).not.toHaveBeenCalled();
    expect(composeDurableDocument).not.toHaveBeenCalled();
    expect(renderExportCanvas).toHaveBeenCalledWith(layers, size, frame);
  });
});

describe('the bridge carries the live store to the freshness guard', () => {
  it('a change made through the bridged store while the dialog is open refuses the export', async () => {
    const { store, layers } = eligibleFixture();
    stores.bridged = storeValue('bridged', store);
    render(<Tree />);
    act(() => {
      void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
    });
    stores.bridged = storeValue('bridged', { ...store, historyIndex: 1 } as StoreData);
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(/Close and reopen it before exporting/);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('a bridge that unregistered BEFORE the dialog opened degrades to the old inert behaviour: no throw, staged records exported', async () => {
    const { store, layers } = eligibleFixture();
    stores.bridged = storeValue('bridged', store);
    const { rerender } = render(<Tree />);
    rerender(<Tree bridge={false} />);
    act(() => {
      void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
    });
    stores.bridged = storeValue('bridged', { ...store, historyIndex: 1 } as StoreData);
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(renderExportCanvas).toHaveBeenCalledWith(layers, size, frame);
  });

  it('a bridge that unregisters while the dialog is OPEN fails closed: the export is refused, nothing throws past the dialog', async () => {
    const { store, layers } = eligibleFixture();
    stores.bridged = storeValue('bridged', store);
    const { rerender } = render(<Tree />);
    act(() => {
      void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
    });
    rerender(<Tree bridge={false} />);
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(/Close and reopen it before exporting/);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it("an older bridge's cleanup does not disconnect a newer one", async () => {
    const { store, layers } = eligibleFixture();
    stores.bridged = storeValue('bridged', store);
    const { rerender } = render(
      <Tree>
        <SaveDialogLiveStoreBridge key="first" />
      </Tree>
    );
    // The `key="first"` bridge registered last; the default bridge first. Unmount the default one only.
    rerender(
      <Tree bridge={false}>
        <SaveDialogLiveStoreBridge key="first" />
      </Tree>
    );
    act(() => {
      void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
    });
    stores.bridged = storeValue('bridged', { ...store, historyIndex: 1 } as StoreData);
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(/Close and reopen it before exporting/);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('a caller layer map that differs from the store (a layer missing) is REFUSED, even with nothing changing', async () => {
    const { store, layers } = eligibleFixture();
    const extra = { ...layers['layer-a']!, id: 'layer-z', name: 'Z', order: 1 } as Layer;
    stores.bridged = storeValue('bridged', { ...store, layers: { ...layers, 'layer-z': extra } } as StoreData);
    render(<Tree />);
    act(() => {
      void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
    });
    fireEvent.change(screen.getByTestId('save-dialog-filename-input'), { target: { value: 'kept name' } });
    fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'image/jpeg' } });
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(/Close and reopen it before exporting/);
    expect(renderExportCanvas).not.toHaveBeenCalled();
    expect(saveImageToDisk).not.toHaveBeenCalled();
    expect(downloadBlob).not.toHaveBeenCalled();
    expect((screen.getByTestId('save-dialog-filename-input') as HTMLInputElement).value).toBe('kept name');
    expect((screen.getByTestId('save-dialog-format-select') as HTMLSelectElement).value).toBe('image/jpeg');
  });

  it('a logical store change with no history move while the dialog is open is refused', async () => {
    const { store, layers } = eligibleFixture();
    stores.bridged = storeValue('bridged', store);
    render(<Tree />);
    act(() => {
      void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
    });
    stores.bridged = storeValue('bridged', {
      ...store,
      layers: { 'layer-a': { ...layers['layer-a']!, opacity: 0.5 } as Layer },
    } as StoreData);
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(/Close and reopen it before exporting/);
    expect(saveImageToDisk).not.toHaveBeenCalled();
  });

  it('the ANCESTOR store takes precedence over the bridged reader when both exist', async () => {
    const { store, layers } = eligibleFixture();
    // The ancestor stays unchanged; only the bridged store moves. Reading the bridge first would refuse.
    stores.ancestor = storeValue('ancestor', { ...store, durableStatus: 'stale' } as StoreData);
    stores.bridged = storeValue('bridged', store);
    render(<Tree />);
    act(() => {
      void filesRef.current!.openSaveImageDialog({ fileName: 'x.png', layers, size, documentFrame: frame });
    });
    stores.bridged = storeValue('bridged', { ...store, historyIndex: 7 } as StoreData);
    fireEvent.click(screen.getByTestId('save-dialog-submit-button'));

    await waitFor(() => expect(saveImageToDisk).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('save-dialog-error')).toBeNull();
  });

  it('outside a FileProvider the bridge renders nothing and registers nothing', () => {
    const { store } = eligibleFixture();
    stores.bridged = storeValue('bridged', store);
    const { container } = render(<SaveDialogLiveStoreBridge />);
    expect(container.innerHTML).toBe('');
  });
});
