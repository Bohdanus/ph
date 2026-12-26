/**
 * PEWORK-1504: seeded sequences against the real open/drop decode lane, judged by an independent model.
 *
 * The real `createOpenDecodeLane`, `holdUpload` and `publishUpload` run; the decoder is a promise the test settles, the
 * clock is faked, and the consumers (a drop-style claim user and a picker-style `publishUpload` user) are driven step by
 * step. The model is written from the stated rules, not from the code: one custody holder (from the start of a decode
 * until its claim is released), at most one waiting file that the latest choice replaces, a superseded file that neither
 * publishes nor lets anything wait on it, time that only changes what the user is told, never what is decoded.
 *
 * After every step the decoder starts, the reports (dropped / waiting / stuck / started), every settled request, every
 * answer a guard gave and every freed result are compared with the model, and three rules are checked on their own: no
 * decode starts while an earlier decode has not settled or an earlier claim has not been released, a claim is released at
 * most once in effect, and a request is never left pending once its decode and claim are finished. A final probe asserts
 * that the lane is idle after everything was settled and released.
 *
 * Fails if: two decodes overlap, a decode starts too early or never starts, a replaced file proceeds, the latest waiting
 * file does not proceed after the holder ends, a superseded claim answers yes to its guard or renews, a request hangs, a
 * report is missing or doubled, or the lane is left holding custody after every load ended.
 *
 * OPEN_LANE_MODEL_SEEDS (default 300) sets how many seeded sequences run, OPEN_LANE_MODEL_SEED_BASE (default 1) the first
 * seed and OPEN_LANE_MODEL_LENGTH (default 30) the steps in each. A failing sequence is shrunk and printed with its seed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOpenDecodeLane,
  holdUpload,
  OPEN_STUCK_AFTER_MS,
  publishUpload,
  type OpenClaim,
} from '../open-decode-lane.ts';
import type { ReplacementApproval } from '../UnsavedChangesContext.tsx';
import type { ImageUploadResponse } from '../useFile.tsx';

type Step =
  | { t: 'enter'; file: number; wanted: boolean; style: 'async' | 'throws'; picker: boolean }
  | { t: 'settle' }
  | { t: 'reject' }
  | { t: 'time'; ms: number }
  | { t: 'check'; n: number }
  | { t: 'renew'; n: number }
  | { t: 'answer'; n: number; yes: boolean }
  | { t: 'release'; n: number; fails: boolean }
  | { t: 'releaseAgain'; n: number }
  | { t: 'revoke' }
  | { t: 'unmount' }
  | { t: 'mount' };

// Two files share a name (a different file under the same name), one has an empty name.
const FILES = [
  { name: 'a.png', modified: 1 },
  { name: 'a.png', modified: 2 },
  { name: 'b.png', modified: 1 },
  { name: 'c.png', modified: 1 },
  { name: '', modified: 1 },
] as const;
const identity = (index: number) => `${FILES[index].name}:${FILES[index].modified}`;
const fileOf = (index: number) => new File(['x'], FILES[index].name, { lastModified: FILES[index].modified });
const TIMES = [1_000, OPEN_STUCK_AFTER_MS - 1, OPEN_STUCK_AFTER_MS, OPEN_STUCK_AFTER_MS + 1, OPEN_STUCK_AFTER_MS * 10];

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generate(seed: number, length: number): Step[] {
  const random = mulberry32(seed * 7919 + 13);
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const steps: Step[] = [];
  for (let i = 0; i < length; i++) {
    const roll = random();
    if (roll < 0.26) {
      steps.push({
        t: 'enter',
        file: Math.floor(random() * FILES.length),
        wanted: random() > 0.12,
        style: random() < 0.1 ? 'throws' : 'async',
        picker: random() < 0.5,
      });
    } else if (roll < 0.4) steps.push({ t: 'settle' });
    else if (roll < 0.47) steps.push({ t: 'reject' });
    else if (roll < 0.54) steps.push({ t: 'time', ms: pick(TIMES) });
    else if (roll < 0.62) steps.push({ t: 'check', n: Math.floor(random() * 4) });
    else if (roll < 0.7) steps.push({ t: 'renew', n: Math.floor(random() * 4) });
    else if (roll < 0.78) steps.push({ t: 'answer', n: Math.floor(random() * 4), yes: random() < 0.6 });
    else if (roll < 0.9) steps.push({ t: 'release', n: Math.floor(random() * 4), fails: random() < 0.2 });
    else if (roll < 0.93) steps.push({ t: 'releaseAgain', n: Math.floor(random() * 4) });
    else if (roll < 0.96) steps.push({ t: 'revoke' });
    else if (roll < 0.98) steps.push({ t: 'unmount' });
    else steps.push({ t: 'mount' });
  }
  return steps;
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

// ---------------------------------------------------------------------------------------------------------------------
// The model. It never reads the lane's code; it states the rules.
// ---------------------------------------------------------------------------------------------------------------------
interface ModelEnter {
  index: number;
  file: number;
  seq: number;
  flag: { wanted: boolean };
  style: 'async' | 'throws';
  picker: boolean;
}
interface ModelClaim {
  enter: number;
  seq: number;
  file: number;
  refused: boolean;
  released: boolean;
  data: number;
  renewing: boolean;
}

class Model {
  mounted = true;
  seq = 0;
  latestIdentity = '';
  holder: { enter: ModelEnter; phase: 'decoding' | 'claimed' } | null = null;
  waiting: ModelEnter | null = null;
  clockStartedAt: number | null = null;
  overdue = false;
  now = 0;
  events: string[] = [];
  starts: string[] = [];
  outcomes = new Map<number, string>();
  freed = new Set<number>();
  claims: ModelClaim[] = [];
  nextData = 0;
  /** Which decode (by enter index) is running, if its promise is still unsettled. */
  running: ModelEnter | null = null;

  private say(event: string) {
    this.events.push(event);
  }
  private name(file: number) {
    return FILES[file].name;
  }
  private replaced(file: number) {
    if (identity(file) !== this.latestIdentity) this.say(`dropped:${this.name(file)}:replaced`);
  }
  private disarmClock() {
    this.clockStartedAt = null;
    this.overdue = false;
  }

  enter(request: ModelEnter) {
    if (!this.mounted) return this.outcomes.set(request.index, 'null');
    if (!request.flag.wanted) {
      this.say(`dropped:${this.name(request.file)}:overtaken`);
      return this.outcomes.set(request.index, 'null');
    }
    request.seq = ++this.seq;
    this.latestIdentity = identity(request.file);
    if (!this.holder) {
      this.say('started');
      return this.begin(request);
    }
    if (this.waiting) {
      this.replaced(this.waiting.file);
      this.outcomes.set(this.waiting.index, 'null');
    }
    this.waiting = request;
    if (this.overdue) return this.say(`stuck:${this.name(this.holder.enter.file)}`);
    this.say(`waiting:${this.name(this.holder.enter.file)}`);
    if (this.clockStartedAt === null) this.clockStartedAt = this.now;
  }

  private begin(request: ModelEnter) {
    this.holder = { enter: request, phase: 'decoding' };
    this.starts.push(`${request.file}`);
    if (request.style === 'throws') this.decodeEnds(request, 'reject');
    else this.running = request;
  }

  private isLatest(request: ModelEnter) {
    return this.mounted && request.seq === this.seq;
  }

  /** The holder's load ended with data (`resolve`) or an error (`reject`). */
  decodeEnds(request: ModelEnter, how: 'resolve' | 'reject') {
    if (this.running === request) this.running = null;
    if (how === 'reject') {
      const current = this.isLatest(request);
      this.handOn();
      if (current) {
        this.say(`dropped:${this.name(request.file)}:failed`);
        this.outcomes.set(request.index, 'reject');
      } else {
        if (this.mounted) this.replaced(request.file);
        this.outcomes.set(request.index, 'null');
      }
      return;
    }
    if (!this.isLatest(request)) {
      this.freed.add(request.index);
      if (this.mounted) this.replaced(request.file);
      this.handOn();
      this.outcomes.set(request.index, 'null');
      return;
    }
    this.holder = { enter: request, phase: 'claimed' };
    this.claims.push({
      enter: request.index,
      seq: request.seq,
      file: request.file,
      refused: false,
      released: false,
      data: request.index,
      renewing: false,
    });
    this.outcomes.set(request.index, 'claim');
  }

  /** The custody ends: a waiting file that is still wanted starts, one that is not is named. */
  private handOn() {
    this.holder = null;
    this.disarmClock();
    const next = this.waiting;
    this.waiting = null;
    if (!next) return;
    this.say('waiting:null');
    if (!next.flag.wanted) {
      this.say(`dropped:${this.name(next.file)}:overtaken`);
      this.outcomes.set(next.index, 'null');
      return;
    }
    this.begin(next);
  }

  /** What a guard answers right now, and the refusal it records. */
  stillLatest(claim: ModelClaim) {
    if (this.mounted && claim.seq === this.seq) return true;
    claim.refused = true;
    return false;
  }

  release(claim: ModelClaim) {
    if (claim.released) return;
    claim.released = true;
    if (claim.refused) {
      this.freed.add(claim.data);
      if (this.mounted) this.replaced(claim.file);
    }
    this.handOn();
  }

  advance(ms: number) {
    const target = this.now + ms;
    if (this.clockStartedAt !== null && !this.overdue && this.clockStartedAt + OPEN_STUCK_AFTER_MS <= target) {
      this.overdue = true;
      if (this.holder && this.waiting) this.say(`stuck:${this.name(this.holder.enter.file)}`);
    }
    this.now = target;
  }

  unmount() {
    this.mounted = false;
    this.disarmClock();
    const request = this.waiting;
    this.waiting = null;
    if (request) this.outcomes.set(request.index, 'null');
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The driver: the real lane, with a decoder and consumers the steps control.
// ---------------------------------------------------------------------------------------------------------------------
interface Decode {
  enter: number;
  settled: boolean;
  resolve: (data: ImageUploadResponse) => void;
  reject: (error: Error) => void;
  data: ImageUploadResponse & { image: { removeAttribute: ReturnType<typeof vi.fn> } };
}
interface Consumer {
  enter: number;
  claim: OpenClaim;
  guard: (approval?: ReplacementApproval) => ReplacementApproval;
  inner: Array<(yes: boolean) => void>;
  checks: boolean[];
  renewals: Array<boolean | 'pending'>;
  gate: { resolve: () => void; reject: (error: Error) => void } | null;
  published: Promise<unknown> | null;
}

class Disagreement extends Error {}

interface Run {
  failure: string | null;
  log: string[];
  tally: Record<string, number>;
}

async function execute(steps: readonly Step[]): Promise<Run> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const log: string[] = [];
  const model = new Model();
  const events: string[] = [];
  const starts: string[] = [];
  const decodes: Decode[] = [];
  const enters: Array<{ model: ModelEnter; outcome: string | undefined }> = [];
  const consumers: Consumer[] = [];
  let unreleased = 0;
  const cursor = { events: 0, starts: 0 };
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const styles = new Map<File, 'async' | 'throws'>();
  const fileIndex = new Map<File, number>();

  const lane = createOpenDecodeLane(
    (file) => {
      const enter = fileIndex.get(file)!;
      const anyRunning = decodes.some((decode) => !decode.settled);
      if (anyRunning)
        throw new Disagreement(`two decodes at once: ${file.name || '(empty)'} started beside a running one`);
      if (unreleased > 0) throw new Disagreement(`a decode started while a claim was still unreleased`);
      starts.push(String(enters[enter].model.file));
      if (styles.get(file) === 'throws') throw new Error('decoder threw');
      return new Promise<ImageUploadResponse>((resolve, reject) => {
        const data = { fileName: file.name, image: { removeAttribute: vi.fn() } } as Decode['data'];
        decodes.push({ enter, settled: false, resolve: () => resolve(data), reject, data });
      });
    },
    {
      dropped: (name, reason) => events.push(`dropped:${name}:${reason}`),
      waiting: (name) => events.push(`waiting:${name}`),
      stuck: (name) => events.push(`stuck:${name}`),
      started: () => events.push('started'),
    }
  );

  const compare = (what: string) => {
    const mine = model.events.slice(cursor.events).sort();
    const real = events.slice(cursor.events).sort();
    if (JSON.stringify(mine) !== JSON.stringify(real)) {
      throw new Disagreement(`${what}: reports differ; model ${JSON.stringify(mine)} lane ${JSON.stringify(real)}`);
    }
    cursor.events = model.events.length;
    if (events.length !== model.events.length) throw new Disagreement(`${what}: report count drifted`);
    const modelStarts = model.starts.slice(cursor.starts);
    const realStarts = starts.slice(cursor.starts);
    if (JSON.stringify(modelStarts) !== JSON.stringify(realStarts)) {
      throw new Disagreement(
        `${what}: decode starts differ; model ${JSON.stringify(modelStarts)} lane ${JSON.stringify(realStarts)}`
      );
    }
    cursor.starts = model.starts.length;
    enters.forEach((entry, index) => {
      const expected = model.outcomes.get(index);
      if (expected !== entry.outcome) {
        throw new Disagreement(
          `${what}: request ${index} is ${entry.outcome ?? 'pending'}, the model says ${expected ?? 'pending'}`
        );
      }
    });
    for (const decode of decodes) {
      const freed = decode.data.image.removeAttribute.mock.calls.length;
      const expected = model.freed.has(decode.enter) ? 1 : 0;
      if (freed !== expected)
        throw new Disagreement(`${what}: request ${decode.enter} freed ${freed} times, the model says ${expected}`);
    }
  };

  const startEnter = (file: number, flag: { wanted: boolean }, style: 'async' | 'throws', picker: boolean) => {
    const index = enters.length;
    const request: ModelEnter = { index, file, seq: 0, flag, style, picker };
    const real = fileOf(file);
    styles.set(real, style);
    fileIndex.set(real, index);
    const entry = { model: request, outcome: undefined as string | undefined };
    enters.push(entry);
    model.enter(request);
    const promise = lane.enter(real, () => flag.wanted);
    promise.then(
      (claim) => {
        if (claim === null) {
          entry.outcome = 'null';
          return;
        }
        entry.outcome = 'claim';
        unreleased++;
        const consumer: Consumer = {
          enter: index,
          claim,
          guard: claim.guard,
          inner: [],
          checks: [],
          renewals: [],
          gate: null,
          published: null,
        };
        consumers.push(consumer);
        if (picker) {
          holdUpload(claim);
          const published = publishUpload(claim.data, (guard) => {
            consumer.guard = guard as Consumer['guard'];
            return new Promise<void>((resolve, reject) => {
              consumer.gate = { resolve, reject };
            });
          });
          consumer.published = published.catch(() => undefined);
        }
        const original = claim.release;
        let counted = false;
        claim.release = () => {
          if (!counted) {
            counted = true;
            unreleased--;
          }
          original();
        };
      },
      () => {
        entry.outcome = 'reject';
      }
    );
  };

  const stub = (consumer: Consumer): ReplacementApproval => ({
    isCurrent: () => true,
    renew: () =>
      new Promise<boolean>((resolve) => {
        consumer.inner.push(resolve);
      }),
  });
  const held = (n: number) => {
    const open = consumers.filter((consumer) => !modelClaimOf(consumer).released);
    return open.length === 0 ? null : open[n % open.length];
  };
  const modelClaimOf = (consumer: Consumer) => model.claims.find((claim) => claim.enter === consumer.enter)!;

  try {
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index];
      const label = `step ${index} ${JSON.stringify(step)}`;
      log.push(label);
      switch (step.t) {
        case 'enter':
          startEnter(step.file, { wanted: step.wanted }, step.style, step.picker);
          break;
        case 'settle': {
          const decode = decodes.find((candidate) => !candidate.settled);
          if (!decode) break;
          decode.settled = true;
          model.decodeEnds(enters[decode.enter].model, 'resolve');
          decode.resolve(decode.data);
          break;
        }
        case 'reject': {
          const decode = decodes.find((candidate) => !candidate.settled);
          if (!decode) break;
          decode.settled = true;
          model.decodeEnds(enters[decode.enter].model, 'reject');
          decode.reject(new Error('bad file'));
          break;
        }
        case 'time':
          model.advance(step.ms);
          await vi.advanceTimersByTimeAsync(step.ms);
          break;
        case 'check': {
          const consumer = held(step.n);
          if (!consumer) break;
          const claim = modelClaimOf(consumer);
          const expected = model.stillLatest(claim);
          const answer = consumer.guard(stub(consumer)).isCurrent();
          if (answer !== expected)
            throw new Disagreement(`${label}: isCurrent answered ${answer}, the model says ${expected}`);
          break;
        }
        case 'renew': {
          const consumer = held(step.n);
          if (!consumer) break;
          const claim = modelClaimOf(consumer);
          const innerBefore = consumer.inner.length;
          const latest = model.stillLatest(claim);
          const slot = consumer.renewals.push('pending') - 1;
          void consumer
            .guard(stub(consumer))
            .renew()
            .then((answer) => (consumer.renewals[slot] = answer));
          await flushMicrotasks();
          if (latest !== (consumer.inner.length === innerBefore + 1)) {
            throw new Disagreement(`${label}: a superseded claim asked the user again, or a current one did not`);
          }
          if (!latest && consumer.renewals[slot] !== false)
            throw new Disagreement(`${label}: a superseded claim renewed`);
          break;
        }
        case 'answer': {
          const consumer = held(step.n);
          if (!consumer) break;
          const resolve = consumer.inner.shift();
          if (!resolve) break;
          const slot = consumer.renewals.findIndex((value) => value === 'pending');
          const claim = modelClaimOf(consumer);
          resolve(step.yes);
          await flushMicrotasks();
          const expected = step.yes && model.stillLatest(claim);
          if (slot >= 0 && consumer.renewals[slot] !== expected) {
            throw new Disagreement(
              `${label}: renew settled ${String(consumer.renewals[slot])}, the model says ${expected}`
            );
          }
          break;
        }
        case 'release': {
          const consumer = held(step.n);
          if (!consumer) break;
          model.release(modelClaimOf(consumer));
          if (consumer.gate) {
            if (step.fails) consumer.gate.reject(new Error('publish threw'));
            else consumer.gate.resolve();
          } else consumer.claim.release();
          break;
        }
        case 'releaseAgain': {
          const consumer = consumers[step.n % Math.max(consumers.length, 1)];
          if (!consumer) break;
          // A release that already happened changes nothing; one that has not happened is a release like any other.
          model.release(modelClaimOf(consumer));
          consumer.claim.release();
          break;
        }
        case 'revoke':
          if (model.waiting) model.waiting.flag.wanted = false;
          break;
        case 'unmount':
          model.unmount();
          lane.unmount();
          break;
        case 'mount':
          model.mounted = true;
          lane.mount();
          break;
      }
      await flushMicrotasks();
      compare(label);
      if (decodes.filter((decode) => !decode.settled).length > 1)
        throw new Disagreement(`${label}: two unsettled decodes`);
    }

    // Everything ends: every load is settled, every claim released, and the clock runs. Nothing may be left holding.
    log.push('drain');
    for (let round = 0; round < 12; round++) {
      model.mounted = true;
      lane.mount();
      for (const consumer of consumers) {
        const claim = modelClaimOf(consumer);
        if (claim.released) continue;
        model.release(claim);
        if (consumer.gate) consumer.gate.resolve();
        else consumer.claim.release();
        await flushMicrotasks();
      }
      const running = decodes.find((decode) => !decode.settled);
      if (running) {
        running.settled = true;
        model.decodeEnds(enters[running.enter].model, 'resolve');
        running.resolve(running.data);
      }
      model.advance(OPEN_STUCK_AFTER_MS * 2);
      await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS * 2);
      await flushMicrotasks();
    }
    compare('drain');
    enters.forEach((entry, index) => {
      if (entry.outcome === undefined)
        throw new Disagreement(`request ${index} is still pending after everything ended`);
    });
    if (decodes.some((decode) => !decode.settled)) throw new Disagreement('a decode never settled');
    if (consumers.some((consumer) => !modelClaimOf(consumer).released)) throw new Disagreement('a claim is still held');

    // The lane is idle: a fresh file decodes at once.
    const before = starts.length;
    startEnter(0, { wanted: true }, 'async', false);
    await flushMicrotasks();
    if (starts.length !== before + 1)
      throw new Disagreement('the lane still holds custody after every load and claim ended');
    return { failure: null, log, tally: tallyOf(events, starts, consumers.length) };
  } catch (error) {
    if (error instanceof Disagreement) return { failure: error.message, log, tally: {} };
    throw error;
  } finally {
    consoleError.mockRestore();
    vi.useRealTimers();
  }
}

