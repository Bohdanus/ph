/**
 * ActiveStrokeJournal (PEWORK-254, PH-39-S05): what a stroke interrupted by device loss needs in
 * order to replay and match an uninterrupted run, as a pure model. Nothing imports it, and it
 * touches no GPU, so what it can prove is the CONTRACT (what is journaled, how big it may get, what
 * happens at overflow, what a loss at each moment means, and when two runs may be called equal),
 * not that a real GPU is deterministic across a device recreation.
 *
 * WHAT THE CARD'S FINDINGS BECOME HERE:
 *
 *  1. Size. A sample is six f32 (x, y, pressure, azimuth, altitude, dt) = 24 bytes. The whole
 *     journal, header included, is bounded at 16 KiB: 36 + 24 * 681 = 16,380 bytes, so 681 samples
 *     (682 if the header were free). At 240 Hz that is 2.84 s of stroke and at 1000 Hz 0.68 s, which
 *     a long smudge or Liquify drag exceeds, so overflow is a rule here, not an afterthought.
 *  2. Overflow. A tool that declares itself `resampleSafe` is COMPACTED (every second sample is
 *     dropped, its dt folded into the kept one); the journal is then flagged `compacted` and a
 *     replay can no longer promise an exact match. Any other tool is CHECKPOINTED: the caller
 *     flushes the in-progress result tiles through the download ring and gives the journal the
 *     snapshot reference; the journal then holds only the tail after it. Both are logged with a
 *     reason. `append` never lets the journal exceed its bound.
 *     A checkpoint snapshot must hold the tool's CARRIED STATE (the smudge pickup colour, a clone
 *     stamp's running offset, a generator's state) as well as the result tiles, and the journal
 *     records the absolute index of the first tail sample so a counter-based generator replays
 *     the tail identically. The journal can only reference such a snapshot; the tests show a
 *     replay from tiles alone diverges.
 *  3. Determinism needs more than a seed. `FROZEN_INPUTS` lists, per tool class, every input the
 *     tool reads, and a journal cannot begin without all of them. Their references are folded into
 *     a digest so a replay handed different inputs is refused. Anything read from mutable state at
 *     replay time breaks equality; the tests show it.
 *  4. Tools with no pointer stream (filter apply, Content-Aware Fill, Develop apply) are not
 *     journaled: `lossPolicyFor` says abort and restore the pre-operation snapshot, with a message.
 *  5. Double application. The journal carries a commit marker (`recording`, `commit-started`,
 *     `committed`) and the document revision it began on. `decideRecovery` never replays onto
 *     unknown current tiles: a loss after the commit began either finds the revision advanced (the
 *     stroke is in the document, drop the journal) or restores the pre-stroke tiles first and then
 *     replays.
 *  6. The live path must consume what the journal stored. A sample is stored as f32; a live stroke
 *     fed unrounded doubles would differ from its own replay. `append` returns the stored sample
 *     and the live path uses that.
 *
 * Equality is `exact` for a same-adapter, same-backend, uncompacted replay and `perceptual`
 * otherwise (PEWORK-250 item 2: 1e-4 is below one f16 ulp for every value at or above 0.125, so
 * the old tolerance means bit-identical there, and across backends or GPUs that cannot be promised).
 *
 * NOT HERE: whether real GPUs give identical results across a device recreation on one adapter
 * (expected, untested); the shader reductions that would break it; the wiring into the device-loss
 * state machine and into edit admission.
 */

export const JOURNAL_VERSION = 1;
export const JOURNAL_BOUND_BYTES = 16 * 1024;
export const SAMPLE_BYTES = 24;
export const HEADER_BYTES = 36;

/** The four bytes "ASJ1" at offset 0. */
const MAGIC = 0x314a5341;

export type ToolClass = 'clone-stamp' | 'smudge' | 'liquify';

const TOOL_IDS: Readonly<Record<ToolClass, number>> = Object.freeze({ 'clone-stamp': 0, smudge: 1, liquify: 2 });
const TOOL_BY_ID: readonly ToolClass[] = ['clone-stamp', 'smudge', 'liquify'];

