/**
 * PEWORK-1067 (DISCARD-RECOVERY-RETIRE1): after an explicit Discard in the app's own "unsaved changes" modal and the
 * replacement it allowed, the discarded document's recovery copy must be gone (exactly that copy, nothing else), and it
 * must not come back on the next load.
 *
 * HARNESS. The real StoreProvider, UnsavedChangesProvider (with its real ConfirmDialog), CurrentToolProvider,
 * AutoSaveProvider and `useApp` import boundary are mounted. The routes are driven in the order the app's handlers
 * run them (`DesktopHeader` / `MobileMenuDrawer` New and Open, `Main.handleDrop`): `confirmDiscard`, answered by
 * clicking the real dialog, then the picker/decoder result, then `setBlankImage` / `setImageFromUpload`. jsdom has
 * neither IndexedDB nor canvas, so the IndexedDB slot, the PSD codec and the canvas renderer are replaced. The slot
 * model keeps the storage module's contract: one record under one key, `clearAutosave` deletes whatever is there,
 * `clearAutosaveIfCurrent` decides and deletes in one step and reports `deleted` / `missing` / `other-copy` / `error`.
 * The real IndexedDB transaction is covered by `autosave-storage.compare-delete.test.ts` and was replayed in the
 * Browser pane (see the PEWORK-1067 report).
 *
 * A copy is identified by its metadata (document id, revision, savedAt) AND its bytes: the fake encoder writes the
 * sorted layer names, so A's bytes are `psd:a-background,a-stroke`. "Next load" is an unmount and a fresh mount
 * that reads the slot, as a reload does.
 *
 * Timers are fake: the 1 s debounce and 10 s minimum interval move only when a test advances them, so the window in
 * which a replacement's own first write has not landed yet is held open deterministically.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import {
  UnsavedChangesProvider,
  useUnsavedChanges,
  type UnsavedChangesContextType,
} from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave, type AutoSaveContextType } from '../AutoSaveContext.tsx';
import { documentImportRevision, useApp, type UseAppType } from '../../hooks/useApp.ts';
import { useLayers } from '../useLayer.ts';
import type { AutosaveMetadata, AutosaveRecord } from '../autosave-storage.ts';
import type { PsdDocument } from '../psd-utils.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { NewDocumentBlankParams } from '../tool-types.ts';

type Slot = { metadata: AutosaveMetadata; buffer: ArrayBuffer };

const storage = vi.hoisted(() => ({
  slot: null as Slot | null,
  /** Every storage call, in order: `save:<bytes>`, `clear`, `cmp:<status>`, `load`. */
  log: [] as string[],
  /** When set, every delete fails the way an aborted IndexedDB transaction does; the slot is untouched. */
  failDeletes: false,
  /** Held open writes, taken in call order. */
  saveGates: [] as Array<Promise<void>>,
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

vi.mock('../autosave-storage.ts', () => {
  const copy = (slot: Slot): AutosaveRecord => ({
    metadata: structuredClone(slot.metadata),
    buffer: slot.buffer.slice(0),
  });
  return {
    isAutosaveAvailable: () => true,
    loadAutosave: vi.fn(async () => {
      storage.log.push('load');
      return storage.slot ? copy(storage.slot) : null;
    }),
    saveAutosave: vi.fn(async (record: AutosaveRecord) => {
      const gate = storage.saveGates.shift();
      if (gate) await gate;
      storage.slot = { metadata: structuredClone(record.metadata), buffer: record.buffer.slice(0) };
      storage.log.push(`save:${new TextDecoder().decode(record.buffer)}`);
    }),
    clearAutosave: vi.fn(async () => {
      if (storage.failDeletes) {
        storage.log.push('clear:error');
        throw new Error('AbortError: autosave clear transaction aborted');
      }
      storage.log.push('clear');
      storage.slot = null;
    }),
    clearAutosaveIfCurrent: vi.fn(async (accepts: (record: AutosaveRecord) => boolean) => {
      if (storage.failDeletes) {
        storage.log.push('cmp:error');
        return { status: 'error', cause: new Error('AbortError: autosave compare-delete transaction aborted') };
      }
      const current = storage.slot;
      if (!current) {
        storage.log.push('cmp:missing');
        return { status: 'missing' };
      }
      if (accepts(copy(current)) !== true) {
        storage.log.push('cmp:other-copy');
        return { status: 'other-copy', current: structuredClone(current.metadata) };
      }
      storage.slot = null;
      storage.log.push('cmp:deleted');
      return { status: 'deleted', deleted: structuredClone(current.metadata) };
    }),
  };
});

