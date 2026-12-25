/**
 * PEWORK-1067: every ordering of a small set of storage events around an explicit Discard of the live document.
 *
 * The recovery slot holds one record, and the provider's storage operations run one after another. Around one
 * File > New + Discard of document A, five things can happen in any order: A is edited (a write is scheduled), the
 * debounce timers run (the write is issued and held), another tab writes its own record into the slot, the
 * Discard replaces A, and the held writes are released. This file runs ALL 120 orderings of those five steps, with
 * the held write parked at the encode stage or at the storage transaction, with and without a failing delete, from
 * two starting states (A autosaved its own copy; A was opened by Recover from a stored copy), and checks what the
 * slot holds once everything has settled against an oracle that looks only at the order in which writes LANDED:
 *
 *  - the document that was discarded never leaves its copy behind (the last record to land is retired when it is A's),
 *  - a record that is not the discarded document's (another tab's, the new document's) is never deleted,
 *  - a delete that fails deletes nothing, and the next load still offers what is in the slot,
 *  - no blanket clear is ever issued.
 *
 * The harness is the one of `AutoSaveContext.discard-retire.test.tsx`: the real StoreProvider, UnsavedChangesProvider,
 * CurrentToolProvider and AutoSaveProvider, with the IndexedDB slot, the PSD codec and the canvas renderer replaced.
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
import { useApp, type UseAppType } from '../../hooks/useApp.ts';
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
  /** Held encodes, taken in call order. */
  encodeGates: [] as Array<Promise<void>>,
  /** Document id of every record that landed in the slot, in landing order ('tab' for another tab's record). */
  landed: [] as string[],
  /** Ids of the discarded document's lifetime: its writes and encodes are the ones the gates hold. */
  discardedIds: new Set<string>(),
  /** When set, a write of any other document is held for good: only what the Discard itself left can be observed. */
  holdNewDocument: false,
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
      if (storage.holdNewDocument && !storage.discardedIds.has(record.metadata.documentId)) {
        await new Promise<void>(() => {
          // never settles
        });
      }
      const gate = storage.saveGates.shift();
      if (gate) await gate;
      storage.slot = { metadata: structuredClone(record.metadata), buffer: record.buffer.slice(0) };
      storage.log.push(`save:${new TextDecoder().decode(record.buffer)}`);
      storage.landed.push(record.metadata.documentId);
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
  savePsd: vi.fn(async (layers: LayersRecord) => {
    // The discarded document's layers are named `a-...`: only its encodes are held.
    const gate = Object.values(layers).some((layer) => layer.name.startsWith('a-'))
      ? storage.encodeGates.shift()
      : undefined;
    if (gate) await gate;
    return new TextEncoder().encode(
      `psd:${Object.values(layers)
        .map((layer) => layer.name)
        .sort()
        .join(',')}`
    ).buffer as ArrayBuffer;
  }),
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
  storage.encodeGates = [];
  storage.landed = [];
  storage.discardedIds = new Set();
  storage.holdNewDocument = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Step = 'edit' | 'run-timers' | 'other-tab-writes' | 'discard-new' | 'release-writes';
const STEPS: Step[] = ['edit', 'run-timers', 'other-tab-writes', 'discard-new', 'release-writes'];
type Stage = 'encode' | 'transaction';
type Start = 'own-copy' | 'recovered-copy';

function orderings<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, at) =>
    orderings([...items.slice(0, at), ...items.slice(at + 1)]).map((rest) => [item, ...rest])
  );
}
const ALL_ORDERS = orderings(STEPS);
const ORDERS_WITHOUT_OTHER_TAB = orderings(STEPS.filter((step) => step !== 'other-tab-writes'));

async function editLiveDocument(h: Harness) {
  await act(async () => {
    h.layers.createBlankLayer({ pos: { x: 0, y: 0, width: 4, height: 4 }, color: '#ff0000', opacity: 1 });
  });
  await flush();
}

async function startState(start: Start): Promise<{ h: Harness; discardedIds: Set<string> }> {
  if (start === 'own-copy') {
    const { h, aId } = await editableAWithStoredCopy();
    storage.landed = [aId];
    storage.discardedIds = new Set([aId]);
    return { h, discardedIds: storage.discardedIds };
  }
  storage.slot = structuredClone(CRASHED);
  storage.slot.buffer = bytes(A_BYTES);
  const { loadPsd } = await import('../psd-utils.ts');
  vi.mocked(loadPsd).mockResolvedValueOnce(psdDocument(['a-background', 'a-stroke']));
  const h = await load();
  await act(async () => {
    await h.autoSave.recoverFromAutosave();
  });
  expect(h.store.hasUnsavedChanges).toBe(true);
  storage.landed = [CRASHED.metadata.documentId];
  storage.discardedIds = new Set([h.store.documentId, CRASHED.metadata.documentId]);
  return { h, discardedIds: storage.discardedIds };
}

