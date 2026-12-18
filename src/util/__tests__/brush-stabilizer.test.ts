import { describe, expect, it } from 'vitest';
import {
  SMOOTHING_WINDOW_MAX,
  SMOOTHING_WINDOW_MIN,
  coalescedPoints,
  createExponentialSmoother,
  createStabilizer,
  smoothingPercentToWindowSize,
} from '../brush-stabilizer.ts';
import type { Point } from '../../contexts/general-types.ts';

describe('smoothingPercentToWindowSize', () => {
  it('maps the 0-100 slider onto the spec window range 5-20', () => {
    expect(smoothingPercentToWindowSize(0)).toBe(5);
    expect(smoothingPercentToWindowSize(50)).toBe(13);
    expect(smoothingPercentToWindowSize(100)).toBe(20);
    expect(smoothingPercentToWindowSize(0)).toBe(SMOOTHING_WINDOW_MIN);
    expect(smoothingPercentToWindowSize(100)).toBe(SMOOTHING_WINDOW_MAX);
  });

  it('clamps out-of-range and non-finite percentages to the window range', () => {
    expect(smoothingPercentToWindowSize(-40)).toBe(5);
    expect(smoothingPercentToWindowSize(1000)).toBe(20);
    expect(smoothingPercentToWindowSize(Number.NaN)).toBe(5);
    for (let pct = -10; pct <= 110; pct++) {
      const size = smoothingPercentToWindowSize(pct);
      expect(size).toBeGreaterThanOrEqual(SMOOTHING_WINDOW_MIN);
      expect(size).toBeLessThanOrEqual(SMOOTHING_WINDOW_MAX);
      expect(Number.isInteger(size)).toBe(true);
    }
  });

  it('maps non-finite percentages to the minimum window size', () => {
    expect(smoothingPercentToWindowSize(Number.NaN)).toBe(SMOOTHING_WINDOW_MIN);
    expect(smoothingPercentToWindowSize(Infinity)).toBe(SMOOTHING_WINDOW_MIN);
    expect(smoothingPercentToWindowSize(-Infinity)).toBe(SMOOTHING_WINDOW_MIN);
  });
});