vi.mock('../psd-utils.ts', () => ({
  loadPsd: vi.fn(async () => {
    throw new Error('not used by these cases');
  }),
  // The bytes name the document's layers, so a stored copy's bytes say whose copy it is.
  savePsd: vi.fn(
    async (layers: LayersRecord) =>
      new TextEncoder().encode(
        `psd:${Object.values(layers)
          .map((layer) => layer.name)
          .sort()
          .join(',')}`
      ).buffer as ArrayBuffer
  ),
}));

const SIZE = { width: 40, height: 30 };
const FRAME: DocumentFrame = { x: 0, y: 0, ...SIZE };
const A_BYTES = 'psd:a-background,a-stroke';
const BLANK: NewDocumentBlankParams = { size: { ...SIZE }, color: '#ffffff', opacity: 1, isBedrock: true };

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (buffer: ArrayBuffer | undefined): string | null => (buffer ? new TextDecoder().decode(buffer) : null);

function imageLayer(id: string, order: number): Layer {
  const raster = { width: SIZE.width, height: SIZE.height, close: vi.fn() } as unknown as ImageBitmap;
  return {
    id,
    name: id,
    isBedrock: order === 0,
    tmpCanvas: null,
    bitmap: raster,
    source: { kind: 'image', bitmap: raster, name: id, isBedrock: order === 0, size: SIZE } as ImageLayerSource,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, ...SIZE },
    presentationBounds: null,
    operations: [],
  };
}

function psdDocument(ids: string[]): PsdDocument {
  return {
    size: { ...SIZE },
    warnings: [],
    layers: Object.fromEntries(ids.map((id, order) => [id, imageLayer(id, order)])) as LayersRecord,
  };
}

/** A copy another tab wrote: same file name and shape as A, a different document id, its own bytes. */
const OTHER_TAB: Slot = {
  metadata: {
    fileName: 'a.psd',
    documentId: 'other-tab-document',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 1,
    toolName: 'reposition',
    color: '#000000',
    backgroundColor: '#ffffff',
    totalSize: { ...SIZE },
    documentFrame: FRAME,
    savedAt: 5_000,
  },
  buffer: bytes('psd:other-tab-bytes'),
};

/** A copy from an earlier session: what the startup read finds and offers. */
const CRASHED: Slot = {
  metadata: { ...OTHER_TAB.metadata, fileName: 'crashed.psd', documentId: 'crashed-document', savedAt: 4_000 },
  buffer: bytes('psd:crashed-bytes'),
};

interface Harness {
  store: StoreData;
  autoSave: AutoSaveContextType;
  app: UseAppType;
  unsaved: UnsavedChangesContextType;
  layers: ReturnType<typeof useLayers>;
}