export type JournalStateName = 'recording' | 'commit-started' | 'committed';
const STATE_IDS: Readonly<Record<JournalStateName, number>> = Object.freeze({
  recording: 0,
  'commit-started': 1,
  committed: 2,
});
const STATE_BY_ID: readonly JournalStateName[] = ['recording', 'commit-started', 'committed'];

export type StrokeSample = Readonly<{
  x: number;
  y: number;
  pressure: number;
  azimuth: number;
  altitude: number;
  /** Seconds since the previous sample. */
  dt: number;
}>;

export type JournalErrorCode =
  'missing-frozen-input' | 'bad-state' | 'over-bound' | 'invalid-sample' | 'invalid-journal' | 'frozen-mismatch';

export class JournalError extends Error {
  readonly code: JournalErrorCode;
  constructor(code: JournalErrorCode, message: string) {
    super(message);
    this.name = 'JournalError';
    this.code = code;
  }
}

/**
 * Every input each tool class reads while stroking, by key. The common core is the tool's
 * parameters, the pre-stroke tile snapshot (the copy-on-write snapshot covers it), the selection
 * and mask state and the document-space transform. Brush tools add the RNG seed and the dynamics
 * curves; samplers (Clone Stamp, Smudge pickup) add their source layer. Which keys a tool needs is
 * a proposal derived from the card's generic list and is for each tool's owner to confirm.
 */
export const FROZEN_INPUTS: Readonly<Record<ToolClass, readonly string[]>> = Object.freeze({
  'clone-stamp': Object.freeze([
    'toolParams',
    'preStrokeSnapshot',
    'selectionMask',
    'docTransform',
    'rngSeed',
    'brushDynamics',
    'sourceLayer',
  ]),
  smudge: Object.freeze([
    'toolParams',
    'preStrokeSnapshot',
    'selectionMask',
    'docTransform',
    'rngSeed',
    'brushDynamics',
    'sourceLayer',
  ]),
  liquify: Object.freeze(['toolParams', 'preStrokeSnapshot', 'selectionMask', 'docTransform']),
});

export type FrozenInputs = Readonly<Record<string, string | number>>;

/** Keys the tool class needs that `inputs` does not supply. */
export function missingFrozenInputs(tool: ToolClass, inputs: FrozenInputs): string[] {
  if (!Object.hasOwn(FROZEN_INPUTS, tool)) {
    throw new JournalError('invalid-journal', `unknown tool class ${String(tool)}`);
  }
  const required = FROZEN_INPUTS[tool];
  return required.filter((key) => !Object.hasOwn(inputs, key) || inputs[key] === '' || inputs[key] === undefined);
}

const fnv1a = (bytes: Uint8Array | string, seed = 0x811c9dc5): number => {
  let hash = seed >>> 0;
  if (typeof bytes === 'string') {
    for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes.charCodeAt(i), 0x01000193) >>> 0;
  } else {
    for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i]!, 0x01000193) >>> 0;
  }
  return hash >>> 0;
};

/** A 32-bit digest of the frozen inputs' references: keys sorted, so insertion order is irrelevant. */
export function frozenDigest(inputs: FrozenInputs): number {
  const canonical = Object.keys(inputs)
    .sort()
    .map((key) => `${key}=${String(inputs[key])}`)
    .join('\n');
  return fnv1a(canonical);
}

/** Samples that fit `boundBytes` after the header (and a checkpoint, which costs no sample bytes). */
export function sampleCapacity(boundBytes: number = JOURNAL_BOUND_BYTES, headerBytes: number = HEADER_BYTES): number {
  if (!Number.isSafeInteger(boundBytes) || boundBytes < headerBytes) {
    throw new JournalError('over-bound', `a ${boundBytes}-byte bound cannot hold the ${headerBytes}-byte header`);
  }
  return Math.floor((boundBytes - headerBytes) / SAMPLE_BYTES);
}

