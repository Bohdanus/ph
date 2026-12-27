/**
 * PEWORK-1504, PEWORK-1642: seeded sequences against the real open/drop decode lane, judged by an independent model.
 *
 * The real `createOpenDecodeLane`, `holdUpload` and `publishUpload` run; the decoder is a promise the test settles, the
 * clock is faked, and the consumers (a drop-style claim user and a picker-style `publishUpload` user) are driven step by
 * step. The model is written from the stated rules, not from the code: one custody, taken synchronously by the first command
 * that asks (a `reserve` before its question, or an `enter` that takes it itself) and held until its decode and its claim are
 * released; every other command is refused, with a notice and nothing else changed (nothing queues, nothing is replaced,
 * nobody else's approval is revoked); a hold that never reaches a decode is given back, once, when its command ends; time
 * that only changes what a refused user is told, never what is decoded.
 *
 * After every step the decoder starts, the reports (dropped / busy / started), every settled request, every answer a guard
 * gave and every freed result are compared with the model, and three rules are checked on their own: no decode starts while an
 * earlier decode has not settled or an earlier claim has not been released, a claim is released at most once in effect, and a
 * request is never left pending once its decode and claim are finished. A final probe asserts that the lane is idle after
 * everything was settled, released and given back.
 *
 * Fails if: two decodes overlap, a command is admitted beside the holder or refused while nobody holds, a refused command
 * changes anything, a hold is kept for ever or given back twice, a claim answers yes to its guard after the provider went
 * away, a request hangs, a report is missing or doubled, or the lane is left holding custody after everything ended.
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
  type OpenReservation,
} from '../open-decode-lane.ts';
import type { ReplacementApproval } from '../UnsavedChangesContext.tsx';
import type { ImageUploadResponse } from '../useFile.tsx';

type Step =
  | { t: 'reserve' }
  | { t: 'letGo'; n: number }
  | { t: 'enter'; file: number; wanted: boolean; style: 'async' | 'throws'; picker: boolean; held: boolean; n: number }
  | { t: 'settle' }
  | { t: 'reject' }
  | { t: 'time'; ms: number }
  | { t: 'check'; n: number }
  | { t: 'renew'; n: number }
  | { t: 'answer'; n: number; yes: boolean }
  | { t: 'release'; n: number; fails: boolean }
  | { t: 'releaseAgain'; n: number }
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
    if (roll < 0.1) steps.push({ t: 'reserve' });
    else if (roll < 0.16) steps.push({ t: 'letGo', n: Math.floor(random() * 4) });
    else if (roll < 0.4) {
      steps.push({
        t: 'enter',
        file: Math.floor(random() * FILES.length),
        wanted: random() > 0.12,
        style: random() < 0.1 ? 'throws' : 'async',
        picker: random() < 0.5,
        held: random() < 0.45,
        n: Math.floor(random() * 4),
      });
    } else if (roll < 0.52) steps.push({ t: 'settle' });
    else if (roll < 0.57) steps.push({ t: 'reject' });
    else if (roll < 0.65) steps.push({ t: 'time', ms: pick(TIMES) });
    else if (roll < 0.71) steps.push({ t: 'check', n: Math.floor(random() * 4) });
    else if (roll < 0.77) steps.push({ t: 'renew', n: Math.floor(random() * 4) });
    else if (roll < 0.83) steps.push({ t: 'answer', n: Math.floor(random() * 4), yes: random() < 0.6 });
    else if (roll < 0.93) steps.push({ t: 'release', n: Math.floor(random() * 4), fails: random() < 0.2 });
    else if (roll < 0.96) steps.push({ t: 'releaseAgain', n: Math.floor(random() * 4) });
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
  flag: { wanted: boolean };
  style: 'async' | 'throws';
  picker: boolean;
}
interface ModelHold {
  index: number;
}
interface ModelClaim {
  /** The lifetime (count of unmounts so far) the decode began in. */
  born: number;
  enter: number;
  file: number;
  refused: boolean;
  released: boolean;
  data: number;
}

type Holder = ({ kind: 'reserved'; hold: ModelHold } | { kind: 'decoding' | 'claimed'; enter: ModelEnter }) & {
  born: number;
};

class Model {
  mounted = true;
  /** Unmounts so far: what a hold or decode began under never becomes current again, even after a remount. */
  lifetime = 0;
  holder: Holder | null = null;
  clockStartedAt: number | null = null;
  overdue = false;
  now = 0;
  events: string[] = [];
  starts: string[] = [];
  outcomes = new Map<number, string>();
  freed = new Set<number>();
  claims: ModelClaim[] = [];
  /** Which decode (by enter index) is running, if its promise is still unsettled. */
  running: ModelEnter | null = null;

  private say(event: string) {
    this.events.push(event);
  }
  private name(file: number) {
    return FILES[file].name;
  }
  private alive(born: number) {
    return this.mounted && this.lifetime === born;
  }
  private disarmClock() {
    this.clockStartedAt = null;
    this.overdue = false;
  }

