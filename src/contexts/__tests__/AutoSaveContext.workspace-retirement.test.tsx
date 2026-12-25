/**
 * PEWORK-1422: what the single recovery slot keeps when the workspace parks or switches photos.
 *
 * OPEN DEFECT. AutoSaveContext treats every change of `documentId` as a replacement and compare-deletes the outgoing
 * document's copy (PEWORK-1067, correct for a replacement). Parking a photo changes `documentId` too, so an ordinary
 * switch deletes the parked photo's last committed copy. The `it.fails` cases state the wanted behaviour; when
 * retirement learns to tell a park from a replace or close, change them to `it` and drop the witness. Nothing in the
 * app opens a second photo yet, so no user reaches this today.
 *
 * The real StoreProvider, WorkspaceProvider and AutoSaveProvider are mounted. The IndexedDB slot and the PSD encoder
 * are replaced: the slot keeps the storage module's one-record compare-delete contract, and the bytes name the
 * layers, so they say whose copy is stored. This is not browser proof. Two photos share a file name. A second photo's
 * own write overwriting the shared slot is per-photo storage (PEWORK-582), so no case states what should happen then.
 *
 * A pending write is pinned at the storage stage only. A photo parked while its write is still debouncing or encoding
 * has that write dropped, which is also PEWORK-582's to decide.
 *
 * The plain `it` cases that pass today because the switch already deleted the copy are there for the fix: once a park
 * keeps the copy, a close, a replacement and a late write still have to remove exactly that copy and nothing else.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action, type StoreData } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../WorkspaceContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider } from '../AutoSaveContext.tsx';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { AutosaveRecord } from '../autosave-storage.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';

const storage = vi.hoisted(() => ({
  slot: null as AutosaveRecord | null,
  /** `save:<bytes>` and `cmp:<status>`, in order. */
  log: [] as string[],
  /** Held writes, taken in call order. */
  saveGates: [] as Array<Promise<void>>,
  /** Held encodes, taken in call order. */
  encodeGates: [] as Array<Promise<void>>,
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  loadAutosave: vi.fn(async () => storage.slot),
  saveAutosave: vi.fn(async (record: AutosaveRecord) => {
    const gate = storage.saveGates.shift();
    if (gate) await gate;
    storage.slot = record;
    storage.log.push(`save:${new TextDecoder().decode(record.buffer)}`);
  }),
  clearAutosave: vi.fn(async () => {
    storage.log.push('clear');
    storage.slot = null;
  }),
  clearAutosaveIfCurrent: vi.fn(async (accepts: (record: AutosaveRecord) => boolean) => {
    const current = storage.slot;
    const status = !current ? 'missing' : accepts(current) ? 'deleted' : 'other-copy';
    if (status === 'deleted') storage.slot = null;
    storage.log.push(`cmp:${status}`);
    return { status, deleted: current?.metadata, current: current?.metadata };
  }),
}));

vi.mock('../psd-utils.ts', () => ({
  loadPsd: vi.fn(),
  savePsd: vi.fn(async (layers: LayersRecord) => {
    const gate = storage.encodeGates.shift();
    if (gate) await gate;
    return new TextEncoder().encode(
      Object.values(layers)
        .map((layer) => layer.name)
        .join(',')
    ).buffer as ArrayBuffer;
  }),
}));

const size = { width: 40, height: 30 };
const frame = { x: 0, y: 0, ...size };

