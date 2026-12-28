/**
 * PEWORK-302 (asynchronous autosave raster lifetime): what autosave does when the PSD codec import it awaits is held
 * while the document changes underneath the layers it captured.
 *
 * `performAutosave` captures the layer records `getLayersForAutosave` returns. Those records alias the live rasters, and
 * `savePsd` reads them only after `await import('ag-psd')`. It is given a freshness callback that runs once the import
 * has resolved and before anything is rasterized (`mayEncode`: generation, dirty key, unsaved work, provisional History,
 * slot grant), and the same questions are asked again after the encode and in the storage queue. This file holds that
 * import with the real providers and the real encoder, does each action through the real store and hooks, and pins what
 * those fences do.
 *
 * Pinned here, as plain tests: every action that moves the dirty key is refused before a raster is read or a canvas is
 * made, the previous record stays, and the next accepted autosave writes once; the same actions run after the encode
 * but before its result is used are refused by the fences after it; run before the capture, while the write is held, or
 * after it, they store the right state; a cache-only promotion and a park-and-return are harmless. The one action the
 * key cannot see (Undo then Redo, same cursor and branch) returns to the captured key with the captured raster closed:
 * `savePsd` refuses that layer, the previous record stays, the failure is reported, and the next autosave stores the
 * accepted state. What that case still lacks (drawing from a live raster, so that no failure is reported at all) is in
 * `AutoSaveContext.held-codec-import.open-defect.test.tsx`.
 *
 * What is real: the providers, `useApp`, `useLayers`, `useHistory`, the presentation scope that closes promoted bitmaps,
 * `savePsd`, and `loadPsd` to read each stored record back. What is replaced: the recovery slot, the paint of a
 * navigation (accepted), the brush processor (a literal colour per stroke), canvases and ImageBitmaps (doubles), and the
 * codec import, which the test holds. NOT COVERED: a browser, a real IndexedDB transaction, a cold chunk load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import {
  beginTest,
  endTest,
  heldScenario,
  judge,
  staleReads,
  warmCodec,
  type ActionName,
  type BitmapMode,
  type HoldSeam,
  type ScenarioResult,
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

let mode: BitmapMode = 'browser';

beforeEach(async () => {
  await warmCodec();
  mode = 'browser';
  beginTest(mode, seams);
});

afterEach(() => {
  endTest(seams.hold);
});

const run = (actions: readonly ActionName[], options: Parameters<typeof heldScenario>[0]['phase'] = 'hold') =>
  heldScenario({ seams, actions, phase: options });

const sameKey = (record: { documentId: string; branchRevision: number; historyIndex: number } | null) =>
  record ? `${record.documentId}|${record.branchRevision}|${record.historyIndex}` : null;

/** Every canvas element an encode made for itself ends at zero size, and the encode never gave back a borrowed raster. */
function expectCustody(result: ScenarioResult) {
  for (const encode of result.encodes) {
    expect(encode.scratch.every(({ width, height }) => width === 0 && height === 0)).toBe(true);
  }
  expect(result.closedAtRelease).toBe(0);
  expect(result.canvasesReleasedByEncode).toBe(0);
}

const everything = (result: ScenarioResult) => [...result.writesAtRelease, ...result.laterWrites];

/**
 * A capture that is no longer wanted is refused by the freshness callback, after the import and before the export does any
 * work: no retired raster is read, no scratch canvas is made, and nothing is logged for a plain refusal.
 */
function expectRefusedBeforeAnyWork(result: ScenarioResult) {
  const stale = result.encodes[0]!;
  expect(stale.gate).toBe('refused');
  expect(stale.scratch).toEqual([]);
  expect(staleReads(result)).toEqual([]);
  expect(result.errors).toEqual([]);
}

/**
 * What a refused stale capture must leave behind, whichever way the code refuses it (a fence after the encode, or a
 * refusal before it): no record names the captured state, every record that was written is an accepted state with the
 * pixels of that state, there is exactly one write in all, it names the state the store ended in, and nothing loops.
 */
function expectRefusedAndRecovered(result: ScenarioResult) {
  const written = everything(result);
  expect(written.map(judge)).toEqual(['ok']);
  expect(written.map(sameKey)).toEqual([result.keyAfter]);
  expect(sameKey(result.slotLater)).toBe(result.keyAfter);
  expect(result.keyAfter).not.toBe(result.keyAtCapture);
  expect(result.encodes.length).toBeLessThanOrEqual(2);
  expect(result.pendingTimers).toBe(0);
  expectRefusedBeforeAnyWork(result);
  expectCustody(result);
}