function mountApp(): Harness {
  const harness = {} as Harness;
  const Probe = () => {
    const [store] = useStore();
    harness.store = store;
    harness.autoSave = useAutoSave();
    harness.app = useApp();
    harness.unsaved = useUnsavedChanges();
    harness.layers = useLayers();
    return null;
  };
  render(
    createElement(
      StoreProvider,
      null,
      createElement(
        UnsavedChangesProvider,
        null,
        createElement(CurrentToolProvider, null, createElement(AutoSaveProvider, null, createElement(Probe)))
      )
    )
  );
  return harness;
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

/** Mount and let the startup read finish. */
async function load(): Promise<Harness> {
  cleanup();
  const harness = mountApp();
  await flush();
  expect(harness.autoSave.isCheckingAutosave).toBe(false);
  return harness;
}

/** Open A, make it unsaved work, and let its autosave land: the slot holds A's copy, A is live and dirty. */
async function editableAWithStoredCopy(): Promise<{ h: Harness; aId: string; aCopy: Slot }> {
  const h = await load();
  await act(async () => {
    await h.app.setImageFromUpload(
      { fileName: 'a.psd', document: psdDocument(['a-background', 'a-stroke']) },
      { hasUnsavedChanges: true }
    );
  });
  expect(h.store.hasUnsavedChanges).toBe(true);
  await advance(1_000);
  expect(text(storage.slot?.buffer)).toBe(A_BYTES);
  expect(storage.slot?.metadata.documentId).toBe(h.store.documentId);
  return { h, aId: h.store.documentId, aCopy: structuredClone(storage.slot!) };
}

type Answer = 'discard' | 'cancel' | 'close' | 'escape' | 'backdrop';

async function answer(choice: Answer) {
  await flush();
  // `getBy`, not `findBy`: `findBy` polls with a timer, and the timers here are fake.
  const dialog = screen.getByTestId('confirm-dialog');
  await act(async () => {
    if (choice === 'discard') fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    else if (choice === 'cancel') fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    else if (choice === 'close') fireEvent.click(screen.getByTestId('confirm-dialog-close-button'));
    else if (choice === 'escape') fireEvent.keyDown(dialog, { key: 'Escape' });
    else fireEvent.click(dialog.firstElementChild as Element);
  });
}

type RouteResult = 'declined' | 'picker-cancelled' | 'replaced' | 'not-opened' | 'decode-failed';

/** File > New (desktop header and mobile drawer run the same three steps). `dialog` null = New dialog cancelled. */
async function fileNew(h: Harness, choice: Answer, dialog: NewDocumentBlankParams | null): Promise<RouteResult> {
  let route!: Promise<RouteResult>;
  await act(async () => {
    route = (async () => {
      if (!(await h.unsaved.confirmDiscard('new-document'))) return 'declined';
      if (!dialog) return 'picker-cancelled';
      h.app.setBlankImage(dialog);
      return 'replaced';
    })();
  });
  await answer(choice);
  let result!: RouteResult;
  await act(async () => {
    result = await route;
  });
  await flush();
  return result;
}

/**
 * File > Open (desktop and mobile) and `Main.handleDrop`: revision taken first, then the prompt, then the picked or
 * dropped file is decoded and opened. `file` null = picker cancelled; 'decode-error' = the decoder threw.
 */
async function fileOpen(
  h: Harness,
  choice: Answer,
  file: { fileName: string; ids: string[] } | null | 'decode-error'
): Promise<RouteResult> {
  let route!: Promise<RouteResult>;
  await act(async () => {
    route = (async () => {
      const startedAtRevision = documentImportRevision();
      if (!(await h.unsaved.confirmDiscard('open-document'))) return 'declined';
      if (file === null) return 'picker-cancelled';
      if (file === 'decode-error') return 'decode-failed';
      const opened = await h.app.setImageFromUpload(
        { fileName: file.fileName, document: psdDocument(file.ids) },
        { startedAtRevision }
      );
      return opened ? 'replaced' : 'not-opened';
    })();
  });
  await answer(choice);
  let result!: RouteResult;
  await act(async () => {
    result = await route;
  });
  await flush();
  return result;
}

const slotIs = (expected: Slot | null) => {
  if (expected === null) {
    expect(storage.slot).toBeNull();
    return;
  }
  expect(storage.slot?.metadata).toEqual(expected.metadata);
  expect(text(storage.slot?.buffer)).toBe(text(expected.buffer));
};

beforeEach(() => {
  vi.useFakeTimers();
  storage.slot = null;
  storage.log = [];
  storage.failDeletes = false;
  storage.saveGates = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/*
 * REVIEW PROPOSAL (not part of the landed commit): tests for survivors of the mutation review of 9f2811f24.
 * Harness above is a verbatim copy of AutoSaveContext.discard-retire.test.tsx lines 1-343.
 */
const retireErrors = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter((call) => String(call[0]).includes('Failed to retire the replaced document'));

async function mockedStorage() {
  return await import('../autosave-storage.ts');
}

describe('GAP: a REJECTED compare-delete is a failure, never a success (M12, M45)', () => {
  it('clean replacement: a rejection keeps A on the slot, logs, and re-offers A with the error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h, aCopy } = await editableAWithStoredCopy();
    const { clearAutosaveIfCurrent } = await mockedStorage();
    vi.mocked(clearAutosaveIfCurrent).mockRejectedValueOnce(new Error('compare-delete rejected'));

    expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    await flush();
    slotIs(aCopy);
    expect(retireErrors(errors)).toHaveLength(1);
    expect(h.autoSave.autosaveMetadata).toEqual(aCopy.metadata);
    expect(screen.getByTestId('autosave-recovery-banner')).toHaveTextContent(/could not clear the recovery copy/i);
  });

  it('unsaved replacement: a rejection is remembered, and the next replacement retries and retires A', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h, aCopy } = await editableAWithStoredCopy();
    const { clearAutosaveIfCurrent } = await mockedStorage();
    vi.mocked(clearAutosaveIfCurrent).mockRejectedValueOnce(new Error('compare-delete rejected'));
    // The blank document's own write fails too, so nothing supersedes A on the slot.
    const failedWrite = Promise.reject(new Error('QuotaExceededError'));
    failedWrite.catch(() => undefined);
    storage.saveGates.push(failedWrite);

    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    await advance(11_000);
    slotIs(aCopy);
    expect(retireErrors(errors)).toHaveLength(1);
    expect(screen.queryByTestId('autosave-recovery-banner')).toBeNull();

    expect(await fileOpen(h, 'discard', { fileName: 'c.psd', ids: ['c-only'] })).toBe('replaced');
    expect(storage.slot).toBeNull();
    expect((await load()).autoSave.autosaveMetadata).toBeNull();
  });
});

