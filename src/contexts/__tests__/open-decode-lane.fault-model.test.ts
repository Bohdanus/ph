/**
 * PEWORK-1504: seeded schedules against the real open decode lane while a notice, a free or a question about a waiting
 * file throws, judged by rules that hold whatever the order of the user's choices.
 *
 * The real `createOpenDecodeLane` runs. The decoder is a promise the test settles, the clock is faked, and a schedule is a
 * seeded list of steps: choose a file (wanted or not), settle or fail the running decode, ask a claim whether it is still
 * the latest, release a claim, withdraw the waiting file, let a minute pass, unmount, mount. Each schedule also names one or
 * two throws: the first, second or third call of one of the lane's callbacks, or of the free of a decoded result, throws.
 *
 * The rules are the custody rules, not the lane's code. No decode starts while an earlier decode is unsettled or an
 * earlier claim is unreleased. Once every load has settled and every claim has been released, the lane is idle: a fresh file
 * starts decoding at once. Every request the lane returned a promise for settles.
 *
 * Covered here: a throw while a refused claim is released, while a replaced load is thrown away, while a waiting file is
 * named as overtaken, and in the notice that the waiting file has started. A throw inside the notice that a file is now
 * waiting, or in the notice that it waits too long, is not covered by the lane yet: the enter-notice open-defect test pins it.
 *
 * Fails if: two decodes overlap, the lane keeps the custody after every load and claim ended, or a request is left pending.
 *
 * OPEN_LANE_FAULT_SEEDS (default 400) sets how many schedules run, OPEN_LANE_FAULT_SEED_BASE (default 1) the first seed and
 * OPEN_LANE_FAULT_LENGTH (default 30) the steps in each. A failing schedule is shrunk and printed with its seed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, type OpenClaim } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const SEEDS = Number(process.env.OPEN_LANE_FAULT_SEEDS ?? 400);
const BASE = Number(process.env.OPEN_LANE_FAULT_SEED_BASE ?? 1);
const LENGTH = Number(process.env.OPEN_LANE_FAULT_LENGTH ?? 30);

/** The call sites whose throw the lane hands the custody on from. */
const COVERED = ['dropped:replaced', 'dropped:overtaken', 'dropped:failed', 'waiting:null', 'discard'] as const;
type Site = (typeof COVERED)[number] | 'waiting:name' | 'stuck';

type Step =
  | { t: 'enter'; file: number; wanted: boolean }
  | { t: 'settle' }
  | { t: 'reject' }
  | { t: 'check'; n: number }
  | { t: 'release'; n: number }
  | { t: 'revoke' }
  | { t: 'time' }
  | { t: 'unmount' }
  | { t: 'mount' };
interface Ticket {
  site: Site;
  k: number;
}
interface Schedule {
  steps: Step[];
  tickets: Ticket[];
}

const NAMES = ['a.png', 'a.png', 'b.png', 'c.png'];
const MODIFIED = [1, 2, 1, 1];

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