export type JournalLogEntry = Readonly<{
  kind: 'compacted' | 'checkpoint';
  /** Samples appended so far over the whole stroke when it happened. */
  atSample: number;
  reason: string;
}>;

export type AppendResult =
  | { action: 'appended'; sample: StrokeSample }
  | { action: 'compacted'; sample: StrokeSample; dropped: number }
  | { action: 'needs-checkpoint' };

export type JournalInit = Readonly<{
  tool: ToolClass;
  /** The document revision the stroke began on. */
  baseRevision: number;
  frozen: FrozenInputs;
  /** True when dropping samples leaves the tool's output acceptable (the tool declares it). */
  resampleSafe?: boolean;
  boundBytes?: number;
}>;

const u32 = (value: unknown, name: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new JournalError('invalid-journal', `${name} must be a u32`);
  }
  return value;
};

export class ActiveStrokeJournal {
  readonly tool: ToolClass;
  readonly baseRevision: number;
  readonly resampleSafe: boolean;
  readonly boundBytes: number;
  readonly digest: number;
  private samples: StrokeSample[] = [];
  private state: JournalStateName = 'recording';
  private compactedFlag = false;
  private checkpointRef = 0;
  private appended = 0;
  private firstIndex = 0;
  readonly log: JournalLogEntry[] = [];

  constructor(init: JournalInit) {
    if (!Object.hasOwn(TOOL_IDS, init.tool))
      throw new JournalError('invalid-journal', `unknown tool ${String(init.tool)}`);
    const missing = missingFrozenInputs(init.tool, init.frozen);
    if (missing.length > 0) {
      throw new JournalError('missing-frozen-input', `${init.tool} cannot replay without: ${missing.join(', ')}`);
    }
    this.tool = init.tool;
    this.baseRevision = u32(init.baseRevision, 'baseRevision');
    this.resampleSafe = init.resampleSafe === true;
    this.boundBytes = init.boundBytes ?? JOURNAL_BOUND_BYTES;
    if (sampleCapacity(this.boundBytes) < 1) {
      throw new JournalError('over-bound', `a ${this.boundBytes}-byte bound holds no sample after the header`);
    }
    this.digest = frozenDigest(init.frozen);
    this.rngSeed = u32(Number(init.frozen['rngSeed'] ?? 0), 'rngSeed');
  }

  readonly rngSeed: number;

  get currentState(): JournalStateName {
    return this.state;
  }
  get compacted(): boolean {
    return this.compactedFlag;
  }
  get checkpoint(): number {
    return this.checkpointRef;
  }
  get sampleCount(): number {
    return this.samples.length;
  }
  /** Samples handed to `append` over the whole stroke, including those compacted or checkpointed away. */
  get totalAppended(): number {
    return this.appended;
  }
  /** The absolute index of the first sample held: the samples a checkpoint already contains come before it. */
  get firstSampleIndex(): number {
    return this.firstIndex;
  }
  get byteLength(): number {
    return HEADER_BYTES + this.samples.length * SAMPLE_BYTES;
  }
  get tail(): readonly StrokeSample[] {
    return this.samples;
  }

  private requireRecording(what: string): void {
    if (this.state !== 'recording') throw new JournalError('bad-state', `cannot ${what} once ${this.state}`);
  }

  /**
   * Adds a sample. The returned `sample` is what was STORED (f32 values): the live stroke must use
   * it, or the live run and its replay differ by the rounding. At the bound a resample-safe tool is
   * compacted and any other tool is told to checkpoint first; the journal never exceeds its bound.
   */
  append(sample: StrokeSample): AppendResult {
    this.requireRecording('append');
    const stored = storeSample(sample);
    const capacity = sampleCapacity(this.boundBytes);
    if (this.samples.length < capacity) {
      this.samples.push(stored);
      this.appended++;
      return { action: 'appended', sample: stored };
    }
    if (!this.resampleSafe) return { action: 'needs-checkpoint' };
    const before = this.samples.length;
    this.compact();
    this.log.push({
      kind: 'compacted',
      atSample: this.appended,
      reason: `${before} samples reached the ${capacity}-sample bound of ${this.boundBytes} bytes`,
    });
    if (this.samples.length < capacity) {
      this.samples.push(stored);
    } else {
      // A bound of one sample cannot be halved: the new sample is folded into the one held.
      const last = this.samples.length - 1;
      this.samples[last] = Object.freeze({
        ...this.samples[last]!,
        dt: Math.fround(this.samples[last]!.dt + stored.dt),
      });
    }
    this.appended++;
    return { action: 'compacted', sample: stored, dropped: before + 1 - this.samples.length };
  }

