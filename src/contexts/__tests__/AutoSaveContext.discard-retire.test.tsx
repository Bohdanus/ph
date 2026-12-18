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

describe('PEWORK-1067: Discard retires exactly the discarded document’s copy', () => {
  it('File > New: Discard and Create retire A’s copy at once, and the next load offers nothing', async () => {
    const { h, aId } = await editableAWithStoredCopy();

    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    // The new blank document is itself unsaved work (New starts dirty), so its own first write is still 11 s away.
    expect(h.store.documentId).not.toBe(aId);
    expect(h.store.hasUnsavedChanges).toBe(true);
    slotIs(null);

    const next = await load();
    expect(next.autoSave.autosaveMetadata).toBeNull();
    expect(screen.queryByTestId('autosave-recovery-banner')).toBeNull();
  });

  it('File > New: the blank document’s own copy then replaces nothing of A’s and is what the next load offers', async () => {
    const { h, aId } = await editableAWithStoredCopy();
    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    const bId = h.store.documentId;
    await advance(11_000);
    expect(storage.slot?.metadata.documentId).toBe(bId);
    expect(text(storage.slot?.buffer)).not.toBe(A_BYTES);

    const next = await load();
    expect(next.autoSave.autosaveMetadata?.documentId).toBe(bId);
    expect(next.autoSave.autosaveMetadata?.documentId).not.toBe(aId);
  });

  it('File > Open / drop: Discard and a clean open retire A’s copy, and the next load offers nothing', async () => {
    const { h, aId } = await editableAWithStoredCopy();
    expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    expect(h.store.documentId).not.toBe(aId);
    expect(h.store.hasUnsavedChanges).toBe(false);
    slotIs(null);
    expect((await load()).autoSave.autosaveMetadata).toBeNull();
  });

  it('Recover then File > New + Discard retires the recovered copy, which was the discarded document’s only copy', async () => {
    storage.slot = structuredClone(CRASHED);
    storage.slot.buffer = bytes(A_BYTES);
    const recovered = structuredClone(storage.slot);
    const { loadPsd } = await import('../psd-utils.ts');
    vi.mocked(loadPsd).mockResolvedValueOnce(psdDocument(['a-background', 'a-stroke']));
    const h = await load();
    expect(h.autoSave.autosaveMetadata).toEqual(recovered.metadata);
    await act(async () => {
      await h.autoSave.recoverFromAutosave();
    });
    expect(h.store.hasUnsavedChanges).toBe(true);
    slotIs(recovered);

    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    slotIs(null);
    expect((await load()).autoSave.autosaveMetadata).toBeNull();
  });
});

describe('PEWORK-1067: a copy that is not the discarded document’s is never retired', () => {
  it('Open + Discard when another tab has since written a same-looking copy B: B stays byte-identical', async () => {
    const { h } = await editableAWithStoredCopy();
    storage.slot = structuredClone(OTHER_TAB);

    expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    slotIs(OTHER_TAB);
    expect(storage.log).not.toContain('clear');
  });

  it('New + Discard when another tab has since written a same-looking copy B: B stays byte-identical', async () => {
    const { h } = await editableAWithStoredCopy();
    storage.slot = structuredClone(OTHER_TAB);

    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    slotIs(OTHER_TAB);
    expect(storage.log).not.toContain('clear');
  });
  // The recovery hold (a copy found at startup while the document already had work) is pinned by the PEWORK-66 cases
  // in `AutoSaveContext.test.tsx`: the offer is a focus-trapping modal over the File menu, so New cannot be reached
  // while it is up, and the hold's own document-switch cases there cover the replacement.
});