describe('createStabilizer', () => {
  it('fills the window with the first sample, so the first dab is that sample and not a ramp toward the origin', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 8.3 });
    expect(stabilizer.windowSize()).toBe(13);

    stabilizer.push({ x: 40, y: 30 }, 0);

    expect(stabilizer.tick(0)).toEqual([{ x: 40, y: 30 }]);
  });

  it('flushes the remaining leash in one step on release, emitting the last sample', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 1000 });

    stabilizer.push({ x: 0, y: 0 }, 0);
    stabilizer.push({ x: 10, y: 0 }, 10);
    stabilizer.push({ x: 20, y: 0 }, 20);

    expect(stabilizer.flush()).toEqual([{ x: 20, y: 0 }]);
    expect(stabilizer.flush()).toEqual([]);
    expect(stabilizer.tick(1000)).toEqual([]);
  });

  it('is a pass-through at 0% smoothing: a far-away history cannot drag the dab off the newest sample', () => {
    expect(smoothingPercentToWindowSize(0)).toBe(5);

    const stabilizer = createStabilizer({ smoothingPercent: 0, intervalMs: 8.3 });
    expect(stabilizer.windowSize()).toBe(1);

    stabilizer.push({ x: 0, y: 0 }, 0);
    expect(stabilizer.tick(0)).toEqual([{ x: 0, y: 0 }]);

    stabilizer.push({ x: 1000, y: 0 }, 16);
    expect(stabilizer.tick(16)).toEqual([{ x: 1000, y: 0 }]);
  });

  it('emits the mean of the buffered samples, not the newest one', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 100, intervalMs: 1000 });
    expect(stabilizer.windowSize()).toBe(20);

    stabilizer.push({ x: 0, y: 0 }, 0);
    stabilizer.push({ x: 10, y: 0 }, 1);
    stabilizer.push({ x: 20, y: 0 }, 2);

    expect(stabilizer.tick(500)).toEqual([{ x: 10, y: 0 }]);
  });

  it('resamples at the interval: 101 samples across 100ms emit 10 dabs, not 101', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 10 });
    const emitted: Point[] = [];

    for (let i = 0; i <= 100; i++) {
      stabilizer.push({ x: i, y: 0 }, i);
      if (i > 0 && i % 10 === 0) emitted.push(...stabilizer.tick(i));
    }

    expect(emitted).toHaveLength(10);
    expect(emitted[0]).toEqual({ x: 5, y: 0 });
    expect(emitted[9]).toEqual({ x: 94, y: 0 });
  });

  it('emits at the interval, not once per frame: a 50ms interval ticked every 10ms emits 3 dabs over 100ms', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 50 });
    const emitted: Point[] = [];

    for (let i = 0; i <= 100; i++) {
      stabilizer.push({ x: i, y: 0 }, i);
      if (i > 0 && i % 10 === 0) emitted.push(...stabilizer.tick(i));
    }

    expect(emitted).toHaveLength(3);
  });

  it('emits at most one dab per tick, so a long gap does not dump the whole window at once', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 10 });

    stabilizer.push({ x: 0, y: 0 }, 0);
    for (let i = 1; i < 100; i++) stabilizer.push({ x: i, y: 0 }, i);

    expect(stabilizer.tick(100)).toHaveLength(1);
  });

  it('returns no dab before the first sample and none after reset', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 10 });

    expect(stabilizer.tick(1000)).toEqual([]);

    stabilizer.push({ x: 5, y: 5 }, 0);
    expect(stabilizer.tick(1000)).toHaveLength(1);

    stabilizer.reset();
    expect(stabilizer.tick(1000)).toEqual([]);
  });

  it('scales the leash by zoom only in adjust-for-zoom mode', () => {
    expect(createStabilizer({ smoothingPercent: 100, zoom: 2 }).windowSize()).toBe(20);
    expect(createStabilizer({ smoothingPercent: 100, mode: 'adjust-for-zoom', zoom: 2 }).windowSize()).toBe(10);
    expect(createStabilizer({ smoothingPercent: 100, mode: 'adjust-for-zoom', zoom: 4 }).windowSize()).toBe(5);
    expect(createStabilizer({ smoothingPercent: 100, mode: 'adjust-for-zoom', zoom: 100 }).windowSize()).toBe(1);
  });

  it('handles empty input: flush and tick emit nothing before the first sample', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 10 });
    expect(stabilizer.flush()).toEqual([]);
    expect(stabilizer.tick(1000)).toEqual([]);
    expect(stabilizer.flush()).toEqual([]);
  });

  it('emits the single pushed sample as the mean of a one-element buffer', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 50, intervalMs: 8.3 });
    stabilizer.push({ x: 7, y: -3 }, 0);
    expect(stabilizer.tick(0)).toEqual([{ x: 7, y: -3 }]);
    expect(stabilizer.flush()).toEqual([{ x: 7, y: -3 }]);
  });

  it('treats non-finite zoom as 1 in adjust-for-zoom mode', () => {
    expect(createStabilizer({ smoothingPercent: 100, mode: 'adjust-for-zoom', zoom: Number.NaN }).windowSize()).toBe(
      20
    );
    expect(createStabilizer({ smoothingPercent: 100, mode: 'adjust-for-zoom', zoom: Infinity }).windowSize()).toBe(20);
  });

  it('propagates non-finite coordinates through the running mean', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 100, intervalMs: 1000 });
    stabilizer.push({ x: 0, y: 0 }, 0);
    stabilizer.push({ x: Number.NaN, y: Infinity }, 1);
    expect(stabilizer.tick(1)).toEqual([{ x: Number.NaN, y: Infinity }]);
    expect(stabilizer.flush()).toEqual([{ x: Number.NaN, y: Infinity }]);
  });

  it.fails('sanitizes non-finite coordinates so NaN/Infinity do not contaminate output', () => {
    const stabilizer = createStabilizer({ smoothingPercent: 100, intervalMs: 1000 });
    stabilizer.push({ x: 0, y: 0 }, 0);
    stabilizer.push({ x: Number.NaN, y: Infinity }, 1);
    const out = stabilizer.tick(1);
    expect(out.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });
});