  private compact(): void {
    const kept: StrokeSample[] = [];
    for (let i = 0; i < this.samples.length; i += 2) {
      const first = this.samples[i]!;
      const second = this.samples[i + 1];
      kept.push(second ? Object.freeze({ ...first, dt: Math.fround(first.dt + second.dt) }) : first);
    }
    this.samples = kept;
    this.compactedFlag = true;
  }

  /**
   * Records that the in-progress result has been flushed to `snapshotRef` (a positive id) and drops
   * the samples it already contains. Replay then starts from that snapshot and runs only the tail.
   */
  takeCheckpoint(snapshotRef: number): void {
    this.requireRecording('checkpoint');
    if (!Number.isInteger(snapshotRef) || snapshotRef < 1 || snapshotRef > 0xffffffff) {
      throw new JournalError('invalid-journal', 'a checkpoint reference must be a positive u32');
    }
    this.log.push({
      kind: 'checkpoint',
      atSample: this.appended,
      reason: `${this.samples.length} samples reached the bound of ${this.boundBytes} bytes and the tool is not resample-safe`,
    });
    this.checkpointRef = snapshotRef;
    this.firstIndex = this.appended;
    this.samples = [];
  }

  /** The readback of the result has begun: from here a loss is ambiguous until the revision says. */
  beginCommit(): void {
    this.requireRecording('begin the commit');
    this.state = 'commit-started';
  }

  /** The history entry is durable. */
  markCommitted(): void {
    if (this.state !== 'commit-started')
      throw new JournalError('bad-state', `cannot mark committed from ${this.state}`);
    this.state = 'committed';
  }

  encode(): Uint8Array {
    const bytes = new Uint8Array(this.byteLength);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint16(4, JOURNAL_VERSION, true);
    view.setUint8(6, TOOL_IDS[this.tool]);
    view.setUint8(7, (this.compactedFlag ? 1 : 0) | (this.checkpointRef > 0 ? 2 : 0) | (STATE_IDS[this.state] << 2));
    view.setUint32(8, this.baseRevision, true);
    view.setUint32(12, this.rngSeed, true);
    view.setUint32(16, this.samples.length, true);
    view.setUint32(20, this.checkpointRef, true);
    view.setUint32(24, this.digest, true);
    view.setUint32(28, this.firstIndex, true);
    this.samples.forEach((s, i) => {
      const at = HEADER_BYTES + i * SAMPLE_BYTES;
      view.setFloat32(at, s.x, true);
      view.setFloat32(at + 4, s.y, true);
      view.setFloat32(at + 8, s.pressure, true);
      view.setFloat32(at + 12, s.azimuth, true);
      view.setFloat32(at + 16, s.altitude, true);
      view.setFloat32(at + 20, s.dt, true);
    });
    // The checksum covers everything but its own four bytes.
    view.setUint32(32, fnv1a(bytes.subarray(HEADER_BYTES), fnv1a(bytes.subarray(0, 32))), true);
    return bytes;
  }
}

function storeSample(sample: StrokeSample): StrokeSample {
  const values = [sample.x, sample.y, sample.pressure, sample.azimuth, sample.altitude, sample.dt];
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new JournalError('invalid-sample', 'every sample value must be a finite number');
    }
  }
  if (sample.dt < 0) throw new JournalError('invalid-sample', 'dt must not be negative');
  return Object.freeze({
    x: Math.fround(sample.x),
    y: Math.fround(sample.y),
    pressure: Math.fround(sample.pressure),
    azimuth: Math.fround(sample.azimuth),
    altitude: Math.fround(sample.altitude),
    dt: Math.fround(sample.dt),
  });
}

