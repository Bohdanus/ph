import { describe, expect, it } from 'vitest';

import {
  ActiveStrokeJournal,
  FROZEN_INPUTS,
  HEADER_BYTES,
  JOURNAL_BOUND_BYTES,
  JOURNAL_VERSION,
  JournalError,
  SAMPLE_BYTES,
  decideRecovery,
  decodeJournal,
  equalityCriterion,
  f16Ulp,
  frozenDigest,
  lossPolicyFor,
  missingFrozenInputs,
  sampleCapacity,
  verifyFrozen,
  type FrozenInputs,
  type JournalErrorCode,
  type StrokeSample,
  type ToolClass,
} from '../active-stroke-journal';

const codeOf = (run: () => unknown): JournalErrorCode | 'no-error' => {
  try {
    run();
    return 'no-error';
  } catch (error) {
    if (error instanceof JournalError) return error.code;
    throw error;
  }
};

const frozenFor = (tool: ToolClass, over: FrozenInputs = {}): FrozenInputs => ({
  ...Object.fromEntries(FROZEN_INPUTS[tool].map((key) => [key, key === 'rngSeed' ? 1234 : `${key}#1`])),
  ...over,
});

const raw = (i: number): StrokeSample => ({
  x: 4 + ((i * 0.37) % 22) + 0.1,
  y: 4 + ((i * 0.53) % 22) + 0.3,
  pressure: 0.3 + ((i * 7) % 10) / 20,
  azimuth: (i * 0.01) % 6.28,
  altitude: 0.5 + ((i * 3) % 7) / 20,
  dt: 1 / 240,
});

const newJournal = (
  tool: ToolClass = 'smudge',
  over: Partial<ConstructorParameters<typeof ActiveStrokeJournal>[0]> = {}
) => new ActiveStrokeJournal({ tool, baseRevision: 7, frozen: frozenFor(tool), ...over });

/*
 * A small deterministic stroke engine. It stands in for the GPU: it reads the stroke's inputs
 * (samples, a seed, a source layer), carries state along the stroke (a pickup value, like a
 * smudge) and uses a counter-based generator keyed by the sample's ABSOLUTE index. What it can show
 * is that the journal captures everything such an engine needs; whether a real GPU is deterministic
 * across a device recreation is the card's unverified item and is not claimed here.
 */
const W = 32;
type Carried = { pickup: number };
type Snapshot = { canvas: Float32Array; carried: Carried };

