/**
 * PEWORK-302 open defect, pinned as an expected failure (`it.fails`): it fails today, so the suite passes. When the
 * defect is fixed the case starts passing, `it.fails` turns red, and the pin is to be turned into a plain test.
 *
 * Undo then Redo, both accepted while the codec import is held, return the document to the dirty key the encode
 * captured, and the Undo closed the raster the capture aliased. `savePsd` now refuses that layer (the plain tests in
 * `AutoSaveContext.held-codec-import.test.tsx`: nothing empty is stored, the failure is reported once, the next
 * autosave stores the accepted state). What is still open is that the encode FAILS at all: a capture that aliases live
 * rasters has to be replaced by one pinned to what it reads, or deferred and taken again, so that the layer is drawn
 * from a raster that is alive and no failure is reported.
 *
 * The `zeroed` double (a closed bitmap that keeps its size and loses its pixels, `ownedBitmapFrom` in the pixel canvas
 * fixture) is a limit of the guard that stays pinned: the renderer sees a raster with a positive size and draws it, so
 * the export cannot tell and writes the layer blank. A browser reports a closed bitmap as 0 by 0, so this is a controlled
 * double and not an observed browser incident; it stays red until the capture owns what it reads.
 *
 * What is real and what is replaced is described in the main file; the closed-raster doubles are in the harness.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  beginTest,
  endTest,
  heldScenario,
  judge,
  warmCodec,
  type BitmapMode,
  type HoldSeam,
  type StorageSeam,
  type StoredRecord,
} from './held-codec-import.harness.ts';

const seams = vi.hoisted(() => ({
  hold: { ns: null, plain: null, release: () => undefined, promise: Promise.resolve(), held: 0 } as HoldSeam,
  storage: { slot: null, writes: [], gate: null, started: 0 } as StorageSeam,
}));

vi.mock('ag-psd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ag-psd')>();
  seams.hold.plain = { ...actual };
  seams.hold.ns = { ...actual };
  return seams.hold.ns;
});

vi.mock('../autosave-storage.ts', () => {
  const copy = (record: StoredRecord): StoredRecord => ({
    metadata: structuredClone(record.metadata),
    buffer: record.buffer.slice(0),
  });
  return {
    isAutosaveAvailable: () => true,
    loadAutosave: vi.fn(async () => (seams.storage.slot ? copy(seams.storage.slot) : null)),
    saveAutosave: vi.fn(async (record: StoredRecord) => {
      seams.storage.started += 1;
      if (seams.storage.gate) await seams.storage.gate;
      if (seams.storage.failNext) {
        const failure = seams.storage.failNext;
        seams.storage.failNext = null;
        throw failure;
      }
      seams.storage.slot = copy(record);
      seams.storage.writes.push(copy(record));
    }),
    clearAutosave: vi.fn(async () => {
      seams.storage.slot = null;
    }),
    clearAutosaveIfCurrent: vi.fn(async (accepts: (record: StoredRecord) => boolean) => {
      const current = seams.storage.slot;
      if (!current) return { status: 'missing' };
      if (accepts(copy(current)) !== true) return { status: 'other-copy', current: structuredClone(current.metadata) };
      seams.storage.slot = null;
      return { status: 'deleted', deleted: structuredClone(current.metadata) };
    }),
  };
});

beforeEach(async () => {
  await warmCodec();
  beginTest('browser', seams);
});

afterEach(() => {
  endTest(seams.hold);
});

const underMode = (bitmapMode: BitmapMode) => {
  endTest(seams.hold);
  beginTest(bitmapMode, seams);
};

describe('a record whose state was reached again by Undo and Redo is encoded from a closed raster', () => {
  it.fails('zeroed, Undo then Redo: the stored record is the accepted state, not an empty layer', async () => {
    underMode('zeroed');
    const result = await heldScenario({ seams, actions: ['undo+redo'] });
    expect(result.keyAfter).toBe(result.keyAtCapture);
    const stored = [...result.writesAtRelease, ...result.laterWrites];
    expect(stored.map(judge).filter((verdict) => verdict !== 'ok')).toEqual([]);
    expect(judge(result.slotLater)).toBe('ok');
  });

  it.fails(
    'with a bitmap that throws once closed, Undo and Redo do not make the encode fail: the layer is drawn from a raster that is alive',
    async () => {
      underMode('detached-throws');
      const result = await heldScenario({ seams, actions: ['undo+redo'] });
      expect(result.errors).toEqual([]);
    }
  );
});
