import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave, type AutoSaveContextType } from '../AutoSaveContext.tsx';
import { useApp, type UseAppType } from '../../hooks/useApp.ts';
import type { AutosaveMetadata } from '../autosave-storage.ts';
import type { PsdDocument } from '../psd-utils.ts';
import type { ImageLayerSource, Layer, LayersRecord } from '../layer-types.ts';
import type { DocumentFrame } from '../document-frame.ts';

// PEWORK-320 (ARCH-13-REC2): Recover must recover the copy the user was OFFERED, and must not disturb another copy or
// another document. The real StoreProvider, UnsavedChangesProvider (with its real confirmation dialog), AutoSaveProvider
// and `useApp` import boundary are mounted; only the IndexedDB slot, the PSD codec and the canvas renderer are
// replaced, because jsdom has neither IndexedDB nor canvas.
//
// Tests named `TRIPWIRE` use `it.fails`: they describe the required behaviour and pass today only because it is still
// missing. When the AutoSaveContext change in the candidate patch lands they go red as `it.fails`; flip them to `it`.
// The AutoSaveContext write itself is owned by PEWORK-95 / 302 / 66 / 262 and is not made here.

const storage = vi.hoisted(() => ({
  slot: null as { metadata: unknown; buffer: ArrayBuffer } | null,
  clears: 0,
  loads: 0,
  failNextRead: false,
  readGate: null as Promise<void> | null,
}));

const psd = vi.hoisted(() => ({
  documents: new Map<string, () => unknown>(),
  gate: null as Promise<void> | null,
  decoded: [] as string[],
}));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  loadAutosave: vi.fn(async () => {
    storage.loads += 1;
    if (storage.readGate) await storage.readGate;
    if (storage.failNextRead) {
      storage.failNextRead = false;
      throw new Error('IndexedDB read failed');
    }
    return storage.slot ? { metadata: storage.slot.metadata, buffer: storage.slot.buffer.slice(0) } : null;
  }),
  saveAutosave: vi.fn(async (record: { metadata: unknown; buffer: ArrayBuffer }) => {
    storage.slot = { metadata: record.metadata, buffer: record.buffer.slice(0) };
  }),
  clearAutosave: vi.fn(async () => {
    storage.clears += 1;
    storage.slot = null;
  }),
  // PEWORK-1067: a replaced document's copy is retired by compare-delete; a delete it commits counts as a clear.
  clearAutosaveIfCurrent: vi.fn(async (accepts: (record: { metadata: unknown; buffer: ArrayBuffer }) => boolean) => {
    const current = storage.slot;
    if (!current) return { status: 'missing' };
    if (!accepts({ metadata: current.metadata, buffer: current.buffer.slice(0) })) {
      return { status: 'other-copy', current: current.metadata };
    }
    storage.clears += 1;
    storage.slot = null;
    return { status: 'deleted', deleted: current.metadata };
  }),
}));

vi.mock('../psd-utils.ts', () => ({
  loadPsd: vi.fn(async (buffer: ArrayBuffer) => {
    const key = new TextDecoder().decode(buffer);
    psd.decoded.push(key);
    if (psd.gate) await psd.gate;
    const build = psd.documents.get(key);
    if (!build) throw new Error(`Unreadable PSD bytes: ${key}`);
    return build();
  }),
  savePsd: vi.fn(
    async (layers: LayersRecord) => new TextEncoder().encode(`replacement:${Object.keys(layers).length}`).buffer
  ),
}));

const SIZE = { width: 40, height: 30 };
const FRAME: DocumentFrame = { x: 0, y: 0, ...SIZE };
const A_BYTES = 'psd:A-two-layers';
const B_BYTES = 'psd:B-one-layer';

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
const decode = (buffer: ArrayBuffer | undefined): string => (buffer ? new TextDecoder().decode(buffer) : '');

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

function psdDocument(ids: string[], warnings: string[] = []): PsdDocument {
  return {
    size: { ...SIZE },
    warnings,
    layers: Object.fromEntries(ids.map((id, order) => [id, imageLayer(id, order)])) as LayersRecord,
  };
}

