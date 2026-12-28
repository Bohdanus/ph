/**
 * PEWORK-302 open defect, pinned as expected failures (`it.fails`). Each case states the behaviour autosave should have;
 * it fails today, so the suite passes. When the defect is fixed the case starts passing, `it.fails` turns red, and the
 * pin is to be turned into a plain test.
 *
 * Undo then Redo, both accepted while the codec import is held, return the document to the dirty key the encode captured,
 * so the generation, dirty key, unsaved-work and provisional checks (the freshness callback after the import, the check
 * after the encode and the one in the storage queue) all pass, while the Undo closed the raster the capture aliased.
 * `savePsd` draws the closed raster after the import resolves, the layer is exported empty (the draw returns false and
 * does not throw), and `saveAutosave` replaces the valid previous record with it. The key does not change again, so the
 * empty record is never rewritten. The refusals of every action that does move the key are plain tests in
 * `AutoSaveContext.held-codec-import.test.tsx`.
 *
 * What is real and what is replaced is described in that file; the closed-raster doubles are in the harness.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  beginTest,
  endTest,
  heldScenario,
  judge,
  warmCodec,
  type ActionName,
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
  it.fails.each<[BitmapMode, readonly ActionName[]]>([
    ['browser', ['undo+redo']],
    ['zeroed', ['undo+redo']],
    ['browser', ['undo', 'undo', 'redo', 'redo']],
  ])('%s, %j: the stored record is the accepted state, not an empty layer', async (bitmapMode, actions) => {
    underMode(bitmapMode);
    const result = await heldScenario({ seams, actions });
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