describe('PEWORK-1067 controls: no decision, or no replacement, keeps A', () => {
  it.each<Answer>(['cancel', 'close', 'escape', 'backdrop'])(
    'New, answered with %s: A stays live and its copy stays byte-identical',
    async (choice) => {
      const { h, aId, aCopy } = await editableAWithStoredCopy();
      expect(await fileNew(h, choice, BLANK)).toBe('declined');
      expect(h.store.documentId).toBe(aId);
      slotIs(aCopy);
      expect((await load()).autoSave.autosaveMetadata).toEqual(aCopy.metadata);
    }
  );

  it.each<Answer>(['cancel', 'escape', 'backdrop'])(
    'Open, answered with %s: A stays live and its copy stays byte-identical',
    async (choice) => {
      const { h, aId, aCopy } = await editableAWithStoredCopy();
      expect(await fileOpen(h, choice, { fileName: 'b.psd', ids: ['b-only'] })).toBe('declined');
      expect(h.store.documentId).toBe(aId);
      slotIs(aCopy);
    }
  );

  it('Discard, then the New dialog is cancelled: A is still live and keeps its only copy', async () => {
    const { h, aId, aCopy } = await editableAWithStoredCopy();
    expect(await fileNew(h, 'discard', null)).toBe('picker-cancelled');
    expect(h.store.documentId).toBe(aId);
    await advance(30_000);
    slotIs(aCopy);
    expect((await load()).autoSave.autosaveMetadata).toEqual(aCopy.metadata);
  });

  it('Discard, then the Open picker is cancelled or the file fails to decode: A keeps its only copy', async () => {
    const { h, aId, aCopy } = await editableAWithStoredCopy();
    expect(await fileOpen(h, 'discard', null)).toBe('picker-cancelled');
    expect(await fileOpen(h, 'discard', 'decode-error')).toBe('decode-failed');
    expect(h.store.documentId).toBe(aId);
    await advance(30_000);
    slotIs(aCopy);
  });
});

describe('PEWORK-1067: a write of A that is pending or in flight around the Discard cannot resurrect A', () => {
  /** One more edit of live A (a new layer, so a new history entry): A's next write is scheduled. */
  async function editA(h: Harness) {
    await act(async () => {
      h.layers.createBlankLayer({ pos: { x: 0, y: 0, width: 4, height: 4 }, color: '#ff0000', opacity: 1 });
    });
    await flush();
  }

  it('A’s write already in its transaction when New + Discard replaces A: it lands, then is retired', async () => {
    const { h, aId } = await editableAWithStoredCopy();
    let releaseWrite!: () => void;
    storage.saveGates.push(
      new Promise<void>((resolve) => {
        releaseWrite = resolve;
      }),
      // The blank document's own first write follows A's at once; it is held for good, so the slot shows what the
      // Discard alone left behind.
      new Promise<void>(() => {
        // never settles
      })
    );
    await editA(h);
    await advance(11_000);
    // A's second write has been issued and is held inside its transaction; the slot still has the first.
    expect(vi.mocked((await import('../autosave-storage.ts')).saveAutosave)).toHaveBeenCalledTimes(2);
    expect(storage.log.filter((entry) => entry.startsWith('save:'))).toHaveLength(1);

    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    await act(async () => {
      releaseWrite();
    });
    await flush();
    expect(storage.log.filter((entry) => entry.startsWith('save:'))).toHaveLength(2); // A's second write did land
    expect(storage.slot).toBeNull(); // and was retired after it
    expect((await load()).autoSave.autosaveMetadata).toBeNull();
    expect(h.store.documentId).not.toBe(aId);
  });

  it('A’s encode still running at the Discard never writes A afterwards', async () => {
    const { h } = await editableAWithStoredCopy();
    const { savePsd } = await import('../psd-utils.ts');
    let releaseEncode!: () => void;
    const encodeGate = new Promise<void>((resolve) => {
      releaseEncode = resolve;
    });
    const original = vi.mocked(savePsd).getMockImplementation()!;
    vi.mocked(savePsd).mockImplementationOnce(async (...args) => {
      await encodeGate;
      return original(...args);
    });
    await editA(h);
    await advance(11_000);
    expect(vi.mocked(savePsd)).toHaveBeenCalledTimes(2);

    expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    await act(async () => {
      releaseEncode();
    });
    await advance(60_000);
    expect(storage.slot).toBeNull();
    expect(storage.log.filter((entry) => entry.startsWith('save:'))).toEqual([`save:${A_BYTES}`]);
  });

  it('A’s timer still pending at the Discard never writes A afterwards', async () => {
    const { h } = await editableAWithStoredCopy();
    await editA(h); // scheduled behind the 10 s interval, not fired
    expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    await advance(60_000);
    expect(storage.slot).toBeNull();
    expect(storage.log.filter((entry) => entry.startsWith('save:'))).toEqual([`save:${A_BYTES}`]);
  });
});