function metadata(fileName: string, savedAt: number): AutosaveMetadata {
  return {
    fileName,
    documentId: `crashed-${fileName}`,
    documentRevision: 3,
    branchRevision: 0,
    historyIndex: 2,
    toolName: 'draw',
    color: '#000000',
    backgroundColor: '#ffffff',
    totalSize: { ...SIZE },
    documentFrame: FRAME,
    savedAt,
  };
}

const A_METADATA = metadata('a.psd', 1_000);
const B_METADATA = metadata('b.psd', 2_000);

interface Harness {
  store: StoreData;
  autoSave: AutoSaveContextType;
  app: UseAppType;
}

function mountApp(): Harness {
  const harness = {} as Harness;
  const Probe = () => {
    const [store] = useStore();
    harness.store = store;
    harness.autoSave = useAutoSave();
    harness.app = useApp();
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

async function reload(): Promise<Harness> {
  cleanup();
  const harness = mountApp();
  await waitFor(() => expect(harness.autoSave.isCheckingAutosave).toBe(false));
  return harness;
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const storedText = () => (storage.slot ? decode(storage.slot.buffer) : null);
const storedMetadata = () => (storage.slot?.metadata ?? null) as AutosaveMetadata | null;
const layerIds = (h: Harness) => Object.keys(h.store.layers).sort();

/**
 * A reload in which the user starts editing before the startup read of the slot returns: the copy is then offered
 * while the current document is dirty, so the recovery hold stays and Recover must ask before replacing that work.
 */
async function reloadWithDirtyDocument(fileName: string, ids: string[]): Promise<Harness> {
  cleanup();
  let release: () => void = () => undefined;
  storage.readGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = mountApp();
  await act(async () => {
    await app.app.setImageFromUpload({ fileName, document: psdDocument(ids) }, { hasUnsavedChanges: true });
  });
  expect(app.store.hasUnsavedChanges).toBe(true);
  storage.readGate = null;
  await act(async () => {
    release();
    await flush();
  });
  await waitFor(() => expect(app.autoSave.isCheckingAutosave).toBe(false));
  expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
  return app;
}

/** Start Recover and leave it at the confirmation the user has not answered yet. */
// Returned inside an object: an async function that returned the pending promise itself would wait for it.
async function recoverUntilConfirmation(app: Harness): Promise<{ recovery: Promise<void> }> {
  let recovery: Promise<void> = Promise.resolve();
  await act(async () => {
    recovery = app.autoSave.recoverFromAutosave();
    await flush();
  });
  await screen.findByTestId('confirm-dialog');
  return { recovery };
}

async function answerConfirmation(button: 'confirm' | 'cancel', recovery: Promise<void>) {
  await act(async () => {
    fireEvent.click(screen.getByTestId(`confirm-dialog-${button}-button`));
    await recovery;
  });
}

beforeEach(() => {
  storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
  storage.clears = 0;
  storage.loads = 0;
  storage.failNextRead = false;
  storage.readGate = null;
  psd.documents.clear();
  psd.documents.set(A_BYTES, () => psdDocument(['a-background', 'a-stroke']));
  psd.documents.set(B_BYTES, () => psdDocument(['b-only']));
  psd.gate = null;
  psd.decoded = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('controls: behaviour that is already correct and must stay so', () => {
  it('ordinary Recover of the offered copy A restores A as unsaved work and leaves the stored copy', async () => {
    const app = await reload();
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });

    expect(layerIds(app)).toEqual(['a-background', 'a-stroke']);
    expect(app.store.hasUnsavedChanges).toBe(true);
    expect(app.autoSave.autosaveMetadata).toBeNull();
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('Discard on a dirty document restores A, lifts the hold, and the recovered document autosaves again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const app = await reloadWithDirtyDocument('c.psd', ['c-only']);
    const { recovery } = await recoverUntilConfirmation(app);
    await answerConfirmation('confirm', recovery);

    expect(layerIds(app)).toEqual(['a-background', 'a-stroke']);
    expect(app.autoSave.autosaveMetadata).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await flush();
    });
    await waitFor(() => expect(storedText()).toMatch(/^replacement:2/));
  });

  it('cancelling the discard confirmation reads nothing, decodes nothing and keeps the offer, the stored copy and the current document', async () => {
    const app = await reloadWithDirtyDocument('c.psd', ['c-only']);
    const readsBefore = storage.loads;

    const { recovery } = await recoverUntilConfirmation(app);
    await answerConfirmation('cancel', recovery);

    expect(storage.loads).toBe(readsBefore);
    expect(psd.decoded).toEqual([]);
    expect(layerIds(app)).toEqual(['c-only']);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('a storage read error imports nothing, deletes nothing and keeps the offer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = await reload();
    storage.failNextRead = true;

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });

    expect(app.store.hasImage).toBe(false);
    expect(psd.decoded).toEqual([]);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
    expect(storedText()).toBe(A_BYTES);
    expect(storage.clears).toBe(0);
  });

  it('a second Recover while the first is decoding is ignored: one read, one decode', async () => {
    let release: () => void = () => undefined;
    psd.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = await reload();
    const readsBefore = storage.loads;

    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = app.autoSave.recoverFromAutosave();
      await flush();
    });
    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });
    expect(storage.loads - readsBefore).toBe(1); // the second click read nothing
    await act(async () => {
      release();
      await first;
    });

    expect(psd.decoded).toEqual([A_BYTES]);
    expect(layerIds(app)).toEqual(['a-background', 'a-stroke']);
  });

  it('a copy that vanished before the read opens nothing and changes nothing else', async () => {
    const app = await reload();
    storage.slot = null;

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });

    expect(app.store.hasImage).toBe(false);
    expect(psd.decoded).toEqual([]);
    expect(storage.clears).toBe(0);
  });

  it('a user open that begins DURING the PSD decode wins over the recovery (revision captured before the decode)', async () => {
    let release: () => void = () => undefined;
    psd.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = await reload();
    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = app.autoSave.recoverFromAutosave();
      await flush();
    });
    psd.gate = null;
    await act(async () => {
      await app.app.setImageFromUpload({ fileName: 'b.psd', document: psdDocument(['b-only']) });
    });
    await act(async () => {
      release();
      await recovery;
    });

    expect(layerIds(app)).toEqual(['b-only']);
    expect(app.store.fileName).toBe('b.psd');
    expect(storedText()).toBe(A_BYTES);
    expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
  });
});