async function playOrdering(order: Step[], stage: Stage, failDeletes: boolean, start: Start, holdNew: boolean) {
  const { h, discardedIds } = await startState(start);
  storage.holdNewDocument = holdNew;
  const releases: Array<() => void> = [];
  const gate = () =>
    new Promise<void>((resolve) => {
      releases.push(resolve);
    });
  // The discarded document's first two writes (or encodes) after the start are held until a release step.
  (stage === 'encode' ? storage.encodeGates : storage.saveGates).push(gate(), gate());
  const releaseAll = async () => {
    for (const release of releases.splice(0)) release();
    await flush();
  };
  for (const step of order) {
    if (step === 'edit') await editLiveDocument(h);
    else if (step === 'run-timers') await advance(11_000);
    else if (step === 'other-tab-writes') {
      storage.slot = structuredClone(OTHER_TAB);
      storage.landed.push('tab');
    } else if (step === 'discard-new') {
      storage.failDeletes = failDeletes;
      expect(await fileNew(h, 'discard', BLANK)).toBe('replaced');
    } else await releaseAll();
  }
  // Settle: let everything held finish and every timer fire, twice (a released write schedules the next one).
  await releaseAll();
  await advance(60_000);
  await releaseAll();
  await advance(60_000);
  return { h, discardedIds };
}

function expectedSlotOwner(discardedIds: Set<string>, failDeletes: boolean): string | null {
  // A write of the new document that was held for good never landed, so it is not in `landed`.
  const last = storage.landed[storage.landed.length - 1];
  if (last === 'tab') return OTHER_TAB.metadata.documentId;
  // A record of the discarded document is retired, unless every delete fails: then it stays where it landed.
  if (discardedIds.has(last)) return failDeletes ? last : null;
  return last; // the new document's own copy
}

describe.each<{ start: Start; stage: Stage; failDeletes: boolean; holdNew: boolean; withOtherTab: boolean }>([
  // The new document's own writes are held for good: what is left in the slot is what the Discard alone did.
  { start: 'own-copy', stage: 'transaction', failDeletes: false, holdNew: true, withOtherTab: true },
  { start: 'own-copy', stage: 'transaction', failDeletes: false, holdNew: true, withOtherTab: false },
  { start: 'own-copy', stage: 'encode', failDeletes: false, holdNew: true, withOtherTab: false },
  { start: 'recovered-copy', stage: 'transaction', failDeletes: false, holdNew: true, withOtherTab: false },
  { start: 'own-copy', stage: 'transaction', failDeletes: true, holdNew: true, withOtherTab: false },
  // The new document's own writes land: they are never deleted by a late retirement of the discarded one.
  { start: 'own-copy', stage: 'transaction', failDeletes: false, holdNew: false, withOtherTab: true },
  { start: 'own-copy', stage: 'transaction', failDeletes: false, holdNew: false, withOtherTab: false },
])(
  'PEWORK-1067 orderings: start=$start, held write at $stage, failing deletes=$failDeletes, new writes held=$holdNew, other tab=$withOtherTab',
  (variant) => {
    it.each(
      (variant.withOtherTab ? ALL_ORDERS : ORDERS_WITHOUT_OTHER_TAB).map((order) => [order.join(' > '), order] as const)
    )('%s', async (_name, order) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { h, discardedIds } = await playOrdering(
        order,
        variant.stage,
        variant.failDeletes,
        variant.start,
        variant.holdNew
      );

      const owner = expectedSlotOwner(discardedIds, variant.failDeletes);
      expect(storage.slot?.metadata.documentId ?? null).toBe(owner);
      // Another tab's record is byte-identical when it is what the slot holds.
      if (owner === OTHER_TAB.metadata.documentId) slotIs(OTHER_TAB);
      // Never a blanket delete, and the discarded document's own live id is not the slot's owner afterwards.
      expect(storage.log).not.toContain('clear');
      expect(h.store.documentId).not.toBe([...discardedIds][0]);
      // A failed delete is never reported as success: the record that stayed is what the next load offers.
      storage.failDeletes = false;
      const next = await load();
      expect(next.autoSave.autosaveMetadata?.documentId ?? null).toBe(owner);
    });
  }
);