describe('GAP: "other-copy" and "missing" are completed outcomes, not failures (M14)', () => {
  it.each([
    ['another tab’s copy is on the slot', () => structuredClone(OTHER_TAB)],
    ['the slot is already empty', () => null],
  ])('Open + Discard when %s: nothing is logged and no failure prompt is raised', async (_name, make) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h } = await editableAWithStoredCopy();
    storage.slot = make();
    const before = storage.slot ? structuredClone(storage.slot) : null;

    expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    await flush();
    slotIs(before);
    expect(retireErrors(errors)).toHaveLength(0);
    expect(h.autoSave.autosaveMetadata).toBeNull();
    expect(screen.queryByTestId('autosave-recovery-banner')).toBeNull();
  });
});

describe('GAP: ownership follows the copy that was actually opened, and only when it was opened (M28, M30)', () => {
  it('a Recover that opened nothing (a newer open won) does not make the live document own the offered copy', async () => {
    storage.slot = structuredClone(CRASHED);
    const { loadPsd } = await import('../psd-utils.ts');
    let releaseDecode!: () => void;
    const decodeGate = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    vi.mocked(loadPsd).mockImplementationOnce(async () => {
      await decodeGate;
      return psdDocument(['crashed-layer']);
    });
    const h = await load();
    expect(h.autoSave.autosaveMetadata).toEqual(CRASHED.metadata);

    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = h.autoSave.recoverFromAutosave();
    });
    await flush();
    // While the offered copy is being decoded, an ordinary open of B wins.
    await act(async () => {
      await h.app.setImageFromUpload({ fileName: 'b.psd', document: psdDocument(['b-only']) });
    });
    const bId = h.store.documentId;
    await act(async () => {
      releaseDecode();
      await recovery;
    });
    expect(h.store.documentId).toBe(bId);
    expect(h.autoSave.autosaveMetadata).toEqual(CRASHED.metadata); // still offered, still on the slot
    slotIs(CRASHED);

    // File > New: the replacement is unsaved work, so nothing may delete the offered copy (that work replaces it).
    await act(async () => {
      h.app.setBlankImage(BLANK);
    });
    await flush();
    expect(h.store.documentId).not.toBe(bId);
    slotIs(CRASHED);
    expect(storage.log).not.toContain('cmp:deleted');
  });

  it('Recover refuses a copy that replaced the offered one and offers it; the Recover that follows opens it, and it is then retired with the document', async () => {
    storage.slot = structuredClone(CRASHED);
    const h = await load();
    expect(h.autoSave.autosaveMetadata).toEqual(CRASHED.metadata);
    // Another tab replaces the offered copy before the user clicks Recover.
    const newer: Slot = {
      metadata: { ...CRASHED.metadata, savedAt: 9_000, historyIndex: 7 },
      buffer: bytes(A_BYTES),
    };
    storage.slot = structuredClone(newer);
    const { loadPsd } = await import('../psd-utils.ts');
    vi.mocked(loadPsd).mockResolvedValueOnce(psdDocument(['a-background', 'a-stroke']));
    await act(async () => {
      await h.autoSave.recoverFromAutosave();
    });
    // The click was about the copy that was on offer: the newer one is shown instead and nothing is opened or deleted.
    expect(loadPsd).not.toHaveBeenCalled();
    expect(h.store.hasUnsavedChanges).toBe(false);
    expect(h.autoSave.autosaveMetadata).toEqual(newer.metadata);
    slotIs(newer);
    await act(async () => {
      await h.autoSave.recoverFromAutosave();
    });
    expect(h.store.hasUnsavedChanges).toBe(true);
    slotIs(newer);

    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    slotIs(null); // the copy the discarded document was opened from is retired, not the stale offer
    expect((await load()).autoSave.autosaveMetadata).toBeNull();
  });
});

describe('GAP: the owned copy is matched as a copy, not merely as a document (M09, M10, M11, M41)', () => {
  it.each(['savedAt', 'documentRevision', 'branchRevision', 'historyIndex'] as const)(
    'a record of the same document that differs only in %s is left byte-identical',
    async (field) => {
      const { h, aCopy } = await editableAWithStoredCopy();
      const other: Slot = {
        metadata: { ...aCopy.metadata, [field]: aCopy.metadata[field] + 1 },
        buffer: bytes('psd:same-document-other-copy'),
      };
      storage.slot = structuredClone(other);

      expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
      slotIs(other);
      expect(storage.log).not.toContain('cmp:deleted');
    }
  );
});