describe('createStabilizer clock samples (PEWORK-370)', () => {
  // Window of one sample (0 percent), so a dab is the newest sample, and a 10 ms interval.
  // The default clock here is UNUSABLE (NaN): a bad explicit time then has no fallback and must be ignored.
  const make = (now: () => number = () => Number.NaN) => createStabilizer({ intervalMs: 10, now });
  const P = (x: number): Point => ({ x, y: 0 });
  const BAD = [Number.NaN, Infinity, -Infinity];
  const grid = Array.from({ length: 40 }, (_, i) => 100 + i * 3); // 100, 103, ... 217
  const emittedAt = (s: ReturnType<typeof createStabilizer>, ticks: number[]) =>
    ticks.filter((t) => s.tick(t).length > 0);
  const anchored = () => {
    const ref = make();
    ref.push(P(1), 100);
    return ref;
  };

  it('control: the first tick after the first push emits at once, then once per interval, aligned to the clock', () => {
    const s = make();
    s.push(P(1), 100);
    expect(s.tick(100)).toEqual([P(1)]);
    expect(s.tick(105)).toEqual([]);
    s.push(P(2), 106);
    expect(s.tick(110)).toEqual([P(2)]);
  });

  it('emits at the push time even when subtracting the interval would round', () => {
    const s = createStabilizer({ intervalMs: 8.3, now: () => Number.NaN });
    s.push(P(1), 40.5);
    expect(s.tick(40)).toEqual([]);
    expect(s.tick(40.5)).toEqual([P(1)]);
    s.push(P(2), 42);
    expect(s.tick(48)).toEqual([]);
    expect(s.tick(49)).toEqual([P(2)]);
    expect(s.tick(49)).toEqual([]);
  });

  it.each([Infinity, -Infinity])('treats a clock that returns %s like an unusable clock, not as a timestamp', (bad) => {
    // Every other test here uses a NaN clock, so an accepted infinite clock reading went unnoticed.
    const s = make(() => bad);
    s.push(P(1));
    expect(s.tick()).toEqual([]);
    expect(s.tick(100)).toEqual([P(1)]);
    expect(s.tick(105)).toEqual([]);
    expect(s.tick(110)).toEqual([P(1)]);
  });

  it('keeps a finite but overflowing gap on the steady-state path to one dab, not a burst', () => {
    // The first tick re-anchors; the NEXT one has an elapsed time that overflows (1e308 - -1e308), which only the
    // steady-state elapsed guard handles.
    const s = make();
    s.push(P(1), -1e308);
    expect(s.tick(-1e308)).toEqual([P(1)]);
    expect(s.tick(1e308)).toEqual([P(1)]);
    expect(s.tick(1e308)).toEqual([]);
  });

  it('reset forgets that the first tick is still pending, so the next stroke starts like a fresh stabilizer', () => {
    const s = make();
    s.push(P(1), 100);
    s.reset();
    s.push(P(2), Number.NaN);
    expect(s.tick(200)).toEqual([P(2)]);
    expect(s.tick(203)).toEqual([]);
  });

  it('control: an irregular tick keeps the phase, one dab per tick, never a burst', () => {
    const s = make();
    s.push(P(1), 100);
    s.tick(100);
    expect(s.tick(137)).toHaveLength(1); // a 37 ms gap is one dab, and the cadence moves to 130
    expect(s.tick(139)).toEqual([]);
    expect(s.tick(140)).toHaveLength(1);
  });

  it('control: flush returns the last sample, and a flushed or reset stabilizer starts a fresh cadence', () => {
    const s = make();
    s.push(P(1), 100);
    s.push(P(2), 101);
    expect(s.flush()).toEqual([P(2)]);
    expect(s.tick(102)).toEqual([]); // nothing is buffered
    s.push(P(3), 500);
    expect(s.tick(500)).toEqual([P(3)]);
    s.reset();
    expect(s.tick(510)).toEqual([]);
  });

  it('control: an explicit finite time never consults the clock; an omitted one consults it exactly once', () => {
    let calls = 0;
    const s = make(() => {
      calls++;
      return 100;
    });
    s.push(P(1), 100);
    s.tick(100);
    expect(calls).toBe(0);
    s.push(P(2));
    expect(calls).toBe(1);
    s.tick();
    expect(calls).toBe(2);
  });

  it('control: extreme but finite times are real times and are not rejected', () => {
    const s = make();
    s.push(P(1), 0);
    expect(s.tick(Number.MAX_VALUE)).toHaveLength(1);
    expect(s.tick(Number.MAX_VALUE)).toEqual([]); // the cadence moved with it: no second dab at the same instant
  });

  it("defect: the card's probe (first push at NaN, then ticks 1, 2, 3) no longer emits the same sample every tick", () => {
    const s = make(); // the clock is unusable too
    s.push(P(7), Number.NaN);
    expect(s.tick(1)).toEqual([P(7)]);
    expect(s.tick(2)).toEqual([]);
    expect(s.tick(3)).toEqual([]);
    expect(s.tick(10)).toEqual([]);
    s.push(P(8), 11);
    expect(s.tick(11)).toEqual([P(8)]);
    expect(s.tick(20)).toEqual([]);
    expect(s.tick(21)).toEqual([P(8)]);
  });

  it('anchors on the first usable tick and keeps that phase across later pushes', () => {
    const s = make();
    s.push(P(1), Number.NaN);
    expect(s.tick(Number.NaN)).toEqual([]);
    expect(s.tick(0)).toEqual([P(1)]);
    s.push(P(2), 5);
    expect(s.tick(9)).toEqual([]);
    expect(s.tick(10)).toEqual([P(2)]);
  });

  it.each(BAD)(
    'defect: a first push at %s with an unusable clock does not anchor the cadence, and the dabs follow the interval',
    (bad) => {
      // +Infinity used to freeze the stabilizer for good (lastEmit became Infinity), NaN and -Infinity to flood it.
      const s = make();
      s.push(P(1), bad);
      const times = emittedAt(s, grid);
      expect(times).toEqual(emittedAt(anchored(), grid));
      expect(times.length).toBeGreaterThan(5);
      // Never more than one dab per interval boundary (the cadence is aligned, so two dabs can be under 10 ms apart).
      expect(times.length).toBeLessThanOrEqual(Math.floor((grid[grid.length - 1]! - grid[0]!) / 10) + 1);
    }
  );

  it.each(BAD)(
    'defect: a %s tick with an unusable clock is ignored: no dab, and the cadence and the next ordinary dab are unchanged',
    (bad) => {
      // NaN and +Infinity used to emit and then poison lastEmit, so every later tick emitted.
      const s = anchored();
      const ref = anchored();
      for (const t of grid) {
        expect(s.tick(bad), `bad tick before ${t}`).toEqual([]);
        expect(s.tick(t), `tick ${t}`).toEqual(ref.tick(t));
      }
    }
  );

  it.each(BAD)('defect: a %s time falls back to the clock, exactly like an omitted time', (bad) => {
    let clock = 1000;
    const s = make(() => clock);
    const ref = make();
    s.push(P(1), bad); // anchors at the clock, 1000
    ref.push(P(1), 1000);
    for (let step = 0; step < 30; step++) {
      clock += 4;
      expect(s.tick(bad), `step ${step}`).toEqual(ref.tick(clock));
    }
  });

  it.each(BAD)('control: a bad time on a later push never moves the cadence (only the first push reads it)', (bad) => {
    const s = anchored();
    const ref = anchored();
    for (const t of grid) {
      s.push(P(t), bad);
      ref.push(P(t), t);
      expect(s.tick(t), `tick ${t}`).toEqual(ref.tick(t));
    }
  });

  it('defect: finite times whose difference overflows are one long gap (one dab, re-anchored), not a poisoned cadence', () => {
    // t - lastEmit is Infinity here, and Infinity % interval is NaN: lastEmit became NaN and every later tick emitted.
    const s = make();
    s.push(P(1), -1e308);
    s.push(P(2), 0);
    expect(s.tick(1e308)).toEqual([P(2)]);
    expect(s.tick(1e308)).toEqual([]); // the same instant is not a second dab
    expect(s.tick(Number.MAX_VALUE)).toHaveLength(1);
    expect(s.tick(Number.MAX_VALUE)).toEqual([]);
  });

  it('defect: an interval so large that the anchor itself overflows does not poison the cadence either', () => {
    const s = createStabilizer({ intervalMs: 1e308, now: () => Number.NaN });
    s.push(P(1), -Number.MAX_VALUE); // -MAX_VALUE - 1e308 is -Infinity
    expect(s.tick(5)).toEqual([P(1)]);
    expect(s.tick(5)).toEqual([]);
  });

  it('flush and reset after bad samples carry no poison into the next stroke', () => {
    const s = make();
    s.push(P(1), Number.NaN);
    s.push(P(2), Infinity);
    expect(s.flush()).toEqual([P(2)]);
    s.push(P(3), 200);
    expect(s.tick(200)).toEqual([P(3)]);
    expect(s.tick(205)).toEqual([]);
    expect(s.tick(210)).toEqual([P(3)]);
    s.push(P(4), Number.NaN);
    s.reset();
    s.push(P(5), 300);
    expect(s.tick(300)).toEqual([P(5)]);
    expect(s.tick(303)).toEqual([]);
  });

  it('a clock that is unusable only some of the time never wedges the stabilizer', () => {
    let clock: number = Number.NaN;
    const s = make(() => clock);
    s.push(P(1)); // NaN from the clock: the cadence is not anchored
    expect(s.tick()).toEqual([]);
    clock = 50;
    expect(s.tick()).toHaveLength(1); // the first usable tick
    clock = 53;
    expect(s.tick()).toEqual([]);
    clock = 60;
    expect(s.tick()).toHaveLength(1);
  });
});

