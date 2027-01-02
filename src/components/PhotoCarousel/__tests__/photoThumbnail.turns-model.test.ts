/**
 * The turn order of ThumbnailCache against an independent model, and the bound it states.
 *
 * The model is a plain line of photo ids written from the stated behaviour: a photo joins the back of the line when it is
 * opened and again when its own encode settles; the encoder takes the first photo in the line that is due; due means
 * ready (never had a picture, or its edits have been quiet for the debounce), not failed at this version, and not already
 * drawn at this version. Seeded sequences of syncs, time steps, settlements (published, rejected, or a URL that cannot be
 * made) and disposals are run against the real cache and the model, and the order of the encodes, the published URLs, the
 * live URLs, the entries kept and the pending timers are compared after every step.
 *
 * A second check does not use the model's choice at all: a photo that is due and stays due must start after at most
 * N - 1 encodes of other photos, N being the photos open when it became due, counting the one already running. A decode
 * cannot be cancelled, so a running encode of a photo that was closed since (or of a disposed generation) is one more.
 *
 * SEEDS: 150 by default (about a second). PH_THUMBNAIL_MODEL_SEEDS=5000 runs the heavy sweep.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REFRESH_DEBOUNCE_MS,
  ThumbnailCache,
  type ThumbnailDeps,
  type ThumbnailRequest,
  type ThumbnailSource,
} from '../photoThumbnail.ts';

type Tag = { id: string; version: number };

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** Deferred renders, and the URLs made and revoked, counted on the doubles and not on the cache. */
function harness() {
  const tags = new WeakMap<object, Tag>();
  const urlTags = new Map<string, Tag>();
  const live = new Map<string, Tag>();
  const renders: { tag: Tag; settled: boolean; finish: () => void; fail: () => void }[] = [];
  const decoders = { inFlight: 0, peak: 0 };
  const fault = { urlThrows: false };
  let n = 0;
  const deps: ThumbnailDeps = {
    render: (source) =>
      new Promise<Blob>((resolve, reject) => {
        const tag = tags.get(source)!;
        decoders.inFlight += 1;
        decoders.peak = Math.max(decoders.peak, decoders.inFlight);
        const render = {
          tag,
          settled: false,
          finish: () => {
            render.settled = true;
            decoders.inFlight -= 1;
            const blob = new Blob(['x']);
            tags.set(blob, tag);
            resolve(blob);
          },
          fail: () => {
            render.settled = true;
            decoders.inFlight -= 1;
            reject(new Error('bad'));
          },
        };
        renders.push(render);
      }),
    createObjectURL: (blob) => {
      if (fault.urlThrows) throw new Error('no URL');
      const url = `blob:t${++n}`;
      live.set(url, tags.get(blob)!);
      urlTags.set(url, tags.get(blob)!);
      return url;
    },
    revokeObjectURL: (url) => {
      if (!live.delete(url)) throw new Error(`revoked ${url} twice or never made`);
    },
  };
  const request = (id: string, version: number, width = 4000, height = 3000): ThumbnailRequest => {
    const source = new Blob([id]);
    tags.set(source, { id, version });
    return { id, source: source as ThumbnailSource, width, height, version };
  };
  return { deps, renders, live, urlTags, decoders, fault, request };
}

type Entry = {
  inc: number;
  want: number;
  shown: number | null;
  failed: number | null;
  ready: boolean;
  timer: { at: number; seq: number } | null;
  bad: boolean;
  watch: { count: number; open: number; closedFlight: number } | null;
};

/** The line, written from the stated behaviour. */
class LineModel {
  now = 0;
  line: string[] = [];
  open = new Map<string, Entry>();
  flight: { id: string; inc: number; version: number; gen: number } | null = null;
  paused = false;
  started: string[] = [];
  violations: string[] = [];
  /** Exceedances of N - 1 that are explained by a running encode of a closed photo. */
  explainedByClosedFlight = 0;
  private seq = 0;
  private incarnation = 0;
  private gen = 0;