export type DecodedJournal = Readonly<{
  version: number;
  tool: ToolClass;
  state: JournalStateName;
  compacted: boolean;
  checkpointRef: number;
  /** The absolute index of `samples[0]`, for a counter-based generator replaying the tail. */
  firstSampleIndex: number;
  baseRevision: number;
  rngSeed: number;
  digest: number;
  samples: readonly StrokeSample[];
  byteLength: number;
}>;

/** Strict decode: magic, version, exact length, state, bound and checksum, or a typed refusal. */
export function decodeJournal(bytes: Uint8Array, boundBytes: number = JOURNAL_BOUND_BYTES): DecodedJournal {
  const bad = (message: string): never => {
    throw new JournalError('invalid-journal', message);
  };
  if (bytes.length < HEADER_BYTES) return bad(`${bytes.length} bytes is shorter than the ${HEADER_BYTES}-byte header`);
  if (bytes.length > boundBytes)
    throw new JournalError('over-bound', `${bytes.length} bytes exceeds the ${boundBytes}-byte bound`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) return bad('wrong magic');
  const version = view.getUint16(4, true);
  if (version !== JOURNAL_VERSION) return bad(`unsupported journal version ${version}`);
  const tool = TOOL_BY_ID[view.getUint8(6)];
  if (!tool) return bad(`unknown tool id ${view.getUint8(6)}`);
  const flags = view.getUint8(7);
  const state = STATE_BY_ID[(flags >> 2) & 0b11];
  if (!state || (flags & 0xf0) !== 0) return bad('invalid flags');
  const count = view.getUint32(16, true);
  if (HEADER_BYTES + count * SAMPLE_BYTES !== bytes.length) return bad('the sample count does not match the length');
  const checkpointRef = view.getUint32(20, true);
  if (Boolean(flags & 2) !== checkpointRef > 0) return bad('the checkpoint flag and reference disagree');
  const expected = fnv1a(bytes.subarray(HEADER_BYTES), fnv1a(bytes.subarray(0, 32)));
  if (view.getUint32(32, true) !== expected) return bad('checksum mismatch');
  const samples: StrokeSample[] = [];
  for (let i = 0; i < count; i++) {
    const at = HEADER_BYTES + i * SAMPLE_BYTES;
    samples.push(
      Object.freeze({
        x: view.getFloat32(at, true),
        y: view.getFloat32(at + 4, true),
        pressure: view.getFloat32(at + 8, true),
        azimuth: view.getFloat32(at + 12, true),
        altitude: view.getFloat32(at + 16, true),
        dt: view.getFloat32(at + 20, true),
      })
    );
  }
  return Object.freeze({
    version,
    tool,
    state,
    compacted: Boolean(flags & 1),
    checkpointRef,
    firstSampleIndex: view.getUint32(28, true),
    baseRevision: view.getUint32(8, true),
    rngSeed: view.getUint32(12, true),
    digest: view.getUint32(24, true),
    samples: Object.freeze(samples),
    byteLength: bytes.length,
  });
}

/** Refuses a replay whose frozen inputs are not the ones the stroke began with. */
export function verifyFrozen(journal: DecodedJournal, inputs: FrozenInputs): void {
  const missing = missingFrozenInputs(journal.tool, inputs);
  if (missing.length > 0) throw new JournalError('missing-frozen-input', `replay is missing: ${missing.join(', ')}`);
  if (frozenDigest(inputs) !== journal.digest) {
    throw new JournalError('frozen-mismatch', 'the frozen inputs are not the ones the stroke began with');
  }
}

export type RecoveryAction =
  | { action: 'discard-journal'; reason: 'already-committed' }
  | {
      action: 'restore-then-replay';
      restore: 'pre-stroke-snapshot';
      replayFrom: 'pre-stroke-snapshot' | 'checkpoint';
      samples: number;
    }
  | { action: 'abort-and-restore'; reason: 'base-moved' };