describe('the held import and the layer records autosave captured', () => {
  it('control: the capture parks at the import, aliases the live raster, and the same state is stored when it is released', async () => {
    const result = await run(['none']);
    expect(result.heldCount).toBe(1);
    expect(result.encodes).toHaveLength(1);
    expect(result.encodes[0]!.aliasesLive).toBe(true);
    expect(result.encodes[0]!.gate).toBe('allowed');
    expect(staleReads(result)).toEqual([]);
    expect(result.writesAtRelease.map(judge)).toEqual(['ok']);
    expect(sameKey(result.slotAfterRelease)).toBe(result.keyAtCapture);
    expect(result.laterWrites).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.encodes[0]!.scratch.length).toBeGreaterThan(1);
    expectCustody(result);
  });

  it('the stored record before the hold was the valid previous state, so a refusal below leaves a real record behind', async () => {
    const result = await run(['none']);
    expect(judge(result.before)).toBe('ok');
    expect(result.before!.layers.photo).toBe('10,245,7,255');
    expect(result.slotAfterRelease!.layers.photo).toBe('20,235,7,255');
  });
});

describe('actions that move the dirty key while the import is held: the stale encode is refused', () => {
  it.each<ActionName>(['new stroke', 'undo', 'undo+new stroke'])(
    '%s: the captured state is never stored, and the next accepted state is stored once',
    async (action) => {
      const result = await run([action]);
      expect(result.heldCount).toBe(1);
      expectRefusedAndRecovered(result);
      expect(sameKey(result.laterWrites[0] ?? result.writesAtRelease[0]!)).toBe(result.keyAfter);
    }
  );

  it('undo: right after the release the slot holds the previous record or the newly accepted state, never the captured one', async () => {
    const result = await run(['undo']);
    expect([sameKey(result.before), result.keyAfter]).toContain(sameKey(result.slotAfterRelease));
    expect(sameKey(result.slotAfterRelease)).not.toBe(result.keyAtCapture);
    expect(judge(result.slotAfterRelease)).toBe('ok');
  });

  it.each<ActionName>(['new blank document', 'open another document'])(
    '%s: the replaced document is never stored, and the new document is stored once',
    async (action) => {
      const result = await run([action]);
      const written = everything(result);
      expect(written).toHaveLength(1);
      expect(written[0]!.documentId).not.toBe(result.before!.documentId);
      expect(result.slotLater!.documentId).toBe(written[0]!.documentId);
      expect(result.slotAfterRelease?.documentId ?? null).not.toBe(result.before!.documentId);
      expect(result.encodes.length).toBeLessThanOrEqual(2);
      expect(result.pendingTimers).toBe(0);
      expectRefusedBeforeAnyWork(result);
      expectCustody(result);
    }
  );

  it('save completes: the store marks the document saved and takes the file name', async () => {
    const result = await run(['save completes']);
    expect(result.unsavedAtEnd).toBe(false);
    expect(result.fileNameAtEnd).toBe('photo.psd');
  });

  it.each<ActionName>(['close live document', 'save completes'])(
    '%s: nothing is stored at all, and no copy of the captured state is left in the slot',
    async (action) => {
      const result = await run([action]);
      expect(everything(result)).toEqual([]);
      expect(result.slotAfterRelease).toBeNull();
      expect(result.slotLater).toBeNull();
      expect(result.encodes.length).toBeLessThanOrEqual(1);
      expect(result.pendingTimers).toBe(0);
      expectRefusedBeforeAnyWork(result);
      expectCustody(result);
    }
  );

  it.each<ActionName>(['delete extra layer', 'undo+delete extra layer'])(
    '%s on a two-layer document: no stored record has the deleted layer back, and the next state is stored once',
    async (action) => {
      const result = await heldScenario({ seams, actions: [action], twoLayers: true });
      const written = everything(result);
      expect(written).toHaveLength(1);
      expect(Object.keys(written[0]!.layers)).toEqual(['photo']);
      expect(written[0]!.layers.photo).toBe('200,10,10,255');
      expect(sameKey(written[0]!)).toBe(result.keyAfter);
      expect(Object.keys(result.slotAfterRelease!.layers).sort()).toEqual(
        result.writesAtRelease.length ? ['photo'] : ['extra', 'photo']
      );
      expect(result.encodes.length).toBeLessThanOrEqual(2);
      expectRefusedBeforeAnyWork(result);
      expectCustody(result);
    }
  );
});