  private due(e: Entry) {
    return e.ready && e.failed !== e.want && !(e.shown !== null && e.shown === e.want);
  }
  private ownFlight(id: string, e: Entry) {
    return this.flight !== null && this.flight.id === id && this.flight.inc === e.inc;
  }
  private watchDue() {
    for (const [id, e] of this.open) {
      const dueNow = this.due(e) && !this.ownFlight(id, e);
      if (!dueNow) e.watch = null;
      else if (!e.watch) {
        const f = this.flight;
        const closed = f !== null && !(f.gen === this.gen && this.open.get(f.id)?.inc === f.inc);
        e.watch = { count: f ? 1 : 0, open: this.open.size, closedFlight: closed ? 1 : 0 };
      }
    }
  }
  sync(list: { id: string; version: number; bad?: boolean }[], paused: boolean) {
    this.paused = paused;
    const ids = new Set(list.map((r) => r.id));
    for (const id of [...this.open.keys()]) {
      if (ids.has(id)) continue;
      this.open.delete(id);
      this.line = this.line.filter((x) => x !== id);
    }
    for (const r of list) {
      const e = this.open.get(r.id);
      if (!e) {
        this.open.set(r.id, {
          inc: ++this.incarnation,
          want: r.version,
          shown: null,
          failed: null,
          ready: true,
          timer: null,
          bad: r.bad === true,
          watch: null,
        });
        this.line.push(r.id);
        continue;
      }
      e.bad = r.bad === true;
      if (e.want === r.version) continue;
      e.want = r.version;
      e.timer = null;
      e.ready = e.shown === null;
      if (e.shown !== null) e.timer = { at: this.now + REFRESH_DEBOUNCE_MS, seq: ++this.seq };
    }
    this.watchDue();
    this.pump();
  }
  private pump() {
    if (this.flight || this.paused) return;
    for (;;) {
      const id = this.line.find((x) => this.due(this.open.get(x)!));
      if (id === undefined) break;
      const e = this.open.get(id)!;
      if (e.bad) {
        e.failed = e.want;
        continue;
      }
      e.ready = false;
      if (e.watch) {
        const allowed = e.watch.open - 1;
        if (e.watch.count > allowed) {
          if (e.watch.count <= allowed + e.watch.closedFlight) this.explainedByClosedFlight += 1;
          else this.violations.push(`${id} waited for ${e.watch.count} encodes with ${e.watch.open} photos open`);
        }
      }
      for (const [otherId, other] of this.open) if (otherId !== id && other.watch) other.watch.count += 1;
      e.watch = null;
      this.flight = { id, inc: e.inc, version: e.want, gen: this.gen };
      this.started.push(`${id}@${e.want}`);
      break;
    }
    this.watchDue();
  }
  settle(result: 'ok' | 'reject' | 'no-url') {
    const f = this.flight!;
    this.flight = null;
    const e = this.open.get(f.id);
    const current = f.gen === this.gen && e !== undefined && e.inc === f.inc;
    if (result === 'ok') {
      if (current && e.want === f.version) {
        e.shown = f.version;
        e.failed = null;
      }
    } else if (current && (result === 'reject' || e.want === f.version)) e.failed = f.version;
    if (current) {
      this.line = this.line.filter((x) => x !== f.id);
      this.line.push(f.id);
    }
    this.watchDue();
    this.pump();
  }
  advance(ms: number) {
    const target = this.now + ms;
    for (;;) {
      let best: { e: Entry } | null = null;
      for (const e of this.open.values()) {
        if (!e.timer || e.timer.at > target) continue;
        if (
          !best ||
          e.timer.at < best.e.timer!.at ||
          (e.timer.at === best.e.timer!.at && e.timer.seq < best.e.timer!.seq)
        ) {
          best = { e };
        }
      }
      if (!best) break;
      this.now = best.e.timer!.at;
      best.e.timer = null;
      best.e.ready = true;
      this.watchDue();
      this.pump();
    }
    this.now = target;
  }
  dispose() {
    this.gen += 1;
    this.open.clear();
    this.line = [];
    this.watchDue();
  }
  timers() {
    let n = 0;
    for (const e of this.open.values()) if (e.timer) n += 1;
    return n;
  }
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const IDS = ['a', 'b', 'c', 'd', 'e'];

async function runSeed(seed: number, steps: number) {
  const random = rng(seed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
  const h = harness();
  const cache = new ThumbnailCache(h.deps);
  const model = new LineModel();
  const versions = new Map<string, number>();
  const open = new Set<string>();
  const log: string[] = [];
  const fail = (step: number, message: string): never => {
    throw new Error(`seed ${seed} step ${step}: ${message}\nlast events: ${log.slice(-10).join(' | ')}`);
  };
  for (let step = 0; step < steps; step++) {
    const r = random();
    if (r < 0.45) {
      const list: { id: string; version: number; bad?: boolean }[] = [];
      const limit = 1 + Math.floor(random() * IDS.length);
      for (const id of IDS) {
        const keep = open.has(id) ? random() < 0.88 : random() < 0.35;
        if (!keep || list.length >= limit) continue;
        let version = versions.get(id) ?? 0;
        const x = random();
        if (x < 0.45) version += 1;
        else if (x < 0.55) version = Math.max(0, version - 1);
        versions.set(id, version);
        list.push({ id, version, ...(random() < 0.02 ? { bad: true } : {}) });
      }
      if (random() < 0.3) list.reverse();
      const paused = random() < 0.1;
      open.clear();
      for (const q of list) open.add(q.id);
      log.push(`sync ${list.map((q) => `${q.id}${q.version}${q.bad ? '!' : ''}`).join(',')}${paused ? ' paused' : ''}`);
      cache.sync(
        list.map((q) => h.request(q.id, q.version, q.bad ? 0 : 4000, 3000)),
        paused
      );
      model.sync(list, paused);
    } else if (r < 0.7) {
      const ms = pick([0, 1, 100, 399, 400, 799, REFRESH_DEBOUNCE_MS, 801, 1600]);
      log.push(`advance ${ms}`);
      vi.advanceTimersByTime(ms);
      model.advance(ms);
    } else if (r < 0.97) {
      if (!model.flight) continue;
      const k = random();
      const kind = k < 0.7 ? 'ok' : k < 0.85 ? 'reject' : 'no-url';
      log.push(`settle ${kind} ${model.flight.id}`);
      const running = h.renders.find((q) => !q.settled);
      if (!running) fail(step, 'the model has an encode running and the cache has none');
      if (kind === 'reject') running!.fail();
      else {
        h.fault.urlThrows = kind === 'no-url';
        running!.finish();
      }
      await flush();
      h.fault.urlThrows = false;
      model.settle(kind);
    } else {
      log.push('dispose');
      cache.dispose();
      model.dispose();
      open.clear();
    }

    const started = h.renders.map((q) => `${q.tag.id}@${q.tag.version}`);
    if (started.length !== model.started.length || started.some((s, i) => s !== model.started[i])) {
      fail(step, `encode order differs: cache ${started.join(' ')} model ${model.started.join(' ')}`);
    }
    if (h.decoders.peak > 1) fail(step, 'two encodes at once');
    if (h.decoders.inFlight > 0 !== (model.flight !== null))
      fail(step, 'an encode is running in one and not the other');
    const snapshot = cache.getSnapshot();
    const shown = [...model.open].filter(([, e]) => e.shown !== null).map(([id, e]) => `${id}@${e.shown}`);
    const published = [...snapshot].map(([id, url]) => `${id}@${h.urlTags.get(url)!.version}`);
    if (published.sort().join() !== shown.sort().join())
      fail(step, `published ${published} but the model shows ${shown}`);
    for (const [id, url] of snapshot)
      if (h.urlTags.get(url)!.id !== id) fail(step, `${url} is another photo's picture`);
    if ([...h.live.keys()].sort().join() !== [...snapshot.values()].sort().join())
      fail(step, 'a URL is live that is not published');
    const inside = cache as unknown as { entries: Map<string, unknown>; requests: Map<string, unknown> };
    if (inside.entries.size !== model.open.size || inside.requests.size !== model.open.size) {
      fail(step, `kept ${inside.entries.size} entries for ${model.open.size} open photos`);
    }
    if (vi.getTimerCount() !== model.timers())
      fail(step, `${vi.getTimerCount()} timers for ${model.timers()} waiting photos`);
  }
  // Let everything settle, then close: nothing may stay made, kept or scheduled.
  for (let guard = 0; guard < 50 && model.flight; guard++) {
    h.renders.find((q) => !q.settled)!.finish();
    await flush();
    model.settle('ok');
  }
  cache.dispose();
  for (const q of h.renders) if (!q.settled) q.finish();
  await flush();
  if (h.live.size !== 0) fail(steps, `${h.live.size} URLs left after dispose`);
  if (vi.getTimerCount() !== 0) fail(steps, 'timers left after dispose');
  return model;
}

describe('ThumbnailCache turn order against an independent model', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const seeds = Number(process.env.PH_THUMBNAIL_MODEL_SEEDS ?? 150);

  it(`follows the line in ${seeds} seeded sequences and keeps its bound`, async () => {
    let starts = 0;
    let explained = 0;
    const violations: string[] = [];
    for (let seed = 1; seed <= seeds; seed++) {
      vi.clearAllTimers();
      const model = await runSeed(seed, 60);
      starts += model.started.length;
      explained += model.explainedByClosedFlight;
      violations.push(...model.violations.map((v) => `seed ${seed}: ${v}`));
    }
    expect(violations.slice(0, 5)).toEqual([]);
    // The sequences are not idle: they start many encodes and meet the closed-photo case.
    expect(starts).toBeGreaterThan(seeds * 8);
    expect(explained).toBeGreaterThan(0);
  });
});

describe('ThumbnailCache turns, pinned cases', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const owners = (renders: { tag: Tag }[]) => renders.map((r) => r.tag.id);

  it('counts a running encode of a closed photo as one more than N - 1', async () => {
    const h = harness();
    const cache = new ThumbnailCache(h.deps);
    cache.sync([h.request('closed', 1)]);
    cache.sync([h.request('only', 1)]);
    // N = 1 and the one open photo is due, yet it waits for the encode already running, which cannot be cancelled.
    expect(owners(h.renders)).toEqual(['closed']);
    h.renders[0]!.finish();
    await flush();
    expect(owners(h.renders)).toEqual(['closed', 'only']);
    // The closed photo's picture was not published.
    expect([...h.live.values()]).toEqual([]);
    cache.dispose();
  });

  it('serves photos opened together in the order they were listed, then round robin', async () => {
    const h = harness();
    const cache = new ThumbnailCache(h.deps);
    const ids = ['c', 'a', 'd', 'b'];
    let version = 0;
    const editAll = () => {
      version += 1;
      cache.sync(ids.map((id) => h.request(id, version)));
    };
    editAll();
    for (let i = 0; i < 11; i++) {
      editAll();
      h.renders[h.renders.length - 1]!.finish();
      await flush();
    }
    expect(owners(h.renders)).toEqual(['c', 'a', 'd', 'b', 'c', 'a', 'd', 'b', 'c', 'a', 'd', 'b']);
    cache.dispose();
  });

  it('puts a photo that woke from its debounce ahead of one that has been due longer, once', async () => {
    const h = harness();
    const cache = new ThumbnailCache(h.deps);
    const open = ['a', 'b', 'c'];
    const sync = (versions: Record<string, number>) => cache.sync(open.map((id) => h.request(id, versions[id]!)));
    // Everyone gets a first picture, settling in the order a, b, c.
    sync({ a: 1, b: 1, c: 1 });
    for (let i = 0; i < 3; i++) {
      h.renders[i]!.finish();
      await flush();
    }
    expect(owners(h.renders)).toEqual(['a', 'b', 'c']);
    // c is edited and its encode is left running; b is edited, then a. b is due first, a wakes later, a is first in line.
    sync({ a: 1, b: 1, c: 2 });
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
    expect(owners(h.renders)).toEqual(['a', 'b', 'c', 'c']);
    vi.advanceTimersByTime(100);
    sync({ a: 1, b: 2, c: 2 });
    vi.advanceTimersByTime(400);
    sync({ a: 2, b: 2, c: 2 });
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
    h.renders[3]!.finish();
    await flush();
    // a has waited a shorter time than b, but it joined the line first: it goes first, and b follows at once.
    expect(owners(h.renders)).toEqual(['a', 'b', 'c', 'c', 'a']);
    h.renders[4]!.finish();
    await flush();
    expect(owners(h.renders)).toEqual(['a', 'b', 'c', 'c', 'a', 'b']);
    cache.dispose();
  });

  it('sends a photo that was closed and opened again to the back, and publishes nothing of the old one', async () => {
    const h = harness();
    const cache = new ThumbnailCache(h.deps);
    cache.sync([h.request('a', 1), h.request('b', 1), h.request('c', 1)]);
    cache.sync([h.request('b', 1), h.request('c', 1)]);
    cache.sync([h.request('a', 1), h.request('b', 1), h.request('c', 1)]);
    h.renders[0]!.finish();
    await flush();
    // The first encode belonged to the closed a: it is not published. b and c wait ahead of the new a.
    expect([...h.live.values()]).toEqual([]);
    expect(owners(h.renders)).toEqual(['a', 'b']);
    h.renders[1]!.finish();
    await flush();
    h.renders[2]!.finish();
    await flush();
    expect(owners(h.renders)).toEqual(['a', 'b', 'c', 'a']);
    h.renders[3]!.finish();
    await flush();
    expect([...cache.getSnapshot().keys()].sort()).toEqual(['a', 'b', 'c']);
    expect(h.live.size).toBe(3);
    cache.dispose();
    expect(h.live.size).toBe(0);
  });

  it('keeps no entry, request or timer for a photo that was closed', async () => {
    const h = harness();
    const cache = new ThumbnailCache(h.deps);
    cache.sync([h.request('a', 1), h.request('b', 1)]);
    h.renders[0]!.finish();
    await flush();
    h.renders[1]!.finish();
    await flush();
    cache.sync([h.request('a', 2), h.request('b', 2)]);
    expect(vi.getTimerCount()).toBe(2);
    cache.sync([h.request('a', 2)]);
    expect(vi.getTimerCount()).toBe(1);
    const inside = cache as unknown as { entries: Map<string, unknown>; requests: Map<string, unknown> };
    expect([...inside.entries.keys()]).toEqual(['a']);
    expect([...inside.requests.keys()]).toEqual(['a']);
    expect([...cache.getSnapshot().keys()]).toEqual(['a']);
    expect(h.live.size).toBe(1);
    cache.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(inside.entries.size + inside.requests.size).toBe(0);
  });

  it('starts the next photo when the URL of the running one cannot be made, and retries it only for new pixels', async () => {
    const h = harness();
    const cache = new ThumbnailCache(h.deps);
    cache.sync([h.request('a', 1), h.request('b', 1)]);
    h.fault.urlThrows = true;
    h.renders[0]!.finish();
    await flush();
    h.fault.urlThrows = false;
    expect(owners(h.renders)).toEqual(['a', 'b']);
    h.renders[1]!.finish();
    await flush();
    expect(owners(h.renders)).toEqual(['a', 'b']);
    expect([...cache.getSnapshot().keys()]).toEqual(['b']);
    cache.sync([h.request('a', 2), h.request('b', 1)]);
    expect(owners(h.renders)).toEqual(['a', 'b', 'a']);
    h.renders[2]!.finish();
    await flush();
    expect([...cache.getSnapshot().keys()].sort()).toEqual(['a', 'b']);
    cache.dispose();
  });
});