describe('createExponentialSmoother', () => {
  const flatTau = { smoothingPercent: 50, tauMinMs: 100, tauMaxMs: 100 };

  it('places tau at tauMax at 0% and tauMin at 100%', () => {
    expect(createExponentialSmoother({ smoothingPercent: 0, tauMinMs: 4, tauMaxMs: 150 }).tau()).toBe(150);
    expect(createExponentialSmoother({ smoothingPercent: 100, tauMinMs: 4, tauMaxMs: 150 }).tau()).toBe(4);
    expect(createExponentialSmoother({ smoothingPercent: 50, tauMinMs: 4, tauMaxMs: 150 }).tau()).toBe(77);
  });

  it('steps to the analytic one-pole value 100*(1-exp(-dt/tau))', () => {
    const smoother = createExponentialSmoother(flatTau);

    smoother.step({ x: 0, y: 0 }, 0);

    expect(smoother.step({ x: 100, y: 0 }, 1000).x).toBeCloseTo(99.99546000702375, 10);
  });

  it('is framerate independent: one step of 1000ms equals 60 steps of 16.67ms', () => {
    const single = createExponentialSmoother(flatTau);
    single.step({ x: 0, y: 0 }, 0);
    const oneCall = single.step({ x: 100, y: 0 }, 1000);

    const many = createExponentialSmoother(flatTau);
    many.step({ x: 0, y: 0 }, 0);
    let partitioned = many.step({ x: 100, y: 0 }, 1000 / 60);
    for (let i = 1; i < 60; i++) partitioned = many.step({ x: 100, y: 0 }, 1000 / 60);

    expect(partitioned.x).toBeCloseTo(oneCall.x, 10);
    expect(partitioned.x).toBeCloseTo(99.99546000702375, 9);
  });

  it('holds position through a zero or negative dt and seeds from the first target', () => {
    const smoother = createExponentialSmoother(flatTau);

    expect(smoother.current()).toBeNull();
    expect(smoother.step({ x: 3, y: 4 }, 0)).toEqual({ x: 3, y: 4 });
    expect(smoother.current()).toEqual({ x: 3, y: 4 });
    expect(smoother.step({ x: 100, y: 0 }, 0)).toEqual({ x: 3, y: 4 });
    expect(smoother.step({ x: 100, y: 0 }, -5)).toEqual({ x: 3, y: 4 });

    smoother.reset();
    expect(smoother.current()).toBeNull();
  });

  it('seeds and holds through non-finite targets without throwing', () => {
    const smoother = createExponentialSmoother({ smoothingPercent: 50 });
    expect(smoother.step({ x: Number.NaN, y: Infinity }, 0)).toEqual({ x: Number.NaN, y: Infinity });
    expect(smoother.current()).toEqual({ x: Number.NaN, y: Infinity });
  });

  it.fails('rejects non-finite target coordinates so they cannot seed or contaminate state', () => {
    const smoother = createExponentialSmoother({ smoothingPercent: 50 });
    smoother.step({ x: 0, y: 0 }, 0);
    const contaminated = smoother.step({ x: Number.NaN, y: Infinity }, 100);
    expect(Number.isFinite(contaminated.x)).toBe(true);
    expect(Number.isFinite(contaminated.y)).toBe(true);
  });
});