describe('actions that move the dirty key after the encode finished, before its result is used: the fences after it refuse it', () => {
  it.each<ActionName>(['new stroke', 'undo', 'undo+new stroke'])(
    '%s: the captured state is never stored, and the next accepted state is stored once',
    async (action) => {
      const result = await run([action], 'encoded');
      expect(result.encodes[0]!.gate).toBe('allowed');
      expect(result.encodes[0]!.outcome).toBe('resolved');
      const written = everything(result);
      expect(written.map(judge)).toEqual(['ok']);
      expect(written.map(sameKey)).toEqual([result.keyAfter]);
      expect(sameKey(result.slotLater)).toBe(result.keyAfter);
      expect(result.keyAfter).not.toBe(result.keyAtCapture);
      expect(result.encodes.length).toBeLessThanOrEqual(2);
      expect(result.pendingTimers).toBe(0);
      expectCustody(result);
    }
  );

  it.each<ActionName>(['new blank document', 'close live document', 'save completes'])(
    '%s: no record of the captured document is stored',
    async (action) => {
      const result = await run([action], 'encoded');
      expect(result.encodes[0]!.gate).toBe('allowed');
      for (const record of everything(result)) expect(record.documentId).not.toBe(result.before!.documentId);
      expect(result.slotLater?.documentId ?? null).not.toBe(result.before!.documentId);
      expect(result.encodes.length).toBeLessThanOrEqual(2);
      expect(result.pendingTimers).toBe(0);
      expectCustody(result);
    }
  );

  it('Undo and Redo: the bytes were encoded before the raster was retired, so the stored record is the accepted state', async () => {
    const result = await run(['undo+redo'], 'encoded');
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expect(staleReads(result)).toEqual([]);
    expect(everything(result).map(judge)).toEqual(['ok']);
    expect(judge(result.slotLater)).toBe('ok');
    expectCustody(result);
  });
});

describe('a key that comes back after the stored copy was cleared in between', () => {
  it('Save, then Undo and Redo back to the captured key while held: the clear of the saved copy ended the capture, so it is refused before any raster is read', async () => {
    const result = await heldScenario({ seams, actions: ['save completes', 'undo+redo'] });
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expectRefusedBeforeAnyWork(result);
    expect(everything(result).map(judge)).toEqual(['ok']);
    expect(sameKey(result.slotLater)).toBe(result.keyAtCapture);
    expect(result.slotLater!.layers.photo).toBe('20,235,7,255');
    expect(result.encodes).toHaveLength(2);
    expect(result.pendingTimers).toBe(0);
    expectCustody(result);
  });

  it('the same schedule after the encode finished: the bytes were encoded before the raster was retired, and the check after the encode still drops them', async () => {
    const result = await heldScenario({ seams, actions: ['save completes', 'undo+redo'], phase: 'encoded' });
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expect(result.encodes[0]!.gate).toBe('allowed');
    expect(everything(result).map(judge)).toEqual(['ok']);
    expect(result.slotLater!.layers.photo).toBe('20,235,7,255');
    expect(result.encodes).toHaveLength(2);
    expectCustody(result);
  });
});

describe('a navigation that returns to the captured key but is not accepted yet is provisional', () => {
  it('Undo accepted, Redo parked while the import is held: the capture is refused before any raster is read, and the accepted state is stored once without another edit', async () => {
    const result = await heldScenario({ seams, actions: ['undo then redo parked'], then: ['accept parked redo'] });
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expectRefusedBeforeAnyWork(result);
    expect(everything(result).map(judge)).toEqual(['ok']);
    expect(sameKey(result.slotLater)).toBe(result.keyAtCapture);
    expect(result.slotLater!.layers.photo).toBe('20,235,7,255');
    expect(result.encodes).toHaveLength(2);
    expect(result.pendingTimers).toBe(0);
    expectCustody(result);
  });

  it('Undo accepted, Redo parked after the encode finished: the bytes are dropped by the check after it, and the accepted state is stored once', async () => {
    const result = await heldScenario({
      seams,
      actions: ['undo then redo parked'],
      phase: 'encoded',
      then: ['accept parked redo'],
    });
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expect(result.encodes[0]!.gate).toBe('allowed');
    expect(result.encodes[0]!.outcome).toBe('resolved');
    expect(everything(result).map(judge)).toEqual(['ok']);
    expect(result.slotLater!.layers.photo).toBe('20,235,7,255');
    expect(result.encodes).toHaveLength(2);
    expect(result.pendingTimers).toBe(0);
    expectCustody(result);
  });
});