function generate(seed: number, sites: readonly Site[]): Schedule {
  const random = mulberry32(seed * 104729 + 7);
  const steps: Step[] = [];
  for (let i = 0; i < LENGTH; i++) {
    const roll = random();
    if (roll < 0.3) steps.push({ t: 'enter', file: Math.floor(random() * NAMES.length), wanted: random() > 0.12 });
    else if (roll < 0.46) steps.push({ t: 'settle' });
    else if (roll < 0.52) steps.push({ t: 'reject' });
    else if (roll < 0.64) steps.push({ t: 'check', n: Math.floor(random() * 4) });
    else if (roll < 0.8) steps.push({ t: 'release', n: Math.floor(random() * 4) });
    else if (roll < 0.86) steps.push({ t: 'revoke' });
    else if (roll < 0.92) steps.push({ t: 'time' });
    else if (roll < 0.96) steps.push({ t: 'unmount' });
    else steps.push({ t: 'mount' });
  }
  const tickets: Ticket[] = [];
  const count = 1 + Math.floor(random() * 2);
  for (let i = 0; i < count; i++) {
    tickets.push({ site: sites[Math.floor(random() * sites.length)]!, k: Math.floor(random() * 3) });
  }
  return { steps, tickets };
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

interface Outcome {
  fired: number;
  overlap: string | null;
  wedged: boolean;
  hung: number[];
}

async function execute(schedule: Schedule): Promise<Outcome> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const counts = new Map<Site, number>();
  let fired = 0;
  let armed = true;
  const fault = (site: Site) => {
    const n = counts.get(site) ?? 0;
    counts.set(site, n + 1);
    if (armed && schedule.tickets.some((ticket) => ticket.site === site && ticket.k === n)) {
      fired++;
      throw new Error(`injected ${site}`);
    }
  };
  const decodes: Array<{ settled: boolean; resolve: () => void; reject: () => void }> = [];
  const claims: Array<{ claim: OpenClaim; released: boolean }> = [];
  const requests: Array<{ outcome: string; wanted: { value: boolean } }> = [];
  const files = new Map<File, number>();
  let overlap: string | null = null;
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const lane = createOpenDecodeLane(
    (file) => {
      const request = files.get(file)!;
      if (decodes.some((d) => !d.settled)) overlap ??= `request ${request} began beside a running decode`;
      if (claims.some((c) => !c.released)) overlap ??= `request ${request} began while a claim was unreleased`;
      return new Promise<ImageUploadResponse>((resolve, reject) => {
        const data = {
          fileName: file.name,
          image: { removeAttribute: () => fault('discard') },
        } as unknown as ImageUploadResponse;
        decodes.push({ settled: false, resolve: () => resolve(data), reject: () => reject(new Error('bad file')) });
      });
    },
    {
      dropped: (_name, reason) => fault(`dropped:${reason}` as Site),
      waiting: (name) => fault(name === null ? 'waiting:null' : 'waiting:name'),
      stuck: () => fault('stuck'),
      started: () => undefined,
    }
  );

  const enter = (fileNo: number, wanted: boolean) => {
    const index = requests.length;
    const entry = { outcome: 'pending', wanted: { value: wanted } };
    requests.push(entry);
    const file = new File(['x'], NAMES[fileNo]!, { lastModified: MODIFIED[fileNo]! });
    files.set(file, index);
    let promise: Promise<OpenClaim | null>;
    try {
      promise = lane.enter(file, () => entry.wanted.value);
    } catch {
      entry.outcome = 'threw';
      return;
    }
    promise.then(
      (claim) => {
        if (claim === null) entry.outcome = 'null';
        else {
          entry.outcome = 'claim';
          claims.push({ claim, released: false });
        }
      },
      () => {
        entry.outcome = 'rejected';
      }
    );
  };
  const held = (n: number) => {
    const open = claims.filter((c) => !c.released);
    return open.length ? open[n % open.length]! : null;
  };
  const release = (c: { claim: OpenClaim; released: boolean }) => {
    c.released = true;
    try {
      c.claim.release();
    } catch {
      // the throw reaches the caller; the custody must still have been handed on
    }
  };

  try {
    for (const step of schedule.steps) {
      switch (step.t) {
        case 'enter':
          enter(step.file, step.wanted);
          break;
        case 'settle':
        case 'reject': {
          const d = decodes.find((x) => !x.settled);
          if (d) {
            d.settled = true;
            if (step.t === 'settle') d.resolve();
            else d.reject();
          }
          break;
        }
        case 'check':
          held(step.n)?.claim.guard().isCurrent();
          break;
        case 'release': {
          const c = held(step.n);
          if (c) release(c);
          break;
        }
        case 'revoke': {
          const latest = [...requests].reverse().find((r) => r.outcome === 'pending');
          if (latest) latest.wanted.value = false;
          break;
        }
        case 'time':
          try {
            await vi.advanceTimersByTimeAsync(60_000);
          } catch {
            // a notice thrown from the wait clock
          }
          break;
        case 'unmount':
          lane.unmount();
          break;
        case 'mount':
          lane.mount();
          break;
      }
      await flush();
    }
    // Every load and claim ends with the faults off; the lane must then be idle.
    armed = false;
    lane.mount();
    for (let round = 0; round < 14; round++) {
      for (const c of claims) {
        if (!c.released) release(c);
        await flush();
      }
      const running = decodes.find((d) => !d.settled);
      if (running) {
        running.settled = true;
        running.resolve();
      }
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();
    }
    const hung = requests.map((r, i) => (r.outcome === 'pending' ? i : -1)).filter((i) => i >= 0);
    const before = decodes.length;
    const probe = new File(['x'], 'probe.png', { lastModified: 99 });
    files.set(probe, requests.length);
    requests.push({ outcome: 'pending', wanted: { value: true } });
    void lane.enter(probe, () => true).catch(() => undefined);
    await flush();
    return { fired, overlap, wedged: decodes.length !== before + 1, hung };
  } finally {
    consoleError.mockRestore();
    vi.useRealTimers();
  }
}

