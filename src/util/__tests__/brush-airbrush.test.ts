import { describe, expect, it } from 'vitest';
import { AIRBRUSH_INTERVAL_MS, AIRBRUSH_MAX_DABS_PER_FRAME, createAirbrushEmitter } from '../brush-airbrush.ts';

describe('createAirbrushEmitter', () => {
  it('emits floor(debt / D) dabs and carries the float remainder', () => {
    const emitter = createAirbrushEmitter({ intervalMs: 8, maxDabsPerFrame: 8 });

    expect(emitter.accumulate(8)).toBe(1);
    expect(emitter.debt()).toBe(0);

    expect(emitter.accumulate(4)).toBe(0);
    expect(emitter.debt()).toBe(4);

    expect(emitter.accumulate(4)).toBe(1);
    expect(emitter.debt()).toBe(0);
  });

  it('emits 120 dabs for 1000ms at the spec interval of 8.3ms, and at most the cap of 8 by default', () => {
    const uncapped = createAirbrushEmitter({ maxDabsPerFrame: 500 });
    expect(uncapped.accumulate(1000)).toBe(120);
    expect(uncapped.debt()).toBeCloseTo(1000 - 120 * 8.3, 9);

    const capped = createAirbrushEmitter();
    expect(capped.accumulate(1000)).toBe(AIRBRUSH_MAX_DABS_PER_FRAME);
    expect(capped.accumulate(1000)).toBe(AIRBRUSH_MAX_DABS_PER_FRAME);
  });

  it('caps a backgrounded-tab return at 8 dabs instead of flooding 1204', () => {
    const emitter = createAirbrushEmitter({ intervalMs: 8.3 });

    expect(emitter.accumulate(10_000)).toBe(8);
    expect(emitter.debt()).toBeCloseTo(6.8, 6);
    expect(emitter.debt()).toBeLessThan(8.3);

    let drained = 0;
    for (let frame = 0; frame < 600; frame++) drained += emitter.accumulate(0);
    expect(drained).toBe(0);
    expect(emitter.debt()).toBeCloseTo(6.8, 6);
  });

  it('emits zero dabs for zero, negative and non-finite dt', () => {
    const emitter = createAirbrushEmitter({ intervalMs: 8 });

    for (let frame = 0; frame < 600; frame++) expect(emitter.accumulate(0)).toBe(0);
    expect(emitter.accumulate(-16)).toBe(0);
    expect(emitter.accumulate(Number.NaN)).toBe(0);
    expect(emitter.debt()).toBe(0);
  });

  it('reproduces the spec build-up law 1-(1-f*c)^(t/D) after t at flow f and coverage c', () => {
    const intervalMs = 8;
    const flow = 0.3;
    const coverage = 0.5;
    const elapsed = 48;
    const emitter = createAirbrushEmitter({ intervalMs });

    let dabs = 0;
    for (let frame = 0; frame < elapsed; frame++) dabs += emitter.accumulate(1);

    expect(dabs).toBe(6);
    expect(1 - Math.pow(1 - flow * coverage, elapsed / intervalMs)).toBeCloseTo(0.622850484375, 12);
    expect(1 - Math.pow(1 - flow * coverage, dabs)).toBeCloseTo(0.622850484375, 12);
  });

  it('is framerate independent: the same 48ms emits 6 dabs at every step size', () => {
    const runEmitter = (stepMs: number) => {
      const emitter = createAirbrushEmitter({ intervalMs: 8 });
      let dabs = 0;
      for (let elapsed = 0; elapsed < 48; elapsed += stepMs) dabs += emitter.accumulate(stepMs);
      return { dabs, debt: emitter.debt() };
    };

    expect(runEmitter(1).dabs).toBe(6);
    expect(runEmitter(2).dabs).toBe(6);
    expect(runEmitter(4).dabs).toBe(6);
    expect(runEmitter(8).dabs).toBe(6);
    expect(runEmitter(48).dabs).toBe(6);
    expect(runEmitter(1).debt).toBe(0);
  });

  it('drops the accumulated debt on reset', () => {
    const emitter = createAirbrushEmitter({ intervalMs: 8 });

    expect(emitter.accumulate(4)).toBe(0);
    expect(emitter.debt()).toBe(4);

    emitter.reset();

    expect(emitter.debt()).toBe(0);
    expect(emitter.accumulate(4)).toBe(0);
    expect(emitter.accumulate(4)).toBe(1);
  });

  describe('edge cases', () => {
    it('falls back to the default interval for non-finite intervalMs', () => {
      for (const intervalMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const emitter = createAirbrushEmitter({ intervalMs });
        expect(emitter.accumulate(AIRBRUSH_INTERVAL_MS)).toBe(1);
        expect(emitter.debt()).toBeCloseTo(0, 9);
      }
    });

    it('falls back to the default interval for non-positive intervalMs', () => {
      for (const intervalMs of [0, -0, -8.3]) {
        const emitter = createAirbrushEmitter({ intervalMs });
        expect(emitter.accumulate(AIRBRUSH_INTERVAL_MS)).toBe(1);
        expect(emitter.debt()).toBeCloseTo(0, 9);
      }
    });

    it('silently zeroes the cap for non-finite maxDabsPerFrame', () => {
      for (const maxDabsPerFrame of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const emitter = createAirbrushEmitter({ maxDabsPerFrame });
        expect(emitter.accumulate(1000)).toBe(0);
      }
    });

    it('silently zeroes the cap for non-positive or sub-unit maxDabsPerFrame', () => {
      for (const maxDabsPerFrame of [0, -0, -1, 0.5, 0.9]) {
        const emitter = createAirbrushEmitter({ intervalMs: 8, maxDabsPerFrame });
        expect(emitter.accumulate(8)).toBe(0);
      }
    });

    it('honours a cap of exactly 1', () => {
      const emitter = createAirbrushEmitter({ intervalMs: 8, maxDabsPerFrame: 1 });
      expect(emitter.accumulate(48)).toBe(1);
      expect(emitter.debt()).toBe(0);
    });

    it('floors fractional maxDabsPerFrame to an integer cap', () => {
      expect(createAirbrushEmitter({ intervalMs: 8, maxDabsPerFrame: 2.9 }).accumulate(48)).toBe(2);
      expect(createAirbrushEmitter({ intervalMs: 8, maxDabsPerFrame: 3.1 }).accumulate(48)).toBe(3);
    });

    it('emits zero dabs and leaves debt at zero for non-finite dt', () => {
      const emitter = createAirbrushEmitter({ intervalMs: 8 });
      for (const dt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(emitter.accumulate(dt)).toBe(0);
        expect(emitter.debt()).toBe(0);
      }
    });

    it('recovers to a clean state after non-finite dt', () => {
      const emitter = createAirbrushEmitter({ intervalMs: 8 });
      expect(emitter.accumulate(Number.NaN)).toBe(0);
      expect(emitter.accumulate(Number.POSITIVE_INFINITY)).toBe(0);
      expect(emitter.accumulate(8)).toBe(1);
      expect(emitter.debt()).toBe(0);
    });

    it('holds debt below the interval and emits once it crosses', () => {
      const emitter = createAirbrushEmitter({ intervalMs: 8 });
      expect(emitter.accumulate(7)).toBe(0);
      expect(emitter.debt()).toBe(7);
      expect(emitter.accumulate(1)).toBe(1);
      expect(emitter.debt()).toBe(0);
    });

    it('uses the spec default interval and cap when options omit both', () => {
      const emitter = createAirbrushEmitter();
      expect(emitter.accumulate(AIRBRUSH_INTERVAL_MS)).toBe(1);
      expect(emitter.debt()).toBeCloseTo(0, 9);
    });

    describe('tripwires', () => {
      it.fails('treats Infinity maxDabsPerFrame as unlimited rather than zero', () => {
        const emitter = createAirbrushEmitter({ maxDabsPerFrame: Number.POSITIVE_INFINITY });
        expect(emitter.accumulate(1000)).toBe(120);
      });

      it.fails('preserves debt when maxDabsPerFrame collapses the cap to zero', () => {
        const emitter = createAirbrushEmitter({ intervalMs: 8, maxDabsPerFrame: 0 });
        expect(emitter.accumulate(8)).toBe(0);
        expect(emitter.debt()).toBe(8);
      });
    });
  });
});