describe('the provider is unmounted, or its storage fails, around the held import', () => {
  it('unmounted while the import is held: nothing is encoded, nothing is stored, and the previous record stays', async () => {
    const result = await heldScenario({ seams, actions: ['unmount the provider'] });
    expectRefusedBeforeAnyWork(result);
    expect(everything(result)).toEqual([]);
    expect(sameKey(result.slotLater)).toBe(sameKey(result.before));
    expect(result.encodes).toHaveLength(1);
    expectCustody(result);
  });

  it('unmounted after the encode finished: the bytes are dropped, nothing is stored, and the previous record stays', async () => {
    const result = await heldScenario({ seams, actions: ['unmount the provider'], phase: 'encoded' });
    expect(result.encodes[0]!.gate).toBe('allowed');
    expect(everything(result)).toEqual([]);
    expect(sameKey(result.slotLater)).toBe(sameKey(result.before));
    expect(result.encodes).toHaveLength(1);
    expectCustody(result);
  });

  it('a storage write that fails: the error is logged once, the previous record stays, and nothing retries it until the document changes', async () => {
    const result = await heldScenario({ seams, actions: ['storage write fails once'] });
    expect(result.errors).toEqual(['AutoSave: Failed to serialize or store document The storage quota was exceeded']);
    expect(everything(result)).toEqual([]);
    expect(sameKey(result.slotLater)).toBe(sameKey(result.before));
    expect(result.encodes).toHaveLength(1);
    expect(result.pendingTimers).toBe(0);
    expectCustody(result);
  });

  it('after a failed storage write the next accepted change stores its state once', async () => {
    const result = await heldScenario({ seams, actions: ['storage write fails once'], then: ['new stroke'] });
    expect(result.errors).toEqual(['AutoSave: Failed to serialize or store document The storage quota was exceeded']);
    expect(result.keyAfter).not.toBe(result.keyAtCapture);
    expect(everything(result).map(judge)).toEqual(['ok']);
    expect(sameKey(result.slotLater)).toBe(result.keyAfter);
    expect(result.encodes).toHaveLength(2);
    expect(result.pendingTimers).toBe(0);
    expectCustody(result);
  });
});

describe('actions the dirty key cannot see, or that leave the captured rasters alone', () => {
  it('a cache-only promotion of the same logical state lands during the hold: the capture read the cache canvas, so the stored record is the accepted state', async () => {
    const result = await heldScenario({ seams, actions: ['promotion lands'], prelude: 'late-promotion' });
    expect(result.closedWhileHeld).toBeGreaterThan(0);
    expect(staleReads(result)).toEqual([]);
    expect(result.writesAtRelease.map(judge)).toEqual(['ok']);
    expect(result.writesAtRelease[0]!.layers.photo).toBe('20,235,7,255');
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expect(result.laterWrites).toEqual([]);
    expectCustody(result);
  });

  it('a save result that carries no receipt marks nothing saved, so the held autosave still stores the accepted state', async () => {
    const result = await run(['save result without a receipt']);
    expect(result.unsavedAtEnd).toBe(true);
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expect(everything(result).map(judge)).toEqual(['ok']);
    expect(sameKey(result.slotLater)).toBe(result.keyAtCapture);
  });

  it('parking the photo and returning to it keeps every raster (same id, same key): the stored record is the accepted state', async () => {
    const result = await run(['park and switch back']);
    expect(staleReads(result)).toEqual([]);
    expect(result.writesAtRelease.map(judge)).toEqual(['ok']);
    expect(result.keyAfter).toBe(result.keyAtCapture);
    expectCustody(result);
  });

  it.each<[ActionName, 'pre' | 'write' | 'after']>([
    ['undo+redo', 'pre'],
    ['undo+redo', 'write'],
    ['undo+redo', 'after'],
    ['undo', 'pre'],
    ['new stroke', 'pre'],
    ['new stroke', 'write'],
    ['new stroke', 'after'],
    ['undo+new stroke', 'write'],
  ])(
    '%s run %s the encode reads a raster: every stored record is the accepted state it names',
    async (action, phase) => {
      const result = await run([action], phase);
      expect(staleReads(result)).toEqual([]);
      const written = [...result.writesAtRelease, ...result.laterWrites];
      expect(written.length).toBeGreaterThan(0);
      expect(written.map(judge)).toEqual(written.map(() => 'ok'));
      expect(judge(result.slotLater)).toBe('ok');
      expect(sameKey(result.slotLater)).toBe(result.keyAfter);
      expect(result.errors).toEqual([]);
      expect(result.pendingTimers).toBe(0);
      expectCustody(result);
    }
  );
});