  /** A command asks for the custody: the first one gets it, a later one is told and changes nothing. */
  reserve(hold: ModelHold): boolean {
    if (!this.mounted) return false;
    if (this.holder) {
      const holder = this.holder.kind === 'reserved' ? '<none>' : this.name(this.holder.enter.file);
      this.say(`busy:${holder}:${this.overdue}`);
      return false;
    }
    this.holder = { kind: 'reserved', hold, born: this.lifetime };
    this.clockStartedAt = this.now;
    this.overdue = false;
    this.say('started');
    return true;
  }

  /** The command that took the hold ends without a decode. A hold that is not the holder any more changes nothing. */
  letGo(hold: ModelHold) {
    if (this.holder?.kind === 'reserved' && this.holder.hold === hold) this.end();
  }

  /** `held` is the command's own hold, when it took one before choosing a file. */
  enter(request: ModelEnter, held: ModelHold | null, take: ModelHold) {
    if (!this.mounted) return this.outcomes.set(request.index, 'null');
    if (held) {
      if (this.holder?.kind !== 'reserved' || this.holder.hold !== held) {
        return this.outcomes.set(request.index, 'null');
      }
    } else if (!this.reserve(take)) {
      return this.outcomes.set(request.index, 'null');
    }
    if (!request.flag.wanted) {
      this.say(`dropped:${this.name(request.file)}:overtaken`);
      this.end();
      return this.outcomes.set(request.index, 'null');
    }
    this.begin(request);
  }

  private begin(request: ModelEnter) {
    this.holder = { kind: 'decoding', enter: request, born: this.holder!.born };
    this.clockStartedAt = this.now;
    this.overdue = false;
    this.starts.push(`${request.file}`);
    if (request.style === 'throws') this.decodeEnds(request, 'reject');
    else this.running = request;
  }

  private end() {
    this.holder = null;
    this.disarmClock();
    this.say('idle');
  }

  /** The holder's load ended with data (`resolve`) or an error (`reject`). */
  decodeEnds(request: ModelEnter, how: 'resolve' | 'reject') {
    if (this.running === request) this.running = null;
    if (how === 'reject') {
      const current = this.alive(this.holder!.born);
      this.end();
      if (current) {
        this.say(`dropped:${this.name(request.file)}:failed`);
        this.outcomes.set(request.index, 'reject');
      } else {
        this.outcomes.set(request.index, 'null');
      }
      return;
    }
    if (!this.alive(this.holder!.born)) {
      this.freed.add(request.index);
      this.end();
      this.outcomes.set(request.index, 'null');
      return;
    }
    this.holder = { kind: 'claimed', enter: request, born: this.holder!.born };
    this.claims.push({
      born: this.holder.born,
      enter: request.index,
      file: request.file,
      refused: false,
      released: false,
      data: request.index,
    });
    this.outcomes.set(request.index, 'claim');
  }

  /** What a guard answers right now, and the refusal it records. */
  stillHeld(claim: ModelClaim) {
    if (this.alive(claim.born)) return true;
    claim.refused = true;
    return false;
  }

  release(claim: ModelClaim) {
    if (claim.released) return;
    claim.released = true;
    if (claim.refused) this.freed.add(claim.data);
    this.end();
  }

  advance(ms: number) {
    const target = this.now + ms;
    if (this.clockStartedAt !== null && !this.overdue && this.clockStartedAt + OPEN_STUCK_AFTER_MS <= target) {
      this.overdue = true;
    }
    this.now = target;
  }