describe('createAirbrushEmitter debt stays finite (PEWORK-371)', () => {
  it('does not carry a negative rounding residue into the next interval', () => {
    const emitter = createAirbrushEmitter({ intervalMs: 0.1 });
    expect(emitter.accumulate(1.7)).toBe(8);
    expect(emitter.debt()).toBe(0);
    expect(emitter.accumulate(0.1)).toBe(1);
    expect(emitter.debt()).toBe(0);
  });
  const CAP = AIRBRUSH_MAX_DABS_PER_FRAME;
  /** The effective interval the emitter derives from an option (the same rule as the module). */
  const effective = (intervalMs: number) =>
    Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : AIRBRUSH_INTERVAL_MS;
  const sound = (emitter: ReturnType<typeof createAirbrushEmitter>, interval: number, label: string) => {
    const debt = emitter.debt();
    expect(Number.isFinite(debt), `${label}: debt ${debt}`).toBe(true);
    expect(debt, label).toBeGreaterThanOrEqual(0);
    expect(debt, label).toBeLessThan(interval);
  };

  /** The algorithm as it was before this change, verbatim, as the reference for valid input. */
  const legacy = (intervalMs: number, cap: number) => {
    let debtMs = 0;
    return {
      accumulate(dt: number) {
        if (!Number.isFinite(dt) || dt <= 0) return 0;
        debtMs += dt;
        const whole = Math.floor(debtMs / intervalMs);
        if (whole <= 0) return 0;
        debtMs -= whole * intervalMs;
        return Math.min(whole, cap);
      },
      debt: () => debtMs,
    };
  };

  it('control: the spec cadence is unchanged, bit for bit, against the old algorithm over thousands of valid steps', () => {
    let seed = 12345;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (const interval of [AIRBRUSH_INTERVAL_MS, 0.01, 1, 7.77, 16.6, 33.3, 1000, 12345.678]) {
      const now = createAirbrushEmitter({ intervalMs: interval });
      const old = legacy(interval, CAP);
      for (let i = 0; i < 4000; i++) {
        const dt = [0, next() * 2, next() * 40, next() * 500, next() * 5000, -1, Number.NaN][Math.floor(next() * 7)]!;
        expect(now.accumulate(dt), `interval ${interval} step ${i}`).toBe(old.accumulate(dt));
        expect(
          Object.is(now.debt(), old.debt()),
          `interval ${interval} step ${i} debt ${now.debt()} vs ${old.debt()}`
        ).toBe(true);
      }
    }
  });

  it("defect: the card's probe: interval Number.MIN_VALUE emitted 8, stored -Infinity debt and then never emitted again", () => {
    const emitter = createAirbrushEmitter({ intervalMs: Number.MIN_VALUE });
    expect(emitter.accumulate(1)).toBe(CAP);
    sound(emitter, Number.MIN_VALUE, 'after the first update');
    for (let i = 0; i < 50; i++) {
      expect(emitter.accumulate(1), `update ${i}`).toBe(CAP);
      sound(emitter, Number.MIN_VALUE, `update ${i}`);
    }
  });

  it.each([Number.MIN_VALUE, 1e-320, 1e-310, 1e-300, 1e-200, 1e-100])(
    'defect: a tiny finite interval (%s) keeps emitting the cap with a sound debt for every elapsed time',
    (interval) => {
      const emitter = createAirbrushEmitter({ intervalMs: interval });
      for (const dt of [1e-3, 1, 8.3, 16.6, 1e6, 1e300, Number.MAX_VALUE]) {
        expect(emitter.accumulate(dt), `dt ${dt}`).toBe(CAP);
        sound(emitter, interval, `interval ${interval} dt ${dt}`);
      }
    }
  );

  it('when the subtraction cannot leave less than one interval, the leftover is the exact remainder, not a reset to zero', () => {
    // Each of these takes the remainder path (rest is out of range or Infinity). The exact remainder is carried:
    // deterministic, a fraction of one interval, so the next updates still add to it.
    for (const [interval, dt] of [
      [1e-300, 1],
      [1e-310, 5],
      [1e-320, 1],
    ] as const) {
      const emitter = createAirbrushEmitter({ intervalMs: interval });
      emitter.accumulate(dt);
      expect(emitter.debt(), `${interval} / ${dt}`).toBe(dt % interval);
      expect(emitter.debt()).toBeGreaterThan(0);
      expect(emitter.debt()).toBeLessThan(interval);
    }
  });

  it('carries the exact remainder when the subtraction undershoots by more than one interval (lower bound of the sane range)', () => {
    // 1.07e-300 is so small that `total - whole * interval` lands below -interval; the remainder, not zero, is kept.
    const interval = 1.0701306462614474e-300;
    const dt = 255.17758738956303;
    const emitter = createAirbrushEmitter({ intervalMs: interval });
    expect(emitter.accumulate(dt)).toBe(8);
    expect(emitter.debt()).toBe(dt % interval);
    expect(emitter.debt()).toBeGreaterThan(0);
  });

  it('clamps a negative rounding residue at the spec cadence: 58.1 ms at 8.3 ms is 7 dabs and no debt, so the next 8.3 ms dabs once', () => {
    const emitter = createAirbrushEmitter({ intervalMs: 8.3, maxDabsPerFrame: 50 });
    expect(emitter.accumulate(58.1)).toBe(7);
    expect(emitter.debt()).toBe(0);
    expect(emitter.accumulate(8.3)).toBe(1);
  });

  it('defect: a huge finite interval whose debt would overflow to Infinity (then NaN) is one dab, not a poisoned emitter', () => {
    const interval = 1.7e308;
    const emitter = createAirbrushEmitter({ intervalMs: interval });
    expect(emitter.accumulate(1e308)).toBe(0);
    expect(emitter.debt()).toBe(1e308);
    expect(emitter.accumulate(1e308)).toBe(1); // 2e308 of waiting is one interval, however it cannot be represented
    sound(emitter, interval, 'after the overflowing update');
    expect(emitter.accumulate(1.7e308)).toBe(1);
    sound(emitter, interval, 'next update');
  });

  it('control: extreme elapsed times (a backgrounded tab) emit the cap and leave the next valid ticks exactly as on a fresh emitter', () => {
    for (const huge of [1e6, 1e12, 1e300, Number.MAX_VALUE]) {
      const emitter = createAirbrushEmitter();
      const fresh = createAirbrushEmitter();
      expect(emitter.accumulate(huge), `${huge}`).toBe(CAP);
      sound(emitter, AIRBRUSH_INTERVAL_MS, `${huge}`);
      emitter.reset(); // a stroke starts again after the pause
      for (const dt of [4, 4.3, 16.6, 8.3, 100])
        expect(emitter.accumulate(dt), `${huge} then ${dt}`).toBe(fresh.accumulate(dt));
      expect(Object.is(emitter.debt(), fresh.debt())).toBe(true);
    }
  });

  it('control: without a reset, the debt after a huge pause is a fraction of one interval and the cadence continues', () => {
    const emitter = createAirbrushEmitter();
    emitter.accumulate(1e12);
    const carried = emitter.debt();
    expect(carried).toBeGreaterThanOrEqual(0);
    expect(carried).toBeLessThan(AIRBRUSH_INTERVAL_MS);
    expect(emitter.accumulate(AIRBRUSH_INTERVAL_MS)).toBeGreaterThanOrEqual(1);
  });

  it('whatever the interval, cap and elapsed times (hostile mixes), a result is an integer in 0..cap and the debt is always sound', () => {
    const intervals = [
      AIRBRUSH_INTERVAL_MS,
      1,
      0.001,
      1e-320,
      Number.MIN_VALUE,
      1e-100,
      1e100,
      1e308,
      1.7e308,
      Number.MAX_VALUE,
      Infinity,
      Number.NaN,
      0,
      -5,
    ];
    const caps = [8, 1, 100, 0, 3.7, Number.NaN];
    const dts = [Number.NaN, Infinity, -Infinity, 0, -1, 1e-320, 1e-5, 1, 8.3, 16.6, 1e6, 1e300, Number.MAX_VALUE];
    let seed = 987;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (const intervalMs of intervals) {
      for (const maxDabsPerFrame of caps) {
        const emitter = createAirbrushEmitter({ intervalMs, maxDabsPerFrame });
        const interval = effective(intervalMs);
        const cap = Number.isFinite(maxDabsPerFrame) && maxDabsPerFrame > 0 ? Math.floor(maxDabsPerFrame) : 0;
        for (let i = 0; i < 60; i++) {
          const dt = dts[Math.floor(next() * dts.length)]!;
          const dabs = emitter.accumulate(dt);
          const label = `interval ${intervalMs} cap ${maxDabsPerFrame} step ${i} dt ${dt} -> ${dabs}`;
          expect(Number.isInteger(dabs), label).toBe(true);
          expect(dabs, label).toBeGreaterThanOrEqual(0);
          expect(dabs, label).toBeLessThanOrEqual(cap);
          sound(emitter, interval, label);
        }
        emitter.reset();
        expect(emitter.debt()).toBe(0);
      }
    }
  });

  it('a poisoned-looking emitter recovers with reset exactly as before (control)', () => {
    const emitter = createAirbrushEmitter({ intervalMs: 8 });
    emitter.accumulate(5);
    emitter.reset();
    expect(emitter.debt()).toBe(0);
    expect(emitter.accumulate(8)).toBe(1);
  });
});