function payload(id: string, dirty: boolean): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const raster = { ...size, close: vi.fn() } as unknown as ImageBitmap;
  const layer: Layer = {
    id: 'base',
    name: `${id}-pixels`,
    order: 0,
    isBedrock: true,
    tmpCanvas: null,
    bitmap: raster,
    source: { kind: 'image', bitmap: raster, name: id, isBedrock: true, size } as ImageLayerSource,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos: { x: 0, y: 0, ...size },
    presentationBounds: null,
    operations: [],
  };
  const layers = { base: layer };
  return {
    documentId: id,
    history: [
      {
        id: `open-${id}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      activeLayerId: 'base',
      fileName: 'photo.psd',
      hasImage: true,
      hasUnsavedChanges: dirty,
    },
  };
}

type Harness = { store: StoreData; dispatch: (action: Action) => void; workspace: EditorWorkspace };

function mount(): Harness {
  const harness = {} as Harness;
  const Probe = () => {
    [harness.store, harness.dispatch] = useStore();
    harness.workspace = useEditorWorkspace();
    return null;
  };
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <UnsavedChangesProvider>
          <CurrentToolProvider>
            <AutoSaveProvider>
              <Probe />
            </AutoSaveProvider>
          </CurrentToolProvider>
        </UnsavedChangesProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  return harness;
}

/** Past the debounce and the minimum interval between writes when asked to; always lets queued storage work run. */
async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  storage.slot = null;
  storage.log = [];
  storage.saveGates = [];
  storage.encodeGates = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const stored = () => (storage.slot ? new TextDecoder().decode(storage.slot.buffer) : null);

/** A live and dirty, its first write started and held until `release`. */
async function pendingA() {
  const h = mount();
  await advance(0);
  let release!: () => void;
  storage.saveGates.push(
    new Promise<void>((resolve) => {
      release = resolve;
    })
  );
  act(() => h.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a', true) }));
  await advance(1_000);
  expect(storage.saveGates).toHaveLength(0);
  expect(stored()).toBeNull();
  storage.log = [];
  return {
    h,
    async release() {
      release();
      await advance(0);
      expect(storage.log).toContain('save:a-pixels');
    },
  };
}

/** A live, dirty, and its copy committed. */
async function storedA() {
  const { h, release } = await pendingA();
  await release();
  expect(stored()).toBe('a-pixels');
  storage.log = [];
  return h;
}

async function addB(h: Harness, dirty: boolean) {
  act(() => {
    expect(h.workspace.addPhoto({ label: 'photo.psd', payload: payload('b', dirty) }).ok).toBe(true);
  });
  await advance(0);
}

const sessionId = (h: Harness, documentId: string) =>
  h.workspace.workspace.getSnapshot().sessions.find((s) => s.data.documentId === documentId)!.id;

async function switchTo(h: Harness, documentId: string) {
  await act(async () => {
    await h.workspace.workspace.switchTo(sessionId(h, documentId));
  });
  await advance(0);
  expect(h.store.documentId).toBe(documentId);
}

async function discard(h: Harness, documentId: string) {
  await act(async () => {
    await expect(h.workspace.closePhoto(sessionId(h, documentId), async () => 'discard')).resolves.toMatchObject({
      ok: true,
    });
  });
  await advance(0);
}

describe('the recovery copy across workspace transitions', () => {
  it('retires the copy when the one photo is replaced', async () => {
    const h = await storedA();
    act(() => h.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('other', false) }));
    await advance(0);
    expect(storage.log).toEqual(['cmp:deleted']);
    expect(stored()).toBeNull();
  });

  it('retires the copy when the last photo is closed by an explicit discard', async () => {
    const h = await storedA();
    await discard(h, 'a');
    expect(stored()).toBeNull();
  });

  it('does not bring back a discarded photo when its held write lands after the close', async () => {
    const { h, release } = await pendingA();
    await discard(h, 'a');
    await release();
    expect(stored()).toBeNull();
  });

  it('leaves a copy it does not own where it is when the photo is replaced', async () => {
    const h = await storedA();
    // The same document and bytes, written at another time: not the copy this session wrote.
    storage.slot = { ...storage.slot!, metadata: { ...storage.slot!.metadata, savedAt: 5 } };
    act(() => h.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('other', false) }));
    await advance(0);
    expect(storage.log).toEqual(['cmp:other-copy']);
    expect(stored()).toBe('a-pixels');
  });

  it('keeps no copy of a parked photo once it is discarded', async () => {
    const h = await storedA();
    await addB(h, false);
    await discard(h, 'a');
    expect(stored()).toBeNull();
  });

  it('leaves the other photo copy alone when a parked photo is discarded', async () => {
    const h = await storedA();
    await addB(h, true);
    await advance(11_000);
    expect(stored()).toBe('b-pixels');
    await discard(h, 'a');
    expect(stored()).toBe('b-pixels');
  });

  it('leaves a newer copy of a parked photo alone when that photo is discarded', async () => {
    const h = await storedA();
    const copy = storage.slot!;
    await addB(h, false);
    storage.slot = { ...copy, metadata: { ...copy.metadata, savedAt: 5 } };
    await discard(h, 'a');
    expect(stored()).toBe('a-pixels');
  });

  it('does not bring back a parked photo discarded while its write is held', async () => {
    const { h, release } = await pendingA();
    await addB(h, false);
    await discard(h, 'a');
    await release();
    expect(stored()).toBeNull();
  });

  it('retires the copy when the live photo is replaced while another is parked', async () => {
    const h = await storedA();
    await addB(h, false);
    await switchTo(h, 'a');
    act(() => h.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('other', false) }));
    await advance(0);
    expect(stored()).toBeNull();
  });

  it('OPEN DEFECT witness: adding a second photo deletes the parked photo copy', async () => {
    const h = await storedA();
    await addB(h, false);
    expect(storage.log).toEqual(['cmp:deleted']);
    expect(stored()).toBeNull();
  });

  it.fails.each([
    ['clean', false],
    ['dirty', true],
  ])('keeps the parked photo copy when a %s second photo is added', async (_name, dirty) => {
    const h = await storedA();
    await addB(h, dirty);
    expect(stored()).toBe('a-pixels');
  });

  /** B stored, then back on A with A stored again: the next transition is a switch and nothing else. */
  async function aboutToSwitchFromStoredA() {
    const h = await storedA();
    await addB(h, true);
    await advance(11_000);
    await switchTo(h, 'a');
    await advance(11_000);
    expect(stored()).toBe('a-pixels');
    storage.log = [];
    return h;
  }

  it('OPEN DEFECT witness: an ordinary switch deletes the outgoing photo copy', async () => {
    const h = await aboutToSwitchFromStoredA();
    await switchTo(h, 'b');
    expect(storage.log).toEqual(['cmp:deleted']);
    expect(stored()).toBeNull();
  });

  it.fails('keeps the outgoing photo copy across an ordinary switch', async () => {
    const h = await aboutToSwitchFromStoredA();
    await switchTo(h, 'b');
    expect(stored()).toBe('a-pixels');
  });

  it('still has a copy of a dirty photo after switching back to it', async () => {
    const h = await storedA();
    await addB(h, false);
    await switchTo(h, 'a');
    await advance(30_000);
    expect(stored()).toBe('a-pixels');
  });

  it('writes a photo again when it is switched back to while its earlier write is still held', async () => {
    const { h, release } = await pendingA();
    await addB(h, false);
    await switchTo(h, 'a');
    await release();
    await advance(30_000);
    expect(stored()).toBe('a-pixels');
  });

  it('writes a photo again when it is switched back to while the other photo is encoding', async () => {
    const h = await storedA();
    await addB(h, true);
    let release!: () => void;
    storage.encodeGates.push(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    await advance(11_000);
    expect(storage.encodeGates).toHaveLength(0);
    await switchTo(h, 'a');
    release();
    await advance(30_000);
    expect(stored()).toBe('a-pixels');
  });

  it('leaves another tab copy alone when a photo is switched back to without an edit', async () => {
    const h = await storedA();
    const otherTab = storage.slot!;
    storage.slot = {
      metadata: { ...otherTab.metadata, documentId: 'other-tab', savedAt: 7 },
      buffer: new TextEncoder().encode('other-tab-pixels').buffer as ArrayBuffer,
    };
    await addB(h, false);
    await switchTo(h, 'a');
    await advance(30_000);
    expect(stored()).toBe('other-tab-pixels');
  });

  it('arms no timer after unmount, when a retirement settles late', async () => {
    const { h, release } = await pendingA();
    await addB(h, false);
    await switchTo(h, 'a');
    cleanup();
    vi.clearAllTimers();
    await release();
    expect(storage.log).toContain('cmp:deleted');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.fails('keeps a write that was still pending when its photo was parked', async () => {
    const { h, release } = await pendingA();
    await addB(h, false);
    await release();
    expect(stored()).toBe('a-pixels');
  });
});