function tallyOf(events: readonly string[], starts: readonly string[], claims: number) {
  const tally: Record<string, number> = { starts: starts.length, claims };
  for (const event of events) {
    const kind = event.split(':')[0] === 'dropped' ? event.split(':')[2] : event.split(':')[0];
    tally[kind] = (tally[kind] ?? 0) + 1;
  }
  return tally;
}

async function shrink(steps: readonly Step[], reproduces: (candidate: readonly Step[]) => Promise<boolean>) {
  let current = [...steps];
  let changed = true;
  while (changed) {
    changed = false;
    for (let index = current.length - 1; index >= 0; index--) {
      const candidate = [...current.slice(0, index), ...current.slice(index + 1)];
      if (await reproduces(candidate)) {
        current = candidate;
        changed = true;
      }
    }
  }
  return current;
}

const SEEDS = Number(process.env.OPEN_LANE_MODEL_SEEDS ?? 300);
const BASE = Number(process.env.OPEN_LANE_MODEL_SEED_BASE ?? 1);
const LENGTH = Number(process.env.OPEN_LANE_MODEL_LENGTH ?? 30);

describe('the open/drop decode lane against an independent model', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it(`agrees with the model on ${SEEDS} seeded sequences of ${LENGTH} steps`, async () => {
    const failures: string[] = [];
    const total: Record<string, number> = {};
    for (let seed = BASE; seed < BASE + SEEDS; seed++) {
      const steps = generate(seed, LENGTH);
      const result = await execute(steps);
      for (const [kind, count] of Object.entries(result.tally)) total[kind] = (total[kind] ?? 0) + count;
      if (result.failure === null) continue;
      const small = await shrink(steps, async (candidate) => (await execute(candidate)).failure !== null);
      const final = await execute(small);
      failures.push(`seed ${seed}: ${final.failure}\n  ${final.log.join('\n  ')}`);
      if (failures.length >= 3) break;
    }
    if (process.env.OPEN_LANE_MODEL_STATS) process.stdout.write(`${JSON.stringify(total)}\n`);
    expect(failures).toEqual([]);
    // The sequences really exercise the lane: files wait, are replaced, outlive the clock, fail and are refused.
    if (SEEDS >= 100) {
      for (const kind of ['starts', 'claims', 'waiting', 'stuck', 'replaced', 'overtaken', 'failed']) {
        expect(total[kind] ?? 0, kind).toBeGreaterThan(0);
      }
    }
  }, 120_000);
});

describe('the lane clock', () => {
  it('stopped by an unmount reports nothing for a wait that starts after the owner is back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const told: string[] = [];
      const lane = createOpenDecodeLane(
        () =>
          new Promise<ImageUploadResponse>(() => {
            // a load that never settles
          }),
        {
          dropped: (name, reason) => told.push(`dropped:${name}:${reason}`),
          waiting: (name) => told.push(`waiting:${name}`),
          stuck: (name) => told.push(`stuck:${name}`),
          started: () => told.push('started'),
        }
      );
      void lane.enter(new File(['x'], 'a.png', { lastModified: 1 }), () => true);
      void lane.enter(new File(['x'], 'b.png', { lastModified: 1 }), () => true);
      lane.unmount();
      await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS * 2);
      lane.mount();
      told.length = 0;
      void lane.enter(new File(['x'], 'c.png', { lastModified: 1 }), () => true);
      expect(told).toEqual(['waiting:a.png']);
      await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS - 1);
      expect(told).toEqual(['waiting:a.png']);
      await vi.advanceTimersByTimeAsync(1);
      expect(told).toEqual(['waiting:a.png', 'stuck:a.png']);
    } finally {
      vi.useRealTimers();
    }
  });
});