const hash = (seed: number, index: number, k: number): number => {
  let h = (seed ^ Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(k + 1, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

function stroke(
  canvas: Float32Array,
  carried: Carried,
  samples: readonly StrokeSample[],
  firstIndex: number,
  seed: number,
  source: Float32Array
): void {
  samples.forEach((s, n) => {
    const index = firstIndex + n;
    const x0 = Math.floor(s.x);
    const y0 = Math.floor(s.y);
    const fx = s.x - x0;
    const fy = s.y - y0;
    const alpha = Math.min(1, s.pressure * 0.6 + s.altitude * 0.1);
    for (let dy = 0; dy < 3; dy++) {
      for (let dx = 0; dx < 3; dx++) {
        const p = (y0 + dy) * W + (x0 + dx);
        const w = [1 - fx, 1, fx][dx]! * [1 - fy, 1, fy][dy]! * alpha * 0.3;
        const target = carried.pickup + 0.05 * hash(seed, index, p) + s.dt;
        canvas[p] = canvas[p]! + (target - canvas[p]!) * Math.min(1, w);
      }
    }
    const c = (y0 + 1) * W + (x0 + 1);
    carried.pickup = 0.9 * carried.pickup + 0.1 * (canvas[c]! + source[c]!);
  });
}

const gradient = (offset: number): Float32Array =>
  Float32Array.from({ length: W * W }, (_, i) => ((i + offset) % 17) / 17);
const BASE = gradient(0);
const SOURCE = gradient(5);
const clone = (a: Float32Array) => Float32Array.from(a);

const reference = (samples: readonly StrokeSample[], seed = 1234): Snapshot => {
  const canvas = clone(BASE);
  const carried = { pickup: 0 };
  stroke(canvas, carried, samples, 0, seed, SOURCE);
  return { canvas, carried };
};

/** What a recovery does with a journal's bytes: the snapshots map holds checkpoint snapshots by id. */
const replay = (bytes: Uint8Array, snapshots: Map<number, Snapshot> = new Map(), source = SOURCE): Snapshot => {
  const journal = decodeJournal(bytes);
  const from =
    journal.checkpointRef > 0 ? snapshots.get(journal.checkpointRef)! : { canvas: BASE, carried: { pickup: 0 } };
  const canvas = clone(from.canvas);
  const carried = { ...from.carried };
  stroke(canvas, carried, journal.samples, journal.firstSampleIndex, journal.rngSeed, source);
  return { canvas, carried };
};

describe('finding 1: the size bound', () => {
  it('a sample is 24 bytes and the whole journal is bounded at 16 KiB', () => {
    expect(SAMPLE_BYTES).toBe(24);
    expect(JOURNAL_BOUND_BYTES).toBe(16_384);
    expect(HEADER_BYTES).toBe(36);
  });

  it('holds 681 samples with its header (682 if the header were free), as the card computes', () => {
    expect(sampleCapacity()).toBe(681);
    expect(sampleCapacity(JOURNAL_BOUND_BYTES, 0)).toBe(682);
    expect(HEADER_BYTES + 681 * SAMPLE_BYTES).toBe(16_380);
    expect(HEADER_BYTES + 682 * SAMPLE_BYTES).toBeGreaterThan(JOURNAL_BOUND_BYTES);
  });

  it('that is 2.84 seconds of stroke at 240 Hz and 0.68 at 1000 Hz', () => {
    expect(681 / 240).toBeCloseTo(2.8375, 4);
    expect(682 / 240).toBeCloseTo(2.8417, 4);
    expect(681 / 1000).toBe(0.681);
  });

  it('refuses a bound that cannot hold the header', () => {
    expect(codeOf(() => sampleCapacity(HEADER_BYTES - 1))).toBe('over-bound');
    expect(sampleCapacity(HEADER_BYTES)).toBe(0);
    expect(codeOf(() => newJournal('smudge', { boundBytes: HEADER_BYTES - 1 }))).toBe('over-bound');
    // A journal that could hold no sample is not a journal.
    expect(codeOf(() => newJournal('smudge', { boundBytes: HEADER_BYTES }))).toBe('over-bound');
    expect(codeOf(() => newJournal('smudge', { boundBytes: HEADER_BYTES + SAMPLE_BYTES - 1 }))).toBe('over-bound');
    expect(codeOf(() => newJournal('smudge', { boundBytes: HEADER_BYTES + SAMPLE_BYTES }))).toBe('no-error');
  });

  it('a bound of one sample, resample-safe, folds new samples into the one held and keeps total time', () => {
    const journal = newJournal('liquify', { resampleSafe: true, boundBytes: HEADER_BYTES + SAMPLE_BYTES });
    const results = [0, 1, 2, 3].map((i) => journal.append({ ...raw(i), dt: 0.25 }));
    expect(results.map((r) => r.action)).toEqual(['appended', 'compacted', 'compacted', 'compacted']);
    expect(results[1]).toMatchObject({ dropped: 1 });
    expect(journal.sampleCount).toBe(1);
    expect(journal.byteLength).toBe(HEADER_BYTES + SAMPLE_BYTES);
    expect(journal.tail[0]!.dt).toBe(1);
    expect(journal.tail[0]!.x).toBe(Math.fround(raw(0).x));
    expect(journal.totalAppended).toBe(4);
  });

  it('a journal filled to capacity encodes within the bound, and the next sample is not silently added', () => {
    const journal = newJournal();
    for (let i = 0; i < 681; i++) expect(journal.append(raw(i)).action).toBe('appended');
    expect(journal.byteLength).toBe(16_380);
    expect(journal.encode().length).toBeLessThanOrEqual(JOURNAL_BOUND_BYTES);
    expect(journal.append(raw(681)).action).toBe('needs-checkpoint');
    expect(journal.sampleCount).toBe(681);
    expect(journal.totalAppended).toBe(681);
  });
});

describe('finding 3: frozen inputs', () => {
  it('lists, per tool class, every input the stroke reads', () => {
    expect(FROZEN_INPUTS['clone-stamp']).toEqual([
      'toolParams',
      'preStrokeSnapshot',
      'selectionMask',
      'docTransform',
      'rngSeed',
      'brushDynamics',
      'sourceLayer',
    ]);
    expect(FROZEN_INPUTS.smudge).toEqual(FROZEN_INPUTS['clone-stamp']);
    expect(FROZEN_INPUTS.liquify).toEqual(['toolParams', 'preStrokeSnapshot', 'selectionMask', 'docTransform']);
  });

  it.each(['clone-stamp', 'smudge', 'liquify'] as const)('%s cannot begin without any one of its inputs', (tool) => {
    for (const key of FROZEN_INPUTS[tool]) {
      const frozen = Object.fromEntries(Object.entries(frozenFor(tool)).filter(([k]) => k !== key));
      expect(
        codeOf(() => new ActiveStrokeJournal({ tool, baseRevision: 1, frozen })),
        `${tool} without ${key}`
      ).toBe('missing-frozen-input');
      expect(missingFrozenInputs(tool, frozen)).toEqual([key]);
    }
    expect(codeOf(() => new ActiveStrokeJournal({ tool, baseRevision: 1, frozen: frozenFor(tool) }))).toBe('no-error');
  });

  it('an empty value is as missing as an absent key, and the message names what is missing', () => {
    expect(missingFrozenInputs('smudge', frozenFor('smudge', { sourceLayer: '', selectionMask: '' }))).toEqual([
      'selectionMask',
      'sourceLayer',
    ]);
    expect(() => newJournal('smudge', { frozen: {} })).toThrow(/toolParams.*sourceLayer/);
  });

  it('a prototype-chain name is not a tool class', () => {
    expect(codeOf(() => new ActiveStrokeJournal({ tool: 'toString' as never, baseRevision: 1, frozen: {} }))).toBe(
      'invalid-journal'
    );
    expect(codeOf(() => missingFrozenInputs('constructor' as never, {}))).toBe('invalid-journal');
  });

  it('the digest ignores key order and changes with any value or key', () => {
    const a = frozenFor('smudge');
    const reordered = Object.fromEntries(Object.entries(a).reverse());
    expect(frozenDigest(reordered)).toBe(frozenDigest(a));
    expect(frozenDigest({ ...a, sourceLayer: 'sourceLayer#2' })).not.toBe(frozenDigest(a));
    expect(frozenDigest({ ...a, extra: 1 })).not.toBe(frozenDigest(a));
    expect(frozenDigest({ ...a, rngSeed: 1235 })).not.toBe(frozenDigest(a));
  });

  it('a replay handed different frozen inputs is refused, the same ones accepted', () => {
    const frozen = frozenFor('smudge');
    const journal = newJournal('smudge', { frozen });
    journal.append(raw(0));
    const decoded = decodeJournal(journal.encode());
    expect(codeOf(() => verifyFrozen(decoded, frozen))).toBe('no-error');
    expect(codeOf(() => verifyFrozen(decoded, { ...frozen, sourceLayer: 'sourceLayer#2' }))).toBe('frozen-mismatch');
    const { sourceLayer: _omitted, ...without } = frozen;
    expect(codeOf(() => verifyFrozen(decoded, without))).toBe('missing-frozen-input');
  });

  it('mutable state read at replay time breaks equality; the frozen copy keeps it', () => {
    const journal = newJournal();
    const stored = Array.from({ length: 200 }, (_, i) => (journal.append(raw(i)) as { sample: StrokeSample }).sample);
    const expected = reference(stored);
    const bytes = journal.encode();
    const edited = clone(SOURCE);
    for (let i = 0; i < edited.length; i++) edited[i] = edited[i]! * 0.5 + 0.1; // the source layer changed after the stroke began
    expect(replay(bytes, new Map(), edited).canvas).not.toEqual(expected.canvas);
    expect(replay(bytes, new Map(), SOURCE).canvas).toEqual(expected.canvas);
  });
});

describe('the journal bytes', () => {
  const sample: StrokeSample = { x: 1.5, y: 2.5, pressure: 0.25, azimuth: 1, altitude: 0.75, dt: 0.5 };

  it('lays out the header exactly', () => {
    const journal = newJournal('smudge', { baseRevision: 0x01020304 });
    journal.append(sample);
    const bytes = journal.encode();
    expect([...bytes.subarray(0, 4)]).toEqual([0x41, 0x53, 0x4a, 0x31]); // "ASJ1"
    const view = new DataView(bytes.buffer);
    expect(JOURNAL_VERSION).toBe(1);
    expect(view.getUint16(4, true)).toBe(1);
    expect(view.getUint8(6)).toBe(1); // smudge
    expect(view.getUint8(7)).toBe(0); // recording, not compacted, no checkpoint
    expect(view.getUint32(8, true)).toBe(0x01020304);
    expect(view.getUint32(12, true)).toBe(1234);
    expect(view.getUint32(16, true)).toBe(1);
    expect(view.getUint32(20, true)).toBe(0);
    expect(view.getUint32(24, true)).toBe(frozenDigest(frozenFor('smudge')));
    expect(view.getUint32(28, true)).toBe(0);
    expect(bytes.length).toBe(HEADER_BYTES + SAMPLE_BYTES);
    expect(view.getFloat32(HEADER_BYTES, true)).toBe(1.5);
    expect(view.getFloat32(HEADER_BYTES + 20, true)).toBe(0.5);
  });

  it('round-trips every field, for each tool and each state', () => {
    for (const tool of ['clone-stamp', 'smudge', 'liquify'] as const) {
      const journal = newJournal(tool);
      for (let i = 0; i < 5; i++) journal.append(raw(i));
      let decoded = decodeJournal(journal.encode());
      expect(decoded).toMatchObject({ tool, state: 'recording', compacted: false, checkpointRef: 0, baseRevision: 7 });
      expect(decoded.samples.length).toBe(5);
      journal.beginCommit();
      decoded = decodeJournal(journal.encode());
      expect(decoded.state).toBe('commit-started');
      journal.markCommitted();
      decoded = decodeJournal(journal.encode());
      expect(decoded.state).toBe('committed');
      expect(decoded.rngSeed).toBe(tool === 'liquify' ? 0 : 1234);
    }
  });

  it('stores f32 values and hands the stored sample back, so a live stroke can use what replay will read', () => {
    const journal = newJournal();
    const result = journal.append({ x: 10.3, y: 7.1, pressure: 0.1, azimuth: 0.2, altitude: 0.3, dt: 1 / 240 });
    expect(result.action).toBe('appended');
    const stored = (result as { sample: StrokeSample }).sample;
    expect(stored.x).toBe(Math.fround(10.3));
    expect(stored.x).not.toBe(10.3);
    expect(decodeJournal(journal.encode()).samples[0]).toEqual(stored);
  });

  it('a live stroke fed unrounded doubles differs from its own replay; fed the stored samples it does not', () => {
    const journal = newJournal();
    const raws = Array.from({ length: 200 }, (_, i) => raw(i));
    const stored = raws.map((r) => (journal.append(r) as { sample: StrokeSample }).sample);
    const replayed = replay(journal.encode());
    expect(reference(stored).canvas).toEqual(replayed.canvas);
    expect(reference(raws).canvas).not.toEqual(replayed.canvas);
  });

  it('refuses every truncation, an extra byte, and a flipped bit in any byte', () => {
    const journal = newJournal();
    for (let i = 0; i < 3; i++) journal.append(raw(i));
    const bytes = journal.encode();
    expect(bytes.length).toBe(HEADER_BYTES + 3 * SAMPLE_BYTES);
    for (let length = 0; length < bytes.length; length++) {
      expect(
        codeOf(() => decodeJournal(bytes.subarray(0, length))),
        `length ${length}`
      ).toBe('invalid-journal');
    }
    expect(codeOf(() => decodeJournal(Uint8Array.from([...bytes, 0])))).toBe('invalid-journal');
    for (let at = 0; at < bytes.length; at++) {
      const flipped = Uint8Array.from(bytes);
      flipped[at] = flipped[at]! ^ 0x01;
      expect(
        codeOf(() => decodeJournal(flipped)),
        `bit flip at byte ${at}`
      ).toBe('invalid-journal');
    }
  });

  /** Recomputes the checksum after a hand edit, so only the structural check can catch the edit. */
  const fnv = (bytes: Uint8Array, seed: number): number => {
    let h = seed >>> 0;
    for (const byte of bytes) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
    return h >>> 0;
  };
  const resigned = (bytes: Uint8Array, edit: (view: DataView) => void): Uint8Array => {
    const copy = Uint8Array.from(bytes);
    const view = new DataView(copy.buffer);
    edit(view);
    view.setUint32(32, fnv(copy.subarray(HEADER_BYTES), fnv(copy.subarray(0, 32), 0x811c9dc5)), true);
    return copy;
  };

  it('refuses a well-signed journal whose structure is wrong', () => {
    const journal = newJournal();
    for (let i = 0; i < 3; i++) journal.append(raw(i));
    const bytes = journal.encode();
    expect(codeOf(() => decodeJournal(resigned(bytes, () => undefined)))).toBe('no-error'); // the helper itself is sound
    const cases: Array<[string, (view: DataView) => void]> = [
      ['a later version', (v) => v.setUint16(4, 2, true)],
      ['version zero', (v) => v.setUint16(4, 0, true)],
      ['an unknown tool id', (v) => v.setUint8(6, 3)],
      ['an unknown state id', (v) => v.setUint8(7, 3 << 2)],
      ['a reserved flag bit', (v) => v.setUint8(7, 0x10)],
      ['a count larger than the bytes', (v) => v.setUint32(16, 4, true)],
      ['a count smaller than the bytes', (v) => v.setUint32(16, 2, true)],
      ['a checkpoint flag with no reference', (v) => v.setUint8(7, 2)],
      ['a checkpoint reference with no flag', (v) => v.setUint32(20, 9, true)],
    ];
    for (const [label, edit] of cases) {
      expect(
        codeOf(() => decodeJournal(resigned(bytes, edit))),
        label
      ).toBe('invalid-journal');
    }
    // A flag and reference that agree are fine.
    expect(
      decodeJournal(
        resigned(bytes, (v) => {
          v.setUint8(7, 2);
          v.setUint32(20, 9, true);
        })
      ).checkpointRef
    ).toBe(9);
  });

  it('refuses a journal over the bound even if it is well formed', () => {
    const journal = newJournal('smudge', { boundBytes: HEADER_BYTES + 10 * SAMPLE_BYTES });
    for (let i = 0; i < 10; i++) journal.append(raw(i));
    const bytes = journal.encode();
    expect(codeOf(() => decodeJournal(bytes, HEADER_BYTES + 10 * SAMPLE_BYTES))).toBe('no-error');
    expect(codeOf(() => decodeJournal(bytes, HEADER_BYTES + 10 * SAMPLE_BYTES - 1))).toBe('over-bound');
  });

  it('refuses a sample that is not a finite, non-negative-dt number, and a bad base revision', () => {
    const journal = newJournal();
    for (const bad of [
      { ...sample, x: Number.NaN },
      { ...sample, y: Number.POSITIVE_INFINITY },
      { ...sample, pressure: '0.5' as never },
      { ...sample, dt: -0.001 },
    ]) {
      expect(codeOf(() => journal.append(bad))).toBe('invalid-sample');
    }
    expect(journal.sampleCount).toBe(0);
    for (const baseRevision of [-1, 1.5, 2 ** 32, Number.NaN]) {
      expect(codeOf(() => newJournal('smudge', { baseRevision }))).toBe('invalid-journal');
    }
    expect(codeOf(() => newJournal('smudge', { frozen: frozenFor('smudge', { rngSeed: 'abc' }) }))).toBe(
      'invalid-journal'
    );
  });
});

describe('replay matches an uninterrupted run', () => {
  it('after a loss mid-stroke, replaying the journal then continuing gives the uninterrupted result exactly', () => {
    const journal = newJournal();
    const all = Array.from({ length: 300 }, (_, i) => raw(i));
    const stored: StrokeSample[] = [];
    for (let i = 0; i < 180; i++) stored.push((journal.append(all[i]!) as { sample: StrokeSample }).sample);
    // The device is lost here: the engine's canvas and carried state are gone; the journal bytes survive.
    const recovered = replay(journal.encode());
    expect(recovered.canvas).toEqual(reference(stored).canvas);
    for (let i = 180; i < 300; i++) stored.push((journal.append(all[i]!) as { sample: StrokeSample }).sample);
    stroke(recovered.canvas, recovered.carried, stored.slice(180), 180, 1234, SOURCE);
    const uninterrupted = reference(stored);
    expect(recovered.canvas).toEqual(uninterrupted.canvas);
    expect(recovered.carried).toEqual(uninterrupted.carried);
  });

  it('a fresh engine instance (a recreated device) replays identically, however many times', () => {
    const journal = newJournal('clone-stamp');
    for (let i = 0; i < 250; i++) journal.append(raw(i));
    const bytes = journal.encode();
    const first = replay(bytes);
    for (let attempt = 0; attempt < 5; attempt++) expect(replay(bytes).canvas).toEqual(first.canvas);
  });

  it('a different seed or a different sample order gives a different result: the journal is not vacuous', () => {
    const journal = newJournal();
    const stored = Array.from({ length: 100 }, (_, i) => (journal.append(raw(i)) as { sample: StrokeSample }).sample);
    expect(reference(stored, 99).canvas).not.toEqual(reference(stored).canvas);
    expect(reference([...stored].reverse()).canvas).not.toEqual(reference(stored).canvas);
  });
});

describe('finding 2: overflow, checkpoint', () => {
  /** Drives a long stroke, checkpointing whenever the journal asks, and keeps each snapshot. */
  const longStroke = (count: number, over: Partial<ConstructorParameters<typeof ActiveStrokeJournal>[0]> = {}) => {
    const journal = newJournal('smudge', over);
    const canvas = clone(BASE);
    const carried = { pickup: 0 };
    const snapshots = new Map<number, Snapshot>();
    const stored: StrokeSample[] = [];
    let nextRef = 1;
    for (let i = 0; i < count; i++) {
      let result = journal.append(raw(i));
      if (result.action === 'needs-checkpoint') {
        snapshots.set(nextRef, { canvas: clone(canvas), carried: { ...carried } });
        journal.takeCheckpoint(nextRef++);
        result = journal.append(raw(i));
      }
      const sample = (result as { sample: StrokeSample }).sample;
      stored.push(sample);
      stroke(canvas, carried, [sample], i, 1234, SOURCE);
      expect(journal.byteLength).toBeLessThanOrEqual(journal.boundBytes);
    }
    return { journal, canvas, carried, snapshots, stored };
  };

  it('a 2,000-sample stroke checkpoints, never exceeds the bound, and logs why', () => {
    const { journal } = longStroke(2000);
    expect(journal.log.filter((e) => e.kind === 'checkpoint').length).toBe(2); // at 681 and 1362
    expect(journal.log[0]).toMatchObject({ kind: 'checkpoint', atSample: 681 });
    expect(journal.log[1]).toMatchObject({ kind: 'checkpoint', atSample: 1362 });
    expect(journal.log[0]!.reason).toMatch(/681 samples reached the bound of 16384 bytes.*not resample-safe/);
    expect(journal.compacted).toBe(false);
    expect(journal.totalAppended).toBe(2000);
    expect(journal.firstSampleIndex + journal.sampleCount).toBe(2000);
    expect(journal.checkpoint).toBe(2);
  });

  it('replaying from the last checkpoint plus the tail equals the uninterrupted run exactly', () => {
    const { journal, canvas, carried, snapshots } = longStroke(2000);
    const replayed = replay(journal.encode(), snapshots);
    expect(replayed.canvas).toEqual(canvas);
    expect(replayed.carried).toEqual(carried);
  });

  it('a replay from the result tiles alone, without the carried state, diverges', () => {
    const { journal, canvas, snapshots } = longStroke(2000);
    const tilesOnly = new Map([...snapshots].map(([id, s]) => [id, { canvas: s.canvas, carried: { pickup: 0 } }]));
    expect(replay(journal.encode(), tilesOnly).canvas).not.toEqual(canvas);
  });

  it('a replay that restarts the generator at index 0 for the tail diverges: the absolute index is journaled', () => {
    const { journal, canvas, snapshots } = longStroke(2000);
    const decoded = decodeJournal(journal.encode());
    expect(decoded.firstSampleIndex).toBe(1362);
    const from = snapshots.get(decoded.checkpointRef)!;
    const wrong = clone(from.canvas);
    stroke(wrong, { ...from.carried }, decoded.samples, 0, decoded.rngSeed, SOURCE);
    expect(wrong).not.toEqual(canvas);
  });

  it('a checkpoint empties the tail and a stroke ending exactly on the bound needs none', () => {
    const exact = longStroke(681);
    expect(exact.journal.log).toEqual([]);
    expect(exact.journal.sampleCount).toBe(681);
    expect(longStroke(682).journal.log.length).toBe(1);
  });

  it('a checkpoint reference must be a positive u32', () => {
    for (const ref of [0, -1, 1.5, 2 ** 32, Number.NaN]) {
      expect(
        codeOf(() => newJournal().takeCheckpoint(ref)),
        String(ref)
      ).toBe('invalid-journal');
    }
  });
});

describe('finding 2: overflow, compaction for a resample-safe tool', () => {
  const filled = (extra = 0) => {
    const journal = newJournal('liquify', { resampleSafe: true });
    let last;
    for (let i = 0; i < 681 + extra; i++) last = journal.append({ ...raw(i), dt: 0.5 });
    return { journal, last };
  };

  it('halves the journal at the bound, folds dt so total time is kept, and flags it compacted', () => {
    const { journal, last } = filled(1);
    expect(last).toMatchObject({ action: 'compacted', dropped: 340 });
    expect(journal.sampleCount).toBe(342); // 340 pairs + the odd one + the new sample
    expect(journal.compacted).toBe(true);
    expect(journal.byteLength).toBeLessThanOrEqual(journal.boundBytes);
    expect(journal.totalAppended).toBe(682);
    const total = journal.tail.reduce((sum, s) => sum + s.dt, 0);
    expect(total).toBe(682 * 0.5); // exact: 0.5 is representable
    expect(journal.log).toHaveLength(1);
    expect(journal.log[0]).toMatchObject({ kind: 'compacted', atSample: 681 });
    expect(journal.log[0]!.reason).toMatch(/681 samples reached the 681-sample bound of 16384 bytes/);
  });

  it('keeps every other sample, the first of each pair', () => {
    const { journal } = filled(1);
    expect(journal.tail[0]!.x).toBe(Math.fround(raw(0).x));
    expect(journal.tail[1]!.x).toBe(Math.fround(raw(2).x));
    expect(journal.tail[0]!.dt).toBe(1);
    expect(journal.tail[340]!.x).toBe(Math.fround(raw(680).x)); // the odd one out
    expect(journal.tail[340]!.dt).toBe(0.5);
  });

  it('survives many compactions without exceeding the bound or losing time', () => {
    const journal = newJournal('liquify', { resampleSafe: true });
    for (let i = 0; i < 10_000; i++) {
      journal.append({ ...raw(i), dt: 0.25 });
      expect(journal.byteLength).toBeLessThanOrEqual(journal.boundBytes);
    }
    expect(journal.tail.reduce((sum, s) => sum + s.dt, 0)).toBe(2500);
    expect(journal.log.length).toBeGreaterThan(10);
    decodeJournal(journal.encode()); // still a valid journal
  });

  it('a compacted replay cannot promise an exact match', () => {
    expect(equalityCriterion({ sameBackend: true, sameAdapter: true, compacted: true })).toEqual({
      kind: 'perceptual',
      why: 'compacted',
    });
  });
});

describe('finding 5: a loss at each moment', () => {
  const journalAt = (state: 'recording' | 'commit-started' | 'committed', checkpoint = false) => {
    const journal = newJournal();
    for (let i = 0; i < 10; i++) journal.append(raw(i));
    if (checkpoint) journal.takeCheckpoint(5);
    if (state !== 'recording') journal.beginCommit();
    if (state === 'committed') journal.markCommitted();
    return decodeJournal(journal.encode());
  };

  it('recording on the revision it began on: restore the pre-stroke tiles and replay', () => {
    expect(decideRecovery(journalAt('recording'), 7)).toEqual({
      action: 'restore-then-replay',
      restore: 'pre-stroke-snapshot',
      replayFrom: 'pre-stroke-snapshot',
      samples: 10,
    });
  });

  it('with a checkpoint it replays from the checkpoint, still restoring the pre-stroke tiles first', () => {
    expect(decideRecovery(journalAt('recording', true), 7)).toEqual({
      action: 'restore-then-replay',
      restore: 'pre-stroke-snapshot',
      replayFrom: 'checkpoint',
      samples: 0,
    });
  });

  it('recording on a moved base aborts: the journal cannot replay onto a different document state', () => {
    expect(decideRecovery(journalAt('recording'), 8)).toEqual({ action: 'abort-and-restore', reason: 'base-moved' });
    expect(decideRecovery(journalAt('recording'), 6)).toEqual({ action: 'abort-and-restore', reason: 'base-moved' });
  });

  it('commit started and the revision advanced: the stroke is already in the document', () => {
    expect(decideRecovery(journalAt('commit-started'), 8)).toEqual({
      action: 'discard-journal',
      reason: 'already-committed',
    });
  });

  it('commit started and the revision has not advanced: tiles may be half written, so restore then replay', () => {
    expect(decideRecovery(journalAt('commit-started'), 7)).toMatchObject({ action: 'restore-then-replay' });
    expect(decideRecovery(journalAt('commit-started'), 6)).toEqual({
      action: 'abort-and-restore',
      reason: 'base-moved',
    });
  });

  it('committed: nothing to replay, whatever the revision', () => {
    for (const revision of [6, 7, 8, 100]) {
      expect(decideRecovery(journalAt('committed'), revision)).toEqual({
        action: 'discard-journal',
        reason: 'already-committed',
      });
    }
  });

  it('refuses a current revision that is not a u32', () => {
    expect(codeOf(() => decideRecovery(journalAt('recording'), -1))).toBe('invalid-journal');
    expect(codeOf(() => decideRecovery(journalAt('recording'), 1.5))).toBe('invalid-journal');
  });

  it('only the marker transitions that make sense are allowed', () => {
    const j = newJournal();
    expect(codeOf(() => j.markCommitted())).toBe('bad-state');
    j.beginCommit();
    expect(codeOf(() => j.beginCommit())).toBe('bad-state');
    expect(codeOf(() => j.append(raw(0)))).toBe('bad-state');
    expect(codeOf(() => j.takeCheckpoint(1))).toBe('bad-state');
    j.markCommitted();
    expect(codeOf(() => j.markCommitted())).toBe('bad-state');
    expect(codeOf(() => j.append(raw(0)))).toBe('bad-state');
  });

  /** A document: tiles are replaced by the stroke's result, in two halves, then the revision advances. */
  type Doc = { tiles: Float32Array; revision: number };
  const commit = (doc: Doc, result: Float32Array, loseAfterHalf: boolean): void => {
    const half = result.length / 2;
    doc.tiles.set(result.subarray(0, half), 0);
    if (loseAfterHalf) return;
    doc.tiles.set(result.subarray(half), half);
    doc.revision += 1;
  };

  const strokeJournal = () => {
    const journal = newJournal();
    const stored = Array.from({ length: 150 }, (_, i) => (journal.append(raw(i)) as { sample: StrokeSample }).sample);
    return { journal, expected: reference(stored).canvas };
  };

  it('a loss halfway through the commit recovers to the stroke applied exactly once', () => {
    const { journal, expected } = strokeJournal();
    const doc: Doc = { tiles: clone(BASE), revision: 7 };
    journal.beginCommit();
    commit(doc, expected, true); // device lost: half the tiles written, the revision not advanced
    const decision = decideRecovery(decodeJournal(journal.encode()), doc.revision);
    expect(decision.action).toBe('restore-then-replay');
    doc.tiles.set(BASE); // restore the pre-stroke tiles
    commit(doc, replay(journal.encode()).canvas, false);
    expect(doc.tiles).toEqual(expected);
    expect(doc.revision).toBe(8);
  });

  it('replaying onto the half-written tiles instead would apply the stroke twice (the negative control)', () => {
    const { journal, expected } = strokeJournal();
    const doc: Doc = { tiles: clone(BASE), revision: 7 };
    commit(doc, expected, true);
    const decoded = decodeJournal(journal.encode());
    const wrong = clone(doc.tiles);
    stroke(wrong, { pickup: 0 }, decoded.samples, 0, decoded.rngSeed, SOURCE);
    expect(wrong).not.toEqual(expected);
  });

  it('a loss after the commit finished but before the marker is discarded, not replayed', () => {
    const { journal, expected } = strokeJournal();
    const doc: Doc = { tiles: clone(BASE), revision: 7 };
    journal.beginCommit();
    commit(doc, expected, false); // fully committed; the process dies before markCommitted
    const decision = decideRecovery(decodeJournal(journal.encode()), doc.revision);
    expect(decision).toEqual({ action: 'discard-journal', reason: 'already-committed' });
    expect(doc.tiles).toEqual(expected);
    // Replaying anyway would stroke over the committed result.
    const decoded = decodeJournal(journal.encode());
    const wrong = clone(doc.tiles);
    stroke(wrong, { pickup: 0 }, decoded.samples, 0, decoded.rngSeed, SOURCE);
    expect(wrong).not.toEqual(expected);
  });
});

describe('finding 4: operations without a pointer stream', () => {
  it('the three journaled tools replay; the others abort and restore, with a message', () => {
    for (const tool of ['clone-stamp', 'smudge', 'liquify'] as const)
      expect(lossPolicyFor(tool)).toEqual({ policy: 'journal-replay' });
    for (const kind of ['filter-apply', 'content-aware-fill', 'develop-apply'] as const) {
      expect(lossPolicyFor(kind)).toEqual({ policy: 'abort-and-restore', message: 'operation-interrupted-restored' });
    }
    expect(codeOf(() => lossPolicyFor('toString' as never))).toBe('invalid-journal');
    expect(codeOf(() => lossPolicyFor('crop' as never))).toBe('invalid-journal');
  });
});

describe('the equality criterion (PEWORK-250 item 2)', () => {
  it('f16 spacing is 2^(e-10) inside [2^e, 2^(e+1)), and the figures the card gives', () => {
    expect(f16Ulp(0.1)).toBe(2 ** -14); // 6.1e-5, below 1e-4
    expect(f16Ulp(0.125)).toBe(2 ** -13); // 1.22e-4
    expect(f16Ulp(0.3)).toBe(2 ** -12);
    expect(f16Ulp(0.5)).toBe(2 ** -11); // 4.88e-4
    expect(f16Ulp(0.75)).toBe(2 ** -11);
    expect(f16Ulp(1)).toBe(2 ** -10); // 9.77e-4
    expect(f16Ulp(1.99)).toBe(2 ** -10);
    expect(f16Ulp(2)).toBe(2 ** -9);
    expect(f16Ulp(-2)).toBe(2 ** -9);
    expect(f16Ulp(65_504)).toBe(32);
    expect(f16Ulp(1e6)).toBe(32); // beyond f16 range the spacing stays that of the largest binade
    expect(f16Ulp(2 ** -14)).toBe(2 ** -24); // the smallest normal and the subnormals share the spacing
    expect(f16Ulp(1e-6)).toBe(2 ** -24);
    expect(f16Ulp(0)).toBe(2 ** -24);
  });

  it('is exact at the binade edges, from both sides', () => {
    for (let e = -13; e <= 14; e++) {
      expect(f16Ulp(2 ** e), `2^${e}`).toBe(2 ** (e - 10));
      expect(f16Ulp(2 ** e * (1 - 2 ** -12)), `just below 2^${e}`).toBe(2 ** (e - 11));
    }
  });

  it('for every value at or above 0.125 the spacing exceeds 1e-4, so "within 1e-4" means bit-identical', () => {
    for (let i = 0; i <= 5000; i++) {
      const v = 0.125 * 2 ** ((i / 5000) * 19); // 0.125 up to 65,536 on a log scale
      if (v <= 65_504) expect(f16Ulp(v), String(v)).toBeGreaterThan(1e-4);
    }
    expect(f16Ulp(0.125 - 2 ** -20)).toBeLessThan(1e-4); // just below 0.125 the tolerance has room
  });

  it('refuses a non-finite value', () => {
    expect(codeOf(() => f16Ulp(Number.NaN))).toBe('invalid-sample');
    expect(codeOf(() => f16Ulp(Number.POSITIVE_INFINITY))).toBe('invalid-sample');
  });

  it('exact only for the same adapter, the same backend and an uncompacted replay', () => {
    expect(equalityCriterion({ sameBackend: true, sameAdapter: true, compacted: false })).toEqual({ kind: 'exact' });
    expect(equalityCriterion({ sameBackend: false, sameAdapter: true, compacted: false })).toEqual({
      kind: 'perceptual',
      why: 'different-backend',
    });
    expect(equalityCriterion({ sameBackend: true, sameAdapter: false, compacted: false })).toEqual({
      kind: 'perceptual',
      why: 'different-adapter',
    });
    // Compaction is reported first: it is the cause that survives every other fact.
    expect(equalityCriterion({ sameBackend: false, sameAdapter: false, compacted: true })).toEqual({
      kind: 'perceptual',
      why: 'compacted',
    });
  });
});

describe('invariants over random strokes (seeded)', () => {
  it('byte length never exceeds the bound, and every journal decodes to what was recorded', () => {
    let state = 31337;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    };
    let compactions = 0;
    let checkpoints = 0;
    for (let round = 0; round < 60; round++) {
      const capacity = 1 + Math.floor(next() * 40);
      const resampleSafe = next() < 0.5;
      const bound = HEADER_BYTES + capacity * SAMPLE_BYTES + Math.floor(next() * SAMPLE_BYTES);
      const journal = newJournal(resampleSafe ? 'liquify' : 'smudge', { resampleSafe, boundBytes: bound });
      const count = Math.floor(next() * 400);
      let ref = 1;
      for (let i = 0; i < count; i++) {
        let result = journal.append(raw(i));
        if (result.action === 'needs-checkpoint') {
          journal.takeCheckpoint(ref++);
          checkpoints++;
          result = journal.append(raw(i));
        }
        if (result.action === 'compacted') compactions++;
        expect(journal.byteLength).toBeLessThanOrEqual(bound);
        expect(journal.sampleCount).toBeLessThanOrEqual(capacity);
        if (!journal.compacted) expect(journal.firstSampleIndex + journal.sampleCount).toBe(journal.totalAppended);
      }
      const decoded = decodeJournal(journal.encode(), bound);
      expect(decoded.samples).toEqual(journal.tail);
      expect(decoded.compacted).toBe(journal.compacted);
      expect(decoded.checkpointRef).toBe(journal.checkpoint);
      expect(decoded.firstSampleIndex).toBe(journal.firstSampleIndex);
      expect(journal.totalAppended).toBe(count);
      expect(resampleSafe ? checkpoints : compactions).toBeGreaterThanOrEqual(0);
    }
    expect(compactions).toBeGreaterThan(20);
    expect(checkpoints).toBeGreaterThan(20);
  });
});