describe('Recover recovers the offered copy and only that', () => {
  it.fails(
    'TRIPWIRE: a document the user opens while the discard confirmation is still up is not overwritten when the old prompt is accepted',
    async () => {
      const app = await reloadWithDirtyDocument('c.psd', ['c-only']);
      const { recovery } = await recoverUntilConfirmation(app);

      // The confirmation is up; the user opens another document some other way. That open begins a replacement.
      await act(async () => {
        await app.app.setImageFromUpload({ fileName: 'b.psd', document: psdDocument(['b-only']) });
      });
      expect(layerIds(app)).toEqual(['b-only']);

      await answerConfirmation('confirm', recovery);

      expect(layerIds(app)).toEqual(['b-only']);
      expect(app.store.fileName).toBe('b.psd');
      expect(app.store.hasUnsavedChanges).toBe(false); // B was a clean open: the recovery must not mark it dirty
      expect(psd.decoded).toEqual([]); // an overtaken offer is not even read or decoded
      // The offered copy was never consumed.
      expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
      expect(storedText()).toBe(A_BYTES);
    }
  );

  it.fails(
    'TRIPWIRE: a slot replaced by B before the read is refused, never decoded as A, and B is offered instead',
    async () => {
      const app = await reload();
      expect(app.autoSave.autosaveMetadata).toEqual(A_METADATA);
      storage.slot = { metadata: B_METADATA, buffer: bytes(B_BYTES) }; // another tab saved over A after A was offered

      await act(async () => {
        await app.autoSave.recoverFromAutosave();
      });

      expect(psd.decoded).toEqual([]); // compared BEFORE the decode
      expect(app.store.hasImage).toBe(false); // B was not opened in place of the offered A
      expect(storedText()).toBe(B_BYTES);
      expect(storage.clears).toBe(0);
      expect(app.autoSave.autosaveMetadata).toEqual(B_METADATA); // the user is shown what is really stored
    }
  );

  it.fails(
    'TRIPWIRE: B replacing the stored A after A was read leaves B stored, offered and protected from autosave',
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let release: () => void = () => undefined;
      psd.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const app = await reload();

      let recovery: Promise<void> = Promise.resolve();
      await act(async () => {
        recovery = app.autoSave.recoverFromAutosave();
        await flush();
      });
      expect(psd.decoded).toEqual([A_BYTES]); // A was read and is being decoded
      storage.slot = { metadata: B_METADATA, buffer: bytes(B_BYTES) }; // B lands while A decodes

      await act(async () => {
        release();
        await recovery;
      });
      // The captured A buffer is a valid recovery of the copy that was offered.
      expect(layerIds(app)).toEqual(['a-background', 'a-stroke']);
      expect(app.store.hasUnsavedChanges).toBe(true);
      // B is not the user's to lose by this success: still offered, and nothing may autosave over it.
      expect(app.autoSave.autosaveMetadata).toEqual(B_METADATA);
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        await flush();
      });
      expect(storedText()).toBe(B_BYTES);
      expect(storedMetadata()).toEqual(B_METADATA);
      expect(storage.clears).toBe(0);
    }
  );

  it.fails(
    'TRIPWIRE: a copy that vanished before the read leaves nothing to recover: the offer is withdrawn and the hold lifted',
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const app = await reload();
      storage.slot = null; // cleared by another tab

      await act(async () => {
        await app.autoSave.recoverFromAutosave();
      });
      expect(app.store.hasImage).toBe(false);
      expect(app.autoSave.autosaveMetadata).toBeNull(); // not a dead offer that can never succeed

      // The hold is lifted: ordinary editing autosaves again.
      await act(async () => {
        await app.app.setImageFromUpload(
          { fileName: 'c.psd', document: psdDocument(['c-only']) },
          { hasUnsavedChanges: true }
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(2_000);
        await flush();
      });
      await waitFor(() => expect(storedText()).toMatch(/^replacement:1/));
    }
  );

  it.fails(
    'TRIPWIRE: a copy that vanished while the document was dirty and held lifts the hold, so the unsaved work autosaves again',
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const app = await reloadWithDirtyDocument('c.psd', ['c-only']);
      const { recovery } = await recoverUntilConfirmation(app);
      storage.slot = null; // cleared by another tab while the question was open
      await answerConfirmation('confirm', recovery);

      expect(layerIds(app)).toEqual(['c-only']);
      expect(app.autoSave.autosaveMetadata).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(2_000);
        await flush();
      });
      await waitFor(() => expect(storedText()).toMatch(/^replacement:1/));
    }
  );

  const IDENTITY_FIELDS: Array<[string, Partial<AutosaveMetadata>]> = [
    ['savedAt', { savedAt: 1_001 }],
    ['documentId', { documentId: 'crashed-other' }],
    ['documentRevision', { documentRevision: 4 }],
    ['branchRevision', { branchRevision: 1 }],
    ['historyIndex', { historyIndex: 3 }],
  ];

  it.fails(
    'TRIPWIRE: each identity field alone makes a stored copy a different copy than the one offered (before the read)',
    async () => {
      for (const [field, change] of IDENTITY_FIELDS) {
        storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
        psd.decoded = [];
        const app = await reload();
        const other = { ...A_METADATA, ...change };
        storage.slot = { metadata: other, buffer: bytes(B_BYTES) };
        await act(async () => {
          await app.autoSave.recoverFromAutosave();
        });
        expect(psd.decoded, field).toEqual([]);
        expect(app.store.hasImage, field).toBe(false);
        expect(app.autoSave.autosaveMetadata, field).toEqual(other);
      }
    }
  );

  it.fails(
    'TRIPWIRE: each identity field alone makes the copy stored after the read a different copy (after the read)',
    async () => {
      for (const [field, change] of IDENTITY_FIELDS) {
        storage.slot = { metadata: A_METADATA, buffer: bytes(A_BYTES) };
        let release: () => void = () => undefined;
        psd.gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const app = await reload();
        let recovery: Promise<void> = Promise.resolve();
        await act(async () => {
          recovery = app.autoSave.recoverFromAutosave();
          await flush();
        });
        const other = { ...A_METADATA, ...change };
        storage.slot = { metadata: other, buffer: bytes(B_BYTES) };
        psd.gate = null;
        await act(async () => {
          release();
          await recovery;
        });
        expect(layerIds(app), field).toEqual(['a-background', 'a-stroke']);
        expect(app.autoSave.autosaveMetadata, field).toEqual(other);
      }
    }
  );

  it.fails(
    'TRIPWIRE: a stale offer found while the current document is dirty keeps B stored and offered, and nothing autosaves over it',
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const app = await reloadWithDirtyDocument('c.psd', ['c-only']);
      const { recovery } = await recoverUntilConfirmation(app);
      storage.slot = { metadata: B_METADATA, buffer: bytes(B_BYTES) };
      await answerConfirmation('confirm', recovery);

      expect(layerIds(app)).toEqual(['c-only']); // the unsaved work was not replaced by anything
      expect(app.autoSave.autosaveMetadata).toEqual(B_METADATA);
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        await flush();
      });
      expect(storedText()).toBe(B_BYTES);
      expect(storage.clears).toBe(0);
    }
  );

  it.fails(
    'TRIPWIRE: a stale offer refreshed while NO hold was active re-establishes the hold, so the next edit cannot overwrite B unseen',
    async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const app = await reload(); // clean start: the hold was lifted when the offer was decided
      storage.slot = { metadata: B_METADATA, buffer: bytes(B_BYTES) };
      await act(async () => {
        await app.autoSave.recoverFromAutosave();
      });
      expect(app.autoSave.autosaveMetadata).toEqual(B_METADATA);

      await act(async () => {
        await app.app.setImageFromUpload(
          { fileName: 'c.psd', document: psdDocument(['c-only']) },
          { hasUnsavedChanges: true }
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        await flush();
      });
      expect(storedText()).toBe(B_BYTES);
      expect(app.autoSave.autosaveMetadata).toEqual(B_METADATA);
    }
  );

  it.fails(
    'TRIPWIRE: when the re-read after a successful recovery fails, the hold stays: a copy that may be there is never autosaved over',
    async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let release: () => void = () => undefined;
      psd.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const app = await reload();
      let recovery: Promise<void> = Promise.resolve();
      await act(async () => {
        recovery = app.autoSave.recoverFromAutosave();
        await flush();
      });
      storage.slot = { metadata: B_METADATA, buffer: bytes(B_BYTES) }; // B lands while A decodes
      storage.failNextRead = true; // and the re-read after the recovery fails
      psd.gate = null;
      await act(async () => {
        release();
        await recovery;
      });

      expect(layerIds(app)).toEqual(['a-background', 'a-stroke']);
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        await flush();
      });
      expect(storedText()).toBe(B_BYTES);
      expect(storage.clears).toBe(0);
    }
  );

  it.todo(
    'DECISION BLOCKER: when stored copies carry an identity that distinguishes identical metadata (a content digest or write nonce), a copy replaced by a different payload under identical metadata is refused and both copies are preserved'
  );

  it('DECISION BLOCKER (characterization): identical metadata with different bytes cannot be told apart, so the other bytes are opened as the offer', async () => {
    // Same savedAt / documentId / revisions / cursor: `sameAutosaveCopy` is satisfied. Nothing in the stored record
    // distinguishes the two payloads without an identity upgrade (a content digest or a write nonce), which is a
    // storage-format change that needs approval. This pins today's behaviour so the decision cannot be forgotten;
    // when an identity exists this test must flip to expecting a refusal that preserves both copies.
    const app = await reload();
    storage.slot = { metadata: { ...A_METADATA }, buffer: bytes(B_BYTES) };

    await act(async () => {
      await app.autoSave.recoverFromAutosave();
    });

    expect(psd.decoded).toEqual([B_BYTES]);
    expect(layerIds(app)).toEqual(['b-only']);
  });
});