describe('Undo then Redo while the import is held: the export refuses the closed raster', () => {
  // Both actions are accepted, the dirty key is the one the encode captured, and the Undo closed the raster the capture
  // aliased: no fence that compares keys can see it, so the refusal comes from the export itself (a browser reports a
  // closed bitmap as 0 by 0).
  it.each<[string, readonly ActionName[]]>([
    ['Undo then Redo', ['undo+redo']],
    ['two Undos then two Redos', ['undo', 'undo', 'redo', 'redo']],
  ])(
    '%s: nothing empty is stored, the failure is reported once, and the accepted state is stored afterwards',
    async (_label, actions) => {
      const result = await run(actions);
      expect(result.keyAfter).toBe(result.keyAtCapture);
      expect(result.errors).toEqual([expect.stringContaining('PSD raster source unavailable: photo')]);
      expect(result.writesAtRelease).toEqual([]);
      expect(
        everything(result)
          .map(judge)
          .filter((verdict) => verdict !== 'ok')
      ).toEqual([]);
      expect(result.laterWrites.length).toBeGreaterThan(0);
      expect(judge(result.slotLater)).toBe('ok');
    }
  );
});

describe('what a closed raster is, by double: the outcome of a refusal does not depend on it', () => {
  it.each<BitmapMode>(['browser', 'zeroed', 'detached-throws'])(
    '%s: a new stroke while held stores nothing of the stale encode, whether the closed raster reads empty, zeroed or throws',
    async (bitmapMode) => {
      endTest(seams.hold);
      beginTest(bitmapMode, seams);
      const result = await run(['new stroke']);
      expectRefusedAndRecovered(result);
    }
  );

  it.each<BitmapMode>(['browser', 'zeroed', 'detached-throws'])(
    '%s, Undo and Redo: the previous record stays until an accepted state is stored, and the key never repeats a write',
    async (bitmapMode) => {
      endTest(seams.hold);
      beginTest(bitmapMode, seams);
      const result = await run(['undo+redo']);
      expect(result.keyAfter).toBe(result.keyAtCapture);
      // Only the stored pixels differ between the doubles today (see the open-defect file); the key bookkeeping does not.
      expect(result.encodes.length).toBeLessThanOrEqual(2);
      expect(everything(result).length).toBeLessThanOrEqual(1);
      expect(result.pendingTimers).toBe(0);
      expect([sameKey(result.before), result.keyAfter]).toContain(sameKey(result.slotLater));
      expectCustody(result);
    }
  );
});

describe('an encode that fails while the document does not change', () => {
  it('the error is logged once, the aborted export gives its own canvases back, the previous record stays, and nothing retries it before the next edit', async () => {
    const result = await run(['encoder loses its 2d context']);
    expect(result.heldCount).toBe(1);
    expect(result.encodes).toHaveLength(1);
    expect(result.encodes[0]!.outcome).toBe('rejected');
    expect(result.errors).toEqual(['AutoSave: Failed to serialize or store document PSD requires a 2D canvas context']);
    expect(result.writesAtRelease).toEqual([]);
    expect(sameKey(result.slotAfterRelease)).toBe(sameKey(result.before));
    expect(result.encodes[0]!.scratch).toHaveLength(1);
    expect(result.encodes[0]!.scratch.every(({ width, height }) => width === 0 && height === 0)).toBe(true);
    expect(result.pendingTimers).toBe(0);
  });
});