/**
 * What a loss means at each moment. Replay needs the document where the stroke began, so a loss
 * while recording on a moved base aborts. After the commit began, an advanced revision means the
 * stroke is already in the document; otherwise the stroke's tiles are restored first, because they
 * may be half written, and the replay never runs onto unknown current content.
 */
export function decideRecovery(journal: DecodedJournal, currentRevision: number): RecoveryAction {
  const current = u32(currentRevision, 'currentRevision');
  if (journal.state === 'committed') return { action: 'discard-journal', reason: 'already-committed' };
  if (journal.state === 'commit-started' && current > journal.baseRevision) {
    return { action: 'discard-journal', reason: 'already-committed' };
  }
  if (current !== journal.baseRevision) return { action: 'abort-and-restore', reason: 'base-moved' };
  return {
    action: 'restore-then-replay',
    restore: 'pre-stroke-snapshot',
    replayFrom: journal.checkpointRef > 0 ? 'checkpoint' : 'pre-stroke-snapshot',
    samples: journal.samples.length,
  };
}

export type OperationKind = ToolClass | 'filter-apply' | 'content-aware-fill' | 'develop-apply';

export type LossPolicy =
  { policy: 'journal-replay' } | { policy: 'abort-and-restore'; message: 'operation-interrupted-restored' };

/**
 * Tools with no pointer stream have nothing to replay: abort and restore the pre-operation
 * snapshot, and say so. Restarting from frozen parameters is the alternative, for an operation that
 * declares itself restartable; it is not the default.
 */
export function lossPolicyFor(kind: OperationKind): LossPolicy {
  if (Object.hasOwn(TOOL_IDS, kind)) return { policy: 'journal-replay' };
  if (kind === 'filter-apply' || kind === 'content-aware-fill' || kind === 'develop-apply') {
    return { policy: 'abort-and-restore', message: 'operation-interrupted-restored' };
  }
  throw new JournalError('invalid-journal', `unknown operation ${String(kind)}`);
}

/** The spacing of f16 values near `value`: 2^(e - 10) in [2^e, 2^(e+1)), 2^-24 below 2^-14. */
export function f16Ulp(value: number): number {
  const v = Math.abs(value);
  if (!Number.isFinite(v)) throw new JournalError('invalid-sample', 'ulp of a non-finite value');
  if (v < 2 ** -14) return 2 ** -24;
  return 2 ** (Math.min(exponentOf(v), 15) - 10);
}

const scratch = new DataView(new ArrayBuffer(8));

/**
 * The unbiased binary exponent of a normal double, read from its bits: exact where log2 might not
 * be. `DataView` is big-endian unless told otherwise, so word 0 is the high word whatever the host.
 */
function exponentOf(v: number): number {
  scratch.setFloat64(0, v);
  return ((scratch.getUint32(0) >>> 20) & 0x7ff) - 1023;
}

export type ReplayFacts = Readonly<{
  sameBackend: boolean;
  sameAdapter: boolean;
  compacted: boolean;
}>;

export type EqualityCriterion = Readonly<
  { kind: 'exact' } | { kind: 'perceptual'; why: 'compacted' | 'different-backend' | 'different-adapter' }
>;

/**
 * When may a replayed stroke be called equal to the uninterrupted one. Exact only for the same
 * adapter and backend with no samples dropped; anything else is held to a perceptual bound that
 * the gate text must state. An ulp bound is not offered: where bits differ across backends the
 * difference is not bounded by a fixed number of f16 steps.
 */
export function equalityCriterion(facts: ReplayFacts): EqualityCriterion {
  if (facts.compacted) return { kind: 'perceptual', why: 'compacted' };
  if (!facts.sameBackend) return { kind: 'perceptual', why: 'different-backend' };
  if (!facts.sameAdapter) return { kind: 'perceptual', why: 'different-adapter' };
  return { kind: 'exact' };
}