const bad = (o: Outcome) => o.overlap !== null || o.wedged || o.hung.length > 0;

async function shrink(schedule: Schedule): Promise<Schedule> {
  let current: Schedule = { steps: [...schedule.steps], tickets: [...schedule.tickets] };
  for (let changed = true; changed;) {
    changed = false;
    for (let i = current.steps.length - 1; i >= 0; i--) {
      const candidate = { ...current, steps: current.steps.filter((_, at) => at !== i) };
      if (bad(await execute(candidate))) {
        current = candidate;
        changed = true;
      }
    }
  }
  return current;
}

describe('the open decode lane while a callback throws', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it(`never overlaps, hangs or keeps the custody over ${SEEDS} seeded schedules of ${LENGTH} steps`, async () => {
    const failures: string[] = [];
    let faulted = 0;
    for (let seed = BASE; seed < BASE + SEEDS && failures.length < 3; seed++) {
      const schedule = generate(seed, COVERED);
      const outcome = await execute(schedule);
      if (outcome.fired > 0) faulted++;
      if (!bad(outcome)) continue;
      const small = await shrink(schedule);
      const why = await execute(small);
      failures.push(
        `seed ${seed}: overlap ${why.overlap}, wedged ${why.wedged}, pending requests [${why.hung.join()}]\n  ${JSON.stringify(small)}`
      );
    }
    expect(failures).toEqual([]);
    // The throws really happen in a good part of the schedules.
    if (SEEDS >= 100) expect(faulted).toBeGreaterThan(SEEDS / 10);
  }, 120_000);
});

describe('a waiting file that can no longer open, named as overtaken by a notice that throws', () => {
  const file = (name: string) => new File(['x'], name, { lastModified: 1 });

  it('is still settled, so its request does not stay pending for ever', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const wanted = { value: true };
    const started: string[] = [];
    const loads: Array<(error: Error) => void> = [];
    const lane = createOpenDecodeLane(
      (chosen) =>
        new Promise<ImageUploadResponse>((_resolve, reject) => {
          started.push(chosen.name);
          loads.push(reject);
        }),
      {
        dropped: (_name, reason) => {
          if (reason === 'overtaken') throw new Error('the notice failed');
        },
        waiting: () => undefined,
        stuck: () => undefined,
        started: () => undefined,
      }
    );
    void lane.enter(file('a.png'), () => true).catch(() => undefined);
    let outcome = 'pending';
    void lane.enter(file('b.png'), () => wanted.value).then((claim) => (outcome = claim === null ? 'null' : 'claim'));
    // The waiting file is withdrawn, then the load in front of it ends: the custody passes to a file that cannot open.
    wanted.value = false;
    loads[0]!(new Error('bad file'));
    await flush();
    expect(started).toEqual(['a.png']);
    expect(outcome).toBe('null');
    consoleError.mockRestore();
  });
});