/** A small deterministic generator, so a failing seed can be replayed by number. */
function generator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 48 schedules by default (about a second). `HELD_IMPORT_SWEEP_SEEDS=600` runs a larger sweep (about twenty seconds), and
 * `HELD_IMPORT_SWEEP_REPORT=1` prints the outcome classes with their counts and the schedules that stored a bad record.
 */
const SEEDS = Number(process.env.HELD_IMPORT_SWEEP_SEEDS ?? 48);

/** One schedule: where the actions run, which actions, and what a closed raster does. Valid for a history of three states. */
function scheduleFor(seed: number) {
  const next = generator(seed);
  const phase = (['pre', 'hold', 'hold', 'hold', 'encoded', 'write', 'after'] as const)[Math.floor(next() * 7)]!;
  const bitmapMode = (['browser', 'browser', 'zeroed', 'detached-throws'] as const)[Math.floor(next() * 4)]!;
  const count = 1 + Math.floor(next() * 4);
  const actions: ActionName[] = [];
  let cursor = 2;
  let length = 3;
  for (let index = 0; index < count; index += 1) {
    const choices: ActionName[] = ['new stroke'];
    if (cursor > 0) choices.push('undo');
    if (cursor < length - 1) choices.push('redo');
    const choice = choices[Math.floor(next() * choices.length)]!;
    actions.push(choice);
    if (choice === 'undo') cursor -= 1;
    else if (choice === 'redo') cursor += 1;
    else {
      length = cursor + 2;
      cursor += 1;
    }
  }
  return { phase, bitmapMode, actions };
}

describe('seeded sweep of action orders against the independent oracle', () => {
  it(`${SEEDS} schedules: a false-good record appears only when the key at release equals the key at capture and the encode read a retired raster`, async () => {
    const classes = new Map<string, number>();
    const falseGood: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { phase, bitmapMode, actions } = scheduleFor(seed);
      endTest(seams.hold);
      beginTest(bitmapMode, seams);
      const result = await heldScenario({ seams, actions, phase });
      const written = [...result.writesAtRelease, ...result.laterWrites];
      const verdicts = written.map(judge);
      const bad = verdicts.filter((verdict) => verdict !== 'ok');
      const stale = staleReads(result).length > 0;
      const aborted = result.encodes.some((encode) => encode.outcome === 'rejected');
      const label = `${phase}/${bitmapMode}`;
      const refused = result.encodes.some((encode) => encode.gate === 'refused');
      const klass = bad.length
        ? 'false-good'
        : refused
          ? 'refused'
          : aborted
            ? 'aborted'
            : stale
              ? 'stale-read'
              : 'clean';
      classes.set(`${label}:${klass}`, (classes.get(`${label}:${klass}`) ?? 0) + 1);
      const context = `seed ${seed} ${phase} ${bitmapMode} [${actions.join(', ')}]`;
      if (bad.length) falseGood.push(context);
      // The fences' boundary: only the key the dirty key cannot tell apart reaches a write after a stale read.
      if (bad.length) {
        expect(phase, context).toBe('hold');
        expect(result.keyAfter, context).toBe(result.keyAtCapture);
        expect(stale, context).toBe(true);
      }
      // A retired raster is read only when the key did not move: otherwise the freshness callback refuses first.
      if (stale) expect(result.keyAfter, context).toBe(result.keyAtCapture);
      // Every record that was written names an accepted state, whatever it holds is judged above; no run loops.
      expect(result.encodes.length, context).toBeLessThanOrEqual(3);
      expect(result.pendingTimers, context).toBe(0);
      // A refusal or an abort never leaves a custody leak or a borrowed raster given back by the encode.
      expect(result.closedAtRelease, context).toBe(0);
      for (const encode of result.encodes) {
        expect(
          encode.scratch.every(({ width, height }) => width === 0 && height === 0),
          context
        ).toBe(true);
      }
      // A record other than a false-good one is the accepted state; the last stored record names the live state.
      if (!bad.length && result.slotLater && phase !== 'write') expect(judge(result.slotLater), context).toBe('ok');
    }
    expect([...classes.keys()].length).toBeGreaterThan(1);
    if (process.env.HELD_IMPORT_SWEEP_REPORT) {
      process.stdout.write(`held-import sweep classes: ${JSON.stringify([...classes])}\n`);
      process.stdout.write(`held-import sweep false-good schedules: ${JSON.stringify(falseGood)}\n`);
    }
  });
});