describe('PEWORK-1067: a failed cleanup is surfaced and the copy stays discoverable', () => {
  it('Open + Discard with a failing delete: A’s copy stays, the failure is shown with that copy, never success', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h, aCopy } = await editableAWithStoredCopy();
    storage.failDeletes = true;

    expect(await fileOpen(h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    await flush();
    slotIs(aCopy);
    expect(errors).toHaveBeenCalled();
    // The copy is offered again right now, with the failure, so the user can retry the cleanup or recover it.
    expect(h.autoSave.autosaveMetadata).toEqual(aCopy.metadata);
    expect(screen.getByTestId('autosave-recovery-banner')).toHaveTextContent(/could not/i);
    // And it is still discoverable on the next load.
    storage.failDeletes = false;
    expect((await load()).autoSave.autosaveMetadata).toEqual(aCopy.metadata);
  });

  async function failedCleanRetirement() {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = await editableAWithStoredCopy();
    storage.failDeletes = true;
    expect(await fileOpen(ctx.h, 'discard', { fileName: 'b.psd', ids: ['b-only'] })).toBe('replaced');
    await flush();
    expect(screen.getByTestId('autosave-recovery-banner')).toHaveTextContent(
      'Could not clear the recovery copy of the replaced document. Please try again.'
    );
    return ctx;
  }

  async function clickDismiss() {
    await act(async () => {
      fireEvent.click(screen.getByTestId('autosave-recovery-dismiss-button'));
    });
    await flush();
  }

  it('Dismiss on the failure prompt retries the cleanup: A is deleted and the next load offers nothing', async () => {
    const { h } = await failedCleanRetirement();
    storage.failDeletes = false;
    await clickDismiss();
    expect(storage.slot).toBeNull();
    expect(h.autoSave.autosaveMetadata).toBeNull();
    expect(screen.queryByTestId('autosave-recovery-banner')).toBeNull();
    expect((await load()).autoSave.autosaveMetadata).toBeNull();
  });

  it('a second failing Dismiss keeps A offered with the error; a later working Dismiss deletes it', async () => {
    const { h, aCopy } = await failedCleanRetirement();
    await clickDismiss(); // deletes still fail
    slotIs(aCopy);
    expect(h.autoSave.autosaveMetadata).toEqual(aCopy.metadata);
    expect(screen.getByTestId('autosave-recovery-banner')).toHaveTextContent(/could not clear the recovery copy/i);
    storage.failDeletes = false;
    await clickDismiss();
    expect(storage.slot).toBeNull();
    expect(h.autoSave.autosaveMetadata).toBeNull();
  });

  it('New + Discard with a failing delete: A stays (discoverable), the failure is logged, no modal is put over the new work', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h, aCopy } = await editableAWithStoredCopy();
    storage.failDeletes = true;

    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    await advance(100);
    slotIs(aCopy);
    expect(errors).toHaveBeenCalledWith(
      'AutoSave: Failed to retire the replaced document’s recovery copy',
      expect.any(Error)
    );
    // The policy: the new document is unsaved work, so the failure is not raised as the (modal) recovery prompt.
    expect(h.autoSave.autosaveMetadata).toBeNull();
    expect(screen.queryByTestId('autosave-recovery-banner')).toBeNull();
    // Never claimed done: a reload in this window still offers A.
    storage.failDeletes = false;
    expect((await load()).autoSave.autosaveMetadata).toEqual(aCopy.metadata);
  });

  it('…then the new document’s first autosave supersedes A, and replacing that document leaves nothing behind', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h, aId } = await editableAWithStoredCopy();
    storage.failDeletes = true;
    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    const bId = h.store.documentId;
    await advance(11_000);
    expect(storage.slot?.metadata.documentId).toBe(bId);
    storage.failDeletes = false;
    expect(await fileOpen(h, 'discard', { fileName: 'c.psd', ids: ['c-only'] })).toBe('replaced');
    expect(storage.slot).toBeNull();
    expect(storage.log).not.toContain('clear');
    expect(h.store.documentId).not.toBe(aId);
  });

  it('…and when the new document’s write fails, the next replacement retries and retires A', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h, aCopy } = await editableAWithStoredCopy();
    // The blank document's own write fails (quota, say), so nothing supersedes A.
    const failedWrite = Promise.reject(new Error('QuotaExceededError'));
    failedWrite.catch(() => undefined); // observed here; the write that awaits it still rejects
    storage.saveGates.push(failedWrite);
    storage.failDeletes = true;
    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    await advance(11_000);
    slotIs(aCopy);

    storage.failDeletes = false;
    expect(await fileOpen(h, 'discard', { fileName: 'c.psd', ids: ['c-only'] })).toBe('replaced');
    expect(storage.slot).toBeNull();
    expect((await load()).autoSave.autosaveMetadata).toBeNull();
  });

  /** A's retirement failed under New's unsaved blank document, and that document's own write failed too. */
  async function pendingFailedRetirement() {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = await editableAWithStoredCopy();
    const failedWrite = Promise.reject(new Error('QuotaExceededError'));
    failedWrite.catch(() => undefined);
    storage.saveGates.push(failedWrite);
    storage.failDeletes = true;
    expect(await fileNew(ctx.h, 'discard', BLANK)).toBe('replaced');
    await advance(11_000);
    slotIs(ctx.aCopy);
    return ctx;
  }

  it('the pending retry deletes only A: another tab’s copy that replaced it stays byte-identical', async () => {
    const { h } = await pendingFailedRetirement();
    storage.slot = structuredClone(OTHER_TAB);
    storage.failDeletes = false;
    storage.log = [];
    expect(await fileOpen(h, 'discard', { fileName: 'c.psd', ids: ['c-only'] })).toBe('replaced');
    slotIs(OTHER_TAB);
    expect(storage.log).not.toContain('cmp:deleted');
    expect(storage.log).not.toContain('clear');
  });

  it('after the new document’s write superseded A, another tab’s copy survives the next replacement', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { h } = await editableAWithStoredCopy();
    storage.failDeletes = true;
    expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    await advance(11_000);
    expect(storage.slot?.metadata.documentId).toBe(h.store.documentId);
    storage.slot = structuredClone(OTHER_TAB);
    storage.failDeletes = false;
    storage.log = [];
    expect(await fileOpen(h, 'discard', { fileName: 'c.psd', ids: ['c-only'] })).toBe('replaced');
    slotIs(OTHER_TAB);
    expect(storage.log).not.toContain('cmp:deleted');
  });

  it('a retry that fails once nothing unsaved is live offers exactly A with the error', async () => {
    const { h, aId, aCopy } = await pendingFailedRetirement();
    // A clean Open replaces the blank document while deletes still fail: the retry of A fails again.
    expect(await fileOpen(h, 'discard', { fileName: 'c.psd', ids: ['c-only'] })).toBe('replaced');
    await flush();
    expect(h.store.hasUnsavedChanges).toBe(false);
    slotIs(aCopy);
    expect(h.autoSave.autosaveMetadata).toEqual(aCopy.metadata);
    expect(h.autoSave.autosaveMetadata?.documentId).toBe(aId);
    expect(screen.getByTestId('autosave-recovery-banner')).toHaveTextContent(
      'Could not clear the recovery copy of the replaced document. Please try again.'
    );
  });
});