describe('coalescedPoints', () => {
  it('expands a pointer event into its coalesced points and drops the outer event', () => {
    const event = {
      clientX: 30,
      clientY: 40,
      getCoalescedEvents: () => [
        { clientX: 10, clientY: 11 },
        { clientX: 20, clientY: 22 },
        { clientX: 30, clientY: 40 },
      ],
    };

    expect(coalescedPoints(event)).toEqual([
      { x: 10, y: 11 },
      { x: 20, y: 22 },
      { x: 30, y: 40 },
    ]);
  });

  it('falls back to the single event when getCoalescedEvents is absent', () => {
    expect(coalescedPoints({ clientX: 7, clientY: 9 })).toEqual([{ x: 7, y: 9 }]);
    expect(coalescedPoints({ clientX: 7, clientY: 9, getCoalescedEvents: undefined })).toEqual([{ x: 7, y: 9 }]);
  });

  it('falls back to the single event when the coalesced list is empty', () => {
    expect(coalescedPoints({ clientX: 1, clientY: 2, getCoalescedEvents: () => [] })).toEqual([{ x: 1, y: 2 }]);
  });

  it('returns a single finite point from a bare event', () => {
    expect(coalescedPoints({ clientX: 5, clientY: -8 })).toEqual([{ x: 5, y: -8 }]);
  });

  it('carries through non-finite coordinates from the fallback event', () => {
    expect(coalescedPoints({ clientX: Number.NaN, clientY: Infinity })).toEqual([{ x: Number.NaN, y: Infinity }]);
    expect(coalescedPoints({ clientX: Infinity, clientY: -Infinity })).toEqual([{ x: Infinity, y: -Infinity }]);
  });

  it.fails('drops coalesced points whose coordinates are non-finite', () => {
    expect(
      coalescedPoints({
        clientX: 1,
        clientY: 2,
        getCoalescedEvents: () => [
          { clientX: Number.NaN, clientY: 5 },
          { clientX: 3, clientY: 4 },
        ],
      })
    ).toEqual([{ x: 3, y: 4 }]);
  });
});