  /** A hold with no decode is only a promise to ask and ends; a decode keeps its custody. */
  unmount() {
    this.mounted = false;
    this.lifetime++;
    if (this.holder?.kind === 'reserved') this.end();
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
  const holds: Array<{ real: OpenReservation | null; model: ModelHold | null }> = [];
  let unreleased = 0;
  let takes = 0;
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
      busy: (holder, stuck) => events.push(`busy:${holder ?? '<none>'}:${stuck}`),
      started: () => events.push('started'),
      idle: () => events.push('idle'),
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

  const startEnter = (
    file: number,
    flag: { wanted: boolean },
    style: 'async' | 'throws',
    picker: boolean,
    hold: (typeof holds)[number] | null
  ) => {
    const index = enters.length;
    const request: ModelEnter = { index, file, flag, style, picker };
    const real = fileOf(file);
    styles.set(real, style);
    fileIndex.set(real, index);
    const entry = { model: request, outcome: undefined as string | undefined };
    enters.push(entry);
    model.enter(request, hold?.model ?? null, { index: -1 - takes++ });
    const promise = lane.enter(real, () => flag.wanted, hold?.real ?? undefined);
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
        claim.release = (outcome) => {
          if (!counted) {
            counted = true;
            unreleased--;
          }
          original(outcome);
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
  const someHold = (n: number) => {
    const taken = holds.filter((hold) => hold.real !== null);
    return taken.length === 0 ? null : taken[n % taken.length];
  };

  try {
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index];
      const label = `step ${index} ${JSON.stringify(step)}`;
      log.push(label);
      switch (step.t) {
        case 'reserve': {
          const hold: ModelHold = { index: holds.length };
          const taken = model.reserve(hold);
          const real = lane.reserve();
          if ((real !== null) !== taken)
            throw new Disagreement(`${label}: reserve ${real ? 'granted' : 'refused'}, the model says ${taken}`);
          holds.push({ real, model: taken ? hold : null });
          break;
        }
        case 'letGo': {
          const hold = someHold(step.n);
          if (!hold) break;
          model.letGo(hold.model!);
          hold.real!.release();
          break;
        }
        case 'enter':
          startEnter(step.file, { wanted: step.wanted }, step.style, step.picker, step.held ? someHold(step.n) : null);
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
          const expected = model.stillHeld(claim);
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
          const stillHeld = model.stillHeld(claim);
          const slot = consumer.renewals.push('pending') - 1;
          void consumer
            .guard(stub(consumer))
            .renew()
            .then((answer) => (consumer.renewals[slot] = answer));
          await flushMicrotasks();
          if (stillHeld !== (consumer.inner.length === innerBefore + 1)) {
            throw new Disagreement(`${label}: a refused claim asked the user again, or a held one did not`);
          }
          if (!stillHeld && consumer.renewals[slot] !== false)
            throw new Disagreement(`${label}: a refused claim renewed`);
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
          const expected = step.yes && model.stillHeld(claim);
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

    // Everything ends: every hold is given back, every load is settled, every claim released, and the clock runs. Nothing may
    // be left holding.
    log.push('drain');
    for (let round = 0; round < 12; round++) {
      model.mounted = true;
      lane.mount();
      for (const hold of holds) {
        if (!hold.real) continue;
        model.letGo(hold.model!);
        hold.real.release();
      }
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
    startEnter(0, { wanted: true }, 'async', false, null);
    await flushMicrotasks();
    if (starts.length !== before + 1)
      throw new Disagreement('the lane still holds custody after every load, claim and hold ended');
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
    const parts = event.split(':');
    const kind =
      parts[0] === 'dropped' ? parts[2] : parts[0] === 'busy' && parts[2] === 'true' ? 'busyStuck' : parts[0];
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
    // The sequences really exercise the lane: commands are admitted and refused, the clock runs out, loads fail.
    if (SEEDS >= 100) {
      for (const kind of ['starts', 'claims', 'started', 'busy', 'busyStuck', 'overtaken', 'failed']) {
        expect(total[kind] ?? 0, kind).toBeGreaterThan(0);
      }
    }
  }, 120_000);
});

describe('the lane clock', () => {
  const never = () =>
    new Promise<ImageUploadResponse>(() => {
      // a load that never settles
    });
  const silent = { dropped: () => undefined, busy: () => undefined, started: () => undefined, idle: () => undefined };

  it('only changes what a refused command is told: a decode that outlives the bound still holds the custody', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const told: string[] = [];
      const decode = vi.fn(never);
      const lane = createOpenDecodeLane(decode, {
        dropped: (name, reason) => told.push(`dropped:${name}:${reason}`),
        busy: (holder, stuck) => told.push(`busy:${holder}:${stuck}`),
        started: () => told.push('started'),
        idle: () => told.push('idle'),
      });
      void lane.enter(new File(['x'], 'a.png', { lastModified: 1 }), () => true);
      expect(lane.reserve()).toBeNull();
      await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS - 1);
      expect(lane.reserve()).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(lane.reserve()).toBeNull();
      await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS * 10);
      void lane.enter(new File(['x'], 'b.png', { lastModified: 1 }), () => true);
      expect(told).toEqual(['started', 'busy:a.png:false', 'busy:a.png:false', 'busy:a.png:true', 'busy:a.png:true']);
      // However long it has been, no second decode ran beside the first.
      expect(decode).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts from the hold too, so a hold nobody ends is told to reload, and the decode that takes it over counts again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const told: string[] = [];
      const lane = createOpenDecodeLane(never, { ...silent, busy: (holder, stuck) => told.push(`${holder}:${stuck}`) });
      const hold = lane.reserve();
      expect(lane.reserve()).toBeNull();
      await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS);
      expect(lane.reserve()).toBeNull();
      expect(told).toEqual(['null:false', 'null:true']);

      // A file chosen at last: the decode is a new holder with a bound of its own.
      void lane.enter(new File(['x'], 'a.png', { lastModified: 1 }), () => true, hold);
      expect(lane.reserve()).toBeNull();
      await vi.advanceTimersByTimeAsync(OPEN_STUCK_AFTER_MS - 1);
      expect(lane.reserve()).toBeNull();
      expect(told.slice(2)).toEqual(['a.png:false', 'a.png:false']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unmount gives back a hold that has no decode, and keeps the custody of one that has', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const lane = createOpenDecodeLane(never, silent);
      const hold = lane.reserve();
      expect(hold).not.toBeNull();
      lane.unmount();
      lane.mount();
      expect(lane.reserve()).not.toBeNull();

      const second = createOpenDecodeLane(never, silent);
      void second.enter(new File(['x'], 'a.png', { lastModified: 1 }), () => true);
      second.unmount();
      second.mount();
      expect(second.reserve()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
