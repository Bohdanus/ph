import { describe, expect, it } from 'vitest';

import {
  LedgerError,
  MAX_LEDGER_METADATA_UNITS,
  MAX_LEDGER_BYTES,
  Reservation,
  WorkspaceMemoryLedger,
  checkedAdd,
  checkedBytes,
  checkedMul,
  describeValue,
  rgba8Bytes,
  type HolderCapability,
  type LedgerErrorCode,
  type LedgerSnapshot,
} from '../architecture-workspace-memory-ledger.ts';

/** The code of the `LedgerError` `run` throws, or `no-error`; anything else thrown is a test failure. */
const codeOf = (run: () => unknown): LedgerErrorCode | 'no-error' => {
  try {
    run();
    return 'no-error';
  } catch (error) {
    if (error instanceof LedgerError) return error.code;
    throw error;
  }
};

const committed = (s: LedgerSnapshot) => s.liveBytes + s.unmaterializedBytes + s.headroomBytes;

describe('checked arithmetic', () => {
  it('sizes an RGBA8 raster exactly, at both ends of the safe range', () => {
    expect(rgba8Bytes(1, 1)).toBe(4);
    expect(rgba8Bytes(6000, 4000)).toBe(96_000_000);
    // The largest height a 1-pixel-wide raster can have before the BYTES leave the safe range.
    const maxHeight = Math.floor(MAX_LEDGER_BYTES / 4);
    expect(rgba8Bytes(1, maxHeight)).toBe(maxHeight * 4);
    expect(codeOf(() => rgba8Bytes(1, maxHeight + 1))).toBe('overflow');
  });

  it('refuses a product that is safe as pixels but not as bytes (2^26 x 2^26 is 2^52 pixels, 2^54 bytes)', () => {
    expect(Number.isSafeInteger(2 ** 26 * 2 ** 26)).toBe(true);
    expect(codeOf(() => rgba8Bytes(2 ** 26, 2 ** 26))).toBe('overflow');
    // and one whose pixel count already overflows
    expect(codeOf(() => rgba8Bytes(2 ** 27, 2 ** 27))).toBe('overflow');
    expect(codeOf(() => rgba8Bytes(94_906_267, 94_906_267))).toBe('overflow');
  });

  it.each([
    ['zero width', 0, 5],
    ['zero height', 5, 0],
    ['negative width', -1, 5],
    ['fractional height', 5, 1.5],
    ['NaN', Number.NaN, 5],
    ['Infinity', 5, Number.POSITIVE_INFINITY],
    ['an unsafe integer', 2 ** 53, 1],
  ])('refuses %s as an invalid size', (_label, width, height) => {
    expect(codeOf(() => rgba8Bytes(width, height))).toBe('invalid-size');
  });

  it('adds and multiplies exactly or says overflow', () => {
    expect(checkedAdd(MAX_LEDGER_BYTES - 1, 1)).toBe(MAX_LEDGER_BYTES);
    expect(codeOf(() => checkedAdd(MAX_LEDGER_BYTES, 1))).toBe('overflow');
    expect(checkedMul(94_906_265, 94_906_265)).toBe(94_906_265 * 94_906_265);
    expect(codeOf(() => checkedMul(94_906_267, 94_906_267))).toBe('overflow');
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '10', null, undefined])(
    'refuses %s as a byte count',
    (value) => {
      expect(codeOf(() => checkedBytes(value))).toBe('invalid-size');
    }
  );
});

describe('a value with no string form is still a refusal, not a TypeError', () => {
  const noPrototype = Object.create(null) as unknown;
  const hostileToString = {
    toString() {
      throw new Error('no string form');
    },
  };

  it('describeValue is String(value) where that works and a fixed phrase where it throws', () => {
    expect(describeValue(5)).toBe('5');
    expect(describeValue(undefined)).toBe('undefined');
    expect(describeValue(Symbol('s'))).toBe('Symbol(s)');
    expect(describeValue(noPrototype)).toBe('[object with no string form]');
    expect(describeValue(hostileToString)).toBe('[object with no string form]');
  });

  it.each([
    ['an object with no prototype', noPrototype],
    ['an object whose toString throws', hostileToString],
  ])('%s is invalid-size at every size check and invalid-budget at the constructor', (_label, value) => {
    expect(codeOf(() => checkedBytes(value))).toBe('invalid-size');
    expect(codeOf(() => rgba8Bytes(value as number, 5))).toBe('invalid-size');
    expect(codeOf(() => rgba8Bytes(5, value as number))).toBe('invalid-size');
    expect(codeOf(() => new WorkspaceMemoryLedger(value as number))).toBe('invalid-budget');
  });
});

describe('the budget', () => {
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '100', undefined])(
    'refuses %s as a budget, and constructs nothing',
    (budget) => {
      expect(codeOf(() => new WorkspaceMemoryLedger(budget as number))).toBe('invalid-budget');
    }
  );

  it('admits exactly up to the budget and refuses one byte over, with the numbers', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.reserve(600);
    ledger.reserve(400);
    expect(ledger.snapshot().availableBytes).toBe(0);
    let thrown: unknown;
    try {
      ledger.reserve(1);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LedgerError);
    expect(thrown).toMatchObject({ code: 'over-budget', needed: 1, available: 0 });
  });

  it('a zero budget refuses every byte and still grants an empty reservation', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    expect(codeOf(() => ledger.reserve(1))).toBe('over-budget');
    expect(codeOf(() => ledger.reserve(0))).toBe('no-error');
  });

  it('a refusal changes nothing', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.adopt('existing', 300);
    ledger.reserve(200, 100);
    const before = ledger.snapshot();
    expect(codeOf(() => ledger.reserve(401))).toBe('over-budget');
    expect(codeOf(() => ledger.reserve(1, 400))).toBe('over-budget');
    expect(codeOf(() => ledger.adopt('another', 401))).toBe('over-budget');
    expect(ledger.snapshot()).toEqual(before);
  });

  it('near the top of the safe range, an over-large request is a refusal and not a wrapped number', () => {
    const ledger = new WorkspaceMemoryLedger(MAX_LEDGER_BYTES);
    ledger.reserve(MAX_LEDGER_BYTES - 10);
    expect(codeOf(() => ledger.reserve(11))).toBe('over-budget');
    expect(codeOf(() => ledger.reserve(10))).toBe('no-error');
    const fresh = new WorkspaceMemoryLedger(MAX_LEDGER_BYTES);
    // final + peak extra is 2^54 - 2: not a safe integer, so it must be refused rather than compared.
    expect(codeOf(() => fresh.reserve(MAX_LEDGER_BYTES, MAX_LEDGER_BYTES))).toBe('over-budget');
    expect(fresh.snapshot().availableBytes).toBe(MAX_LEDGER_BYTES);
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53])('refuses %s as a reservation size', (bytes) => {
    const ledger = new WorkspaceMemoryLedger(1000);
    expect(codeOf(() => ledger.reserve(bytes))).toBe('invalid-size');
    expect(codeOf(() => ledger.reserve(1, bytes))).toBe('invalid-size');
    expect(ledger.snapshot().availableBytes).toBe(1000);
  });
});

describe('peak headroom', () => {
  it('reserves the peak up front, so a decode that fits when finished but not while running is refused', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    // 400 final + 700 peak extra needs 1100 at its peak, though only 400 stays.
    expect(codeOf(() => ledger.reserve(400, 700))).toBe('over-budget');
    const ok = ledger.reserve(400, 600);
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 400, headroomBytes: 600, availableBytes: 0 });
    ok.materialize('photo');
    // The headroom came back at materialization: only the final bytes remain.
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 400,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      availableBytes: 600,
    });
  });

  it('a shared materialization gives back its final bytes AND its headroom', () => {
    const ledger = new WorkspaceMemoryLedger(2000);
    ledger.adopt('photo', 400);
    const again = ledger.reserve(400, 500);
    expect(ledger.snapshot().availableBytes).toBe(2000 - 400 - 400 - 500);
    again.materialize('photo');
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: 400,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      availableBytes: 1600,
    });
  });
});

describe('tryReserve answers instead of throwing', () => {
  it('grants like reserve, and refuses over-budget and invalid-size requests (an over-large sum is over-budget, never overflow)', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const granted = ledger.tryReserve(60, 10);
    expect(granted.ok).toBe(true);
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 60, headroomBytes: 10, availableBytes: 30 });
    expect(ledger.tryReserve(25, 10)).toMatchObject({ ok: false, code: 'over-budget', needed: 35, available: 30 });
    for (const [bytes, extra, code] of [
      [-1, 0, 'invalid-size'],
      [1.5, 0, 'invalid-size'],
      [NaN, 0, 'invalid-size'],
      [5, -1, 'invalid-size'],
      [MAX_LEDGER_BYTES, MAX_LEDGER_BYTES, 'over-budget'],
    ] as const) {
      const refusal = ledger.tryReserve(bytes, extra);
      expect(refusal, `${bytes}+${extra}`).toMatchObject({ ok: false, code });
      // Only an over-budget refusal carries the numbers; an invalid size has none to report.
      expect('needed' in refusal, `${bytes}+${extra}`).toBe(code === 'over-budget');
      expect('available' in refusal, `${bytes}+${extra}`).toBe(code === 'over-budget');
    }
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 60, headroomBytes: 10, availableBytes: 30 });
    ledger.assertConsistent();
  });

  it('a granted reservation is a normal one: materialize, then release returns the bytes', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const result = ledger.tryReserve(40);
    if (!result.ok) throw new Error('expected a grant');
    const holder = result.reservation.materialize('bitmap');
    expect(ledger.snapshot().liveBytes).toBe(40);
    expect(holder.release()).toBe(true);
    expect(ledger.snapshot().availableBytes).toBe(100);
  });
});

describe('two simultaneous opens with room for one', () => {
  it('admits the first, refuses the second, and admits it once the first has failed', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const first = ledger.reserve(700, 100);
    expect(codeOf(() => ledger.reserve(700, 100))).toBe('over-budget');
    first.fail();
    expect(ledger.snapshot().availableBytes).toBe(1000);
    expect(codeOf(() => ledger.reserve(700, 100))).toBe('no-error');
  });

  it('keeps refusing the second after the first has materialized, until it is released', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const holder = ledger.reserve(700).materialize('a');
    expect(codeOf(() => ledger.reserve(700))).toBe('over-budget');
    expect(holder.release()).toBe(true);
    expect(codeOf(() => ledger.reserve(700))).toBe('no-error');
  });
});

describe('shared allocations are counted once', () => {
  it('two reservations materializing the same identity cost the memory once', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = ledger.reserve(300);
    const b = ledger.reserve(300);
    a.materialize('same-bitmap');
    b.materialize('same-bitmap');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 300, liveAllocations: 1, availableBytes: 700 });
  });

  it('keeps the bytes until the LAST holder lets go, and never goes negative', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const a = ledger.reserve(300).materialize('x');
    const b = ledger.reserve(300).materialize('x');
    const c = ledger.adopt('x', 300);
    b.release();
    a.release();
    expect(ledger.snapshot().liveBytes).toBe(300);
    c.release();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0, availableBytes: 1000 });
    expect(c.release()).toBe(false);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('refuses an identity that is live at a different size, and leaves the reservation pending', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.reserve(300).materialize('x');
    const other = ledger.reserve(200);
    const before = ledger.snapshot();
    expect(codeOf(() => other.materialize('x'))).toBe('size-mismatch');
    expect(other.state).toBe('pending');
    expect(ledger.snapshot()).toEqual(before);
    other.materialize('y'); // still usable under its own identity
    expect(ledger.snapshot().liveBytes).toBe(500);
  });

  it('shares an object identity as well as a string one', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const bitmap = {};
    ledger.reserve(300).materialize(bitmap);
    ledger.reserve(300).materialize(bitmap);
    ledger.reserve(300).materialize({}); // a different object is a different allocation
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 600, liveAllocations: 2 });
  });
});

describe('a failed decode', () => {
  it('gives every byte back at once and ends the reservation', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(400, 200);
    r.fail();
    expect(ledger.snapshot()).toMatchObject({
      unmaterializedBytes: 0,
      headroomBytes: 0,
      openReservations: 0,
      availableBytes: 1000,
    });
    expect(r.state).toBe('failed');
    expect(codeOf(() => r.materialize('late'))).toBe('settled');
    expect(codeOf(() => r.fail())).toBe('settled');
    expect(codeOf(() => r.cancel())).toBe('settled');
    expect(codeOf(() => r.drain())).toBe('not-cancelled');
    expect(ledger.snapshot().availableBytes).toBe(1000);
  });
});

describe('cancellation and drain', () => {
  it('retains the reservation until it is drained, so a new open cannot take its memory early', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(700, 100);
    r.cancel();
    expect(r.state).toBe('cancelled');
    expect(ledger.snapshot()).toMatchObject({
      unmaterializedBytes: 700,
      headroomBytes: 100,
      cancelledBytes: 800,
      availableBytes: 200,
    });
    expect(codeOf(() => ledger.reserve(700))).toBe('over-budget');
    r.drain();
    expect(r.state).toBe('drained');
    expect(ledger.snapshot()).toMatchObject({
      unmaterializedBytes: 0,
      headroomBytes: 0,
      cancelledBytes: 0,
      availableBytes: 1000,
    });
    expect(codeOf(() => ledger.reserve(700))).toBe('no-error');
  });

  it('a late completion after cancel is refused, changes nothing, and the drain still frees the bytes', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(500, 300);
    r.cancel();
    const before = ledger.snapshot();
    expect(codeOf(() => r.materialize('late-result'))).toBe('cancelled');
    expect(ledger.snapshot()).toEqual(before);
    expect(r.state).toBe('cancelled');
    r.drain();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, availableBytes: 1000, liveAllocations: 0 });
  });

  it('a cancelled decode that then fails ends the same way a drain does', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(500, 300);
    r.cancel();
    r.fail();
    expect(r.state).toBe('failed');
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 0, availableBytes: 1000, openReservations: 0 });
  });

  it('cancel and drain are idempotent, and cannot reach a reservation that already finished', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(100);
    r.cancel();
    r.cancel();
    expect(ledger.snapshot().cancelledBytes).toBe(100);
    r.drain();
    r.drain();
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 0, availableBytes: 1000 });

    const done = ledger.reserve(100);
    done.materialize('kept');
    expect(codeOf(() => done.cancel())).toBe('settled');
    expect(codeOf(() => done.drain())).toBe('not-cancelled');
    expect(ledger.snapshot().liveBytes).toBe(100);

    const pending = ledger.reserve(100);
    expect(codeOf(() => pending.drain())).toBe('not-cancelled');
    expect(ledger.snapshot().unmaterializedBytes).toBe(100);
  });
});

describe('existing sessions are unchanged by everything above', () => {
  it('a refused, failed, cancelled and drained open leaves an adopted session exactly as it was', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.adopt('session-a:layer-1', 300);
    ledger.adopt('session-a:layer-2', 200);
    const live = (s: LedgerSnapshot) => [s.liveBytes, s.liveAllocations];
    const before = live(ledger.snapshot());

    expect(codeOf(() => ledger.reserve(600))).toBe('over-budget');
    ledger.reserve(100).fail();
    const cancelled = ledger.reserve(100, 100);
    cancelled.cancel();
    cancelled.drain();

    expect(live(ledger.snapshot())).toEqual(before);
    expect(before).toEqual([500, 2]);
  });

  it('adopting is admitted against the budget and refused atomically when it does not fit', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.adopt('a', 900);
    expect(codeOf(() => ledger.adopt('b', 101))).toBe('over-budget');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 900, liveAllocations: 1 });
    expect(codeOf(() => ledger.adopt('a', 901))).toBe('size-mismatch');
    ledger.adopt('a', 900); // the same identity at the same size is a new holder and costs nothing
    expect(ledger.snapshot().liveBytes).toBe(900);
  });
});

describe('a reservation the ledger did not grant', () => {
  it('cannot drive the counters: a forged one, another ledger’s, and one already ended', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.reserve(100).materialize('kept');
    const before = ledger.snapshot();

    const forged = new Reservation(ledger, 400, 0);
    expect(codeOf(() => forged.materialize('forged'))).toBe('settled');
    expect(codeOf(() => forged.fail())).toBe('settled');
    expect(codeOf(() => forged.cancel())).toBe('settled');
    expect(ledger.snapshot()).toEqual(before);

    const other = new WorkspaceMemoryLedger(1000);
    const foreign = other.reserve(100);
    // `foreign` belongs to `other`, so it moves `other`'s counters and never this ledger's.
    foreign.materialize('theirs');
    expect(ledger.snapshot()).toEqual(before);
    expect(other.snapshot().liveBytes).toBe(100);
  });
});

/**
 * Run `action` with the FIRST call of `proto[method]` replaced by `replacement`, and put the original back afterwards.
 * The ledger keeps its facts in private fields, so the only way to make one of its own structures disagree with a
 * counter, or to make it hit a defect, is to make a built-in collection operation misbehave once. That simulates a
 * defect in the ledger (a store that did not happen) without any back door in the ledger itself.
 */
const withFirstCall = (
  proto: object,
  method: string,
  replacement: (this: unknown, original: (...args: unknown[]) => unknown, args: unknown[]) => unknown,
  action: () => void
): void => {
  const holder = proto as Record<string, (...args: unknown[]) => unknown>;
  const original = holder[method];
  let used = false;
  holder[method] = function (this: unknown, ...args: unknown[]) {
    if (used) return original.apply(this, args);
    used = true;
    return replacement.call(this, original, args);
  };
  try {
    action();
  } finally {
    holder[method] = original;
  }
  expect(used, `${method} was reached`).toBe(true);
};

/** A collection write or delete that silently does nothing (the first one only). */
const skipping = (result: unknown) =>
  function (this: unknown) {
    return result === 'this' ? this : result;
  };

describe('assertConsistent fires when a counter and the structure that owns the fact disagree', () => {
  const healthy = () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const existing = ledger.adopt('existing', 100);
    const open = ledger.reserve(200, 50);
    const cancelled = ledger.reserve(100, 25);
    cancelled.cancel();
    ledger.assertConsistent();
    return { ledger, open, cancelled, existing };
  };

  it('stays quiet on a healthy ledger in every state a reservation can be in', () => {
    const { ledger, open, cancelled, existing } = healthy();
    const decoded = open.materialize('decoded');
    ledger.assertConsistent();
    cancelled.drain();
    ledger.assertConsistent();
    decoded.release();
    existing.release();
    ledger.assertConsistent();
  });

  it('names a live counter that does not match the allocations', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    withFirstCall(Map.prototype, 'set', skipping('this'), () => ledger.adopt('x', 100));
    expect(() => ledger.assertConsistent()).toThrow(/live counter 100 != recomputed 0/);
  });

  it('names an unmaterialized counter that does not match the open reservations', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    withFirstCall(Map.prototype, 'set', skipping('this'), () => ledger.reserve(100, 50));
    expect(() => ledger.assertConsistent()).toThrow(/unmaterialized counter 100 != recomputed 0/);
  });

  it('names a headroom counter that does not match the open reservations', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    withFirstCall(Map.prototype, 'set', skipping('this'), () => ledger.reserve(0, 50));
    expect(() => ledger.assertConsistent()).toThrow(/headroom counter 50 != recomputed 0/);
  });

  it('names a cancelled counter that does not match the cancelled reservations', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(100, 50);
    withFirstCall(Set.prototype, 'add', skipping('this'), () => r.cancel());
    expect(() => ledger.assertConsistent()).toThrow(/cancelled counter 150 != recomputed 0/);
  });

  it('refuses a live allocation that has no holder left', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const held = ledger.adopt('x', 100);
    withFirstCall(Map.prototype, 'delete', skipping(false), () => held.release());
    expect(() => ledger.assertConsistent()).toThrow(/a live allocation has no holder/);
  });

  it('refuses a cancelled reservation that is no longer open', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const r = ledger.reserve(100, 50);
    r.cancel();
    withFirstCall(Set.prototype, 'delete', skipping(false), () => r.drain());
    expect(() => ledger.assertConsistent()).toThrow(/a cancelled reservation is not open/);
  });

  it('refuses a commitment above the budget, even when every counter matches its facts', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    // A second adopt runs between the first one's budget check and its commit, so both pass the check.
    withFirstCall(
      Map.prototype,
      'set',
      function (original, args) {
        ledger.adopt('nested', 100);
        return original.apply(this, args);
      },
      () => ledger.adopt('outer', 100)
    );
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 200, liveAllocations: 2 });
    expect(() => ledger.assertConsistent()).toThrow(/committed bytes exceed the budget/);
  });

  it('the budget cannot be rewritten or shadowed, and the snapshot always reports the constructor value', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.reserve(500);
    expect(Reflect.set(ledger, 'budgetBytes', 100)).toBe(false);
    expect(() => Object.defineProperty(ledger, 'budgetBytes', { value: Number.NaN })).toThrow(TypeError);
    expect(ledger.budgetBytes).toBe(1000);
    expect(ledger.snapshot()).toMatchObject({ budgetBytes: 1000, unmaterializedBytes: 500, availableBytes: 500 });
    ledger.assertConsistent();
    // Admission still uses the constructor value: one byte over is refused, the exact fit is granted, on both ways in.
    expect(codeOf(() => ledger.reserve(501))).toBe('over-budget');
    expect(codeOf(() => ledger.adopt('x', 501))).toBe('over-budget');
    ledger.reserve(500).fail();
    ledger.adopt('x', 500);
    expect(ledger.snapshot().availableBytes).toBe(0);
    ledger.assertConsistent();
  });

  it('a reservation cannot bypass the metadata cap on materialization', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    const pending = ledger.reserve(0);
    expect(ledger.snapshot().openReservations).toBe(1);
    pending.materialize('zero-byte');
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, liveAllocations: 1, liveBytes: 0 });
  });
});

describe('what the ledger promises about its edges', () => {
  it.each([-1, 1.5, Number.NaN, 2 ** 53, '5', null, undefined])(
    'adopt refuses %s as a size and changes nothing',
    (bytes) => {
      const ledger = new WorkspaceMemoryLedger(1000);
      ledger.adopt('kept', 10);
      const before = ledger.snapshot();
      expect(codeOf(() => ledger.adopt('x', bytes as number))).toBe('invalid-size');
      expect(ledger.snapshot()).toEqual(before);
      ledger.assertConsistent();
    }
  );

  it('tryReserve answers only for the ledger’s own refusals: a defect in the ledger still throws', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const defect = new RangeError('a store failed');
    withFirstCall(
      Map.prototype,
      'set',
      () => {
        throw defect;
      },
      () => expect(() => ledger.tryReserve(10)).toThrow(defect)
    );
  });

  it('a snapshot is frozen: writing to it throws and the ledger is not changed', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    ledger.adopt('x', 100);
    const snapshot = ledger.snapshot();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(() => {
      (snapshot as { liveBytes: number }).liveBytes = 0;
    }).toThrow(TypeError);
    expect(ledger.snapshot().liveBytes).toBe(100);
    expect(ledger.snapshot()).not.toBe(snapshot);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Seeded interleavings against an independent reference model.
 *
 * The model recomputes every figure from lists of reservations and allocations, never from a running
 * counter, and decides for each operation whether it must succeed and with which code. After every
 * operation the ledger's snapshot must equal the model's, so a counter that drifts, goes negative or
 * double counts a shared allocation is found at the step where it happens.
 * ---------------------------------------------------------------------------------------------- */

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type ModelReservation = {
  reservation: Reservation;
  final: number;
  extra: number;
  state: 'pending' | 'materialized' | 'failed' | 'cancelled' | 'drained';
};

class Model {
  readonly reservations: ModelReservation[] = [];
  readonly live = new Map<string, { bytes: number; holders: HolderCapability[] }>();
  readonly budget: number;
  constructor(budget: number) {
    this.budget = budget;
  }

  expected(): LedgerSnapshot {
    const open = this.reservations.filter((r) => r.state === 'pending' || r.state === 'cancelled');
    const live = [...this.live.values()].reduce((sum, a) => sum + a.bytes, 0);
    const unmaterialized = open.reduce((sum, r) => sum + r.final, 0);
    const headroom = open.reduce((sum, r) => sum + r.extra, 0);
    const cancelled = open.filter((r) => r.state === 'cancelled').reduce((sum, r) => sum + r.final + r.extra, 0);
    return {
      budgetBytes: this.budget,
      liveBytes: live,
      unmaterializedBytes: unmaterialized,
      headroomBytes: headroom,
      availableBytes: this.budget - (live + unmaterialized + headroom),
      cancelledBytes: cancelled,
      liveAllocations: this.live.size,
      openReservations: open.length,
    };
  }
}

const SIZES = [1000, 2000, 4000, 8000];

const interleave = (seed: number, steps: number): string[] => {
  const trace: string[] = [];
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const budget = 5000 + Math.floor(random() * 20_000);
  const ledger = new WorkspaceMemoryLedger(budget);
  const model = new Model(budget);

  for (let step = 0; step < steps; step++) {
    const before = ledger.snapshot();
    const op = pick([
      'reserve',
      'reserve',
      'materialize',
      'materialize',
      'cancel',
      'drain',
      'fail',
      'release',
      'adopt',
    ] as const);
    const label = `seed ${seed} step ${step} ${op}`;

    if (op === 'reserve') {
      const final = pick(SIZES);
      const extra = pick([0, 0, 500, 3000]);
      const fits = final + extra <= model.expected().availableBytes;
      if (fits) {
        const reservation = ledger.reserve(final, extra);
        model.reservations.push({ reservation, final, extra, state: 'pending' });
      } else {
        expect(
          codeOf(() => ledger.reserve(final, extra)),
          label
        ).toBe('over-budget');
        expect(ledger.snapshot(), label).toEqual(before);
      }
    } else if (op === 'adopt') {
      const bytes = pick(SIZES);
      const id = `adopted-${bytes}-${Math.floor(random() * 2)}`;
      const known = model.live.get(id);
      if (known) {
        if (known.bytes === bytes) {
          known.holders.push(ledger.adopt(id, bytes));
        } else {
          expect(
            codeOf(() => ledger.adopt(id, bytes)),
            label
          ).toBe('size-mismatch');
        }
      } else if (bytes <= model.expected().availableBytes) {
        model.live.set(id, { bytes, holders: [ledger.adopt(id, bytes)] });
      } else {
        expect(
          codeOf(() => ledger.adopt(id, bytes)),
          label
        ).toBe('over-budget');
      }
    } else if (op === 'release') {
      const id = pick([...model.live.keys(), 'never-existed']);
      const known = model.live.get(id);
      expect(Reflect.get(ledger, 'release'), label).toBeUndefined();
      if (!known) {
        expect(ledger.snapshot(), label).toEqual(before);
      } else {
        const [gone] = known.holders.splice(Math.floor(random() * known.holders.length), 1);
        expect(gone.release(), label).toBe(true);
        if (!known.holders.length) model.live.delete(id);
        expect(gone.release(), label).toBe(false);
      }
    } else if (model.reservations.length > 0) {
      const target = pick(model.reservations);
      const r = target.reservation;
      if (op === 'materialize') {
        // Usually an identity of the reservation's own size class, sometimes a deliberately wrong one.
        const klass = random() < 0.85 ? target.final : pick(SIZES);
        const id = `bitmap-${klass}-${Math.floor(random() * 3)}`;
        if (target.state === 'cancelled') {
          expect(
            codeOf(() => r.materialize(id)),
            label
          ).toBe('cancelled');
        } else if (target.state !== 'pending') {
          expect(
            codeOf(() => r.materialize(id)),
            label
          ).toBe('settled');
        } else {
          const known = model.live.get(id);
          if (known && known.bytes !== target.final) {
            expect(
              codeOf(() => r.materialize(id)),
              label
            ).toBe('size-mismatch');
          } else {
            const capability = r.materialize(id);
            target.state = 'materialized';
            if (known) known.holders.push(capability);
            else model.live.set(id, { bytes: target.final, holders: [capability] });
          }
        }
      } else if (op === 'cancel') {
        if (target.state === 'pending') {
          r.cancel();
          target.state = 'cancelled';
        } else if (target.state === 'cancelled') {
          r.cancel();
        } else {
          expect(
            codeOf(() => r.cancel()),
            label
          ).toBe('settled');
        }
      } else if (op === 'drain') {
        if (target.state === 'cancelled') {
          r.drain();
          target.state = 'drained';
        } else if (target.state === 'drained') {
          r.drain();
        } else {
          expect(
            codeOf(() => r.drain()),
            label
          ).toBe('not-cancelled');
        }
      } else if (op === 'fail') {
        if (target.state === 'pending' || target.state === 'cancelled') {
          r.fail();
          target.state = 'failed';
        } else {
          expect(
            codeOf(() => r.fail()),
            label
          ).toBe('settled');
        }
      }
    }

    const actual = ledger.snapshot();
    trace.push(`${label} ${JSON.stringify(actual)}`);
    expect(actual, label).toEqual(model.expected());
    ledger.assertConsistent();
    // The invariants the ticket asks for, stated directly and not only through the model.
    expect(committed(actual), label).toBeLessThanOrEqual(actual.budgetBytes);
    for (const value of [
      actual.liveBytes,
      actual.unmaterializedBytes,
      actual.headroomBytes,
      actual.cancelledBytes,
      actual.availableBytes,
    ]) {
      expect(Number.isSafeInteger(value) && value >= 0, label).toBe(true);
    }
    expect(actual.cancelledBytes, label).toBeLessThanOrEqual(actual.unmaterializedBytes + actual.headroomBytes);
  }

  // Wind everything down: nothing may be left over once every reservation is ended and every holder gone.
  for (const entry of model.reservations) {
    if (entry.state === 'pending') entry.reservation.fail();
    else if (entry.state === 'cancelled') entry.reservation.drain();
  }
  for (const entry of model.live.values()) for (const capability of entry.holders) capability.release();
  expect(ledger.snapshot(), `seed ${seed} wind-down`).toMatchObject({
    liveBytes: 0,
    unmaterializedBytes: 0,
    headroomBytes: 0,
    cancelledBytes: 0,
    liveAllocations: 0,
    openReservations: 0,
    availableBytes: budget,
  });
  return trace;
};

describe('seeded interleavings of opens, cancels, drains, failures and releases', () => {
  it('match an independent model at every step and wind down to zero (300 seeds x 250 steps)', () => {
    for (let seed = 1; seed <= 300; seed++) interleave(seed, 250);
  });

  it('is deterministic: a seed replays to the same trace, and another seed does not', () => {
    const first = interleave(42, 200);
    expect(interleave(42, 200)).toEqual(first);
    expect(interleave(43, 200)).not.toEqual(first);
    // The trace is long enough to mean something: it visits every kind of state.
    const joined = first.join('\n');
    expect(joined).toMatch(/"cancelledBytes":[1-9]/);
    expect(joined).toMatch(/"liveAllocations":[1-9]/);
  });
});

describe('a release belongs to one acquisition (PEWORK-1172)', () => {
  const ways: Array<[string, (ledger: WorkspaceMemoryLedger) => HolderCapability]> = [
    ['adopt', (ledger) => ledger.adopt('X', 60)],
    ['materialize', (ledger) => ledger.reserve(60).materialize('X')],
  ];

  it.each(ways)(
    'budget 100, X = 60, through %s: a stale release after re-acquisition frees nothing, so a second 60 stays refused',
    (_label, acquire) => {
      const ledger = new WorkspaceMemoryLedger(100);
      const stale = acquire(ledger);
      expect(stale.release()).toBe(true);
      const fresh = acquire(ledger);
      expect(stale.release()).toBe(false);
      expect(ledger.snapshot()).toMatchObject({ liveBytes: 60, availableBytes: 40, liveAllocations: 1 });
      expect(codeOf(() => ledger.reserve(60))).toBe('over-budget');
      expect(codeOf(() => ledger.adopt('Y', 60))).toBe('over-budget');
      ledger.assertConsistent();
      expect(fresh.release()).toBe(true);
      expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, availableBytes: 100, liveAllocations: 0 });
      expect(codeOf(() => ledger.reserve(60))).toBe('no-error');
    }
  );

  it.each(ways)('does not expose a raw sole-holder release for %s allocations', (_label, acquire) => {
    const ledger = new WorkspaceMemoryLedger(100);
    const holder = acquire(ledger);
    const raw = Reflect.get(ledger, 'release');
    if (typeof raw === 'function') Reflect.apply(raw, ledger, ['X']);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 60, availableBytes: 40 });
    expect(codeOf(() => ledger.reserve(60))).toBe('over-budget');
    expect(holder.release()).toBe(true);
    expect(ledger.snapshot().availableBytes).toBe(100);
    expect(raw).toBeUndefined();
  });

  it('neither a shared nor sole identity can spend the other holders', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const a = ledger.adopt('X', 60);
    const b = ledger.adopt('X', 60);
    const before = ledger.snapshot();
    expect(Reflect.get(ledger, 'release')).toBeUndefined();
    expect(ledger.snapshot()).toEqual(before);
    ledger.assertConsistent();
    expect(a.release()).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(60);
    expect(a.release()).toBe(false);
    expect(ledger.snapshot().liveBytes).toBe(60);
    expect(b.release()).toBe(true);
    expect(ledger.snapshot().liveBytes).toBe(0);
    ledger.assertConsistent();
  });

  it('a capability releases only in the ledger that issued it, and cannot be altered', () => {
    const one = new WorkspaceMemoryLedger(100);
    const two = new WorkspaceMemoryLedger(100);
    const mine = one.adopt('X', 60);
    two.adopt('X', 60);
    expect(Object.isFrozen(mine)).toBe(true);
    expect(mine.release.call(two)).toBe(true);
    expect(one.snapshot().liveBytes).toBe(0);
    expect(two.snapshot().liveBytes).toBe(60);
  });
});

describe('finite metadata for zero-byte pressure', () => {
  it('each adopted holder returns a one-shot release capability', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    const capability = ledger.adopt('zero', 0);
    expect(capability.release()).toBe(true);
    expect(capability.release()).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0 });
    ledger.assertConsistent();
  });

  it('marks a capability spent before releasing, so re-entry cannot decrement twice', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    const capability = ledger.adopt('zero', 0);
    let nested: boolean | undefined;
    withFirstCall(
      Set.prototype,
      'delete',
      function (original, args) {
        nested = capability.release();
        return original.apply(this, args);
      },
      () => expect(capability.release()).toBe(true)
    );
    expect(nested).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0 });
    ledger.assertConsistent();
  });

  it('caps distinct zero-byte allocations at the exact logical metadata limit and recovers after release', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    const first = ledger.adopt('zero-0', 0);
    for (let index = 1; index < MAX_LEDGER_METADATA_UNITS / 2; index += 1) {
      ledger.adopt(`zero-${index}`, 0);
    }
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: MAX_LEDGER_METADATA_UNITS / 2 });
    expect(codeOf(() => ledger.adopt('one-too-many', 0))).toBe('metadata-limit');
    expect(ledger.tryReserve(0)).toMatchObject({ ok: false, code: 'metadata-limit' });
    first.release();
    ledger.adopt('replacement', 0);
    ledger.assertConsistent();
    expect(ledger.snapshot().liveAllocations).toBe(MAX_LEDGER_METADATA_UNITS / 2);
  });

  it('caps shared holders even when byte use is unchanged, and an exact capability frees one slot', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    const first = ledger.adopt('shared-zero', 0);
    for (let index = 1; index < MAX_LEDGER_METADATA_UNITS - 1; index += 1) ledger.adopt('shared-zero', 0);
    expect(codeOf(() => ledger.adopt('shared-zero', 0))).toBe('metadata-limit');
    expect(first.release()).toBe(true);
    const replacement = ledger.adopt('shared-zero', 0);
    expect(replacement.release()).toBe(true);
    ledger.assertConsistent();
  });

  it('charges pending reservations for their worst-case materialized metadata and frees the charge on drain', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    const reservations = Array.from({ length: Math.floor(MAX_LEDGER_METADATA_UNITS / 3) }, () => ledger.reserve(0));
    expect(ledger.snapshot().openReservations).toBe(Math.floor(MAX_LEDGER_METADATA_UNITS / 3));
    expect(codeOf(() => ledger.reserve(0))).toBe('metadata-limit');
    reservations[0].cancel();
    expect(codeOf(() => ledger.reserve(0))).toBe('metadata-limit');
    reservations[0].drain();
    const replacement = ledger.reserve(0);
    replacement.fail();
    for (const reservation of reservations.slice(1)) reservation.fail();
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, unmaterializedBytes: 0, availableBytes: 0 });
  });

  it('reserves enough metadata for a pending decode to materialize at the limit', () => {
    const ledger = new WorkspaceMemoryLedger(0);
    const reservations = Array.from({ length: Math.floor(MAX_LEDGER_METADATA_UNITS / 3) }, () => ledger.reserve(0));
    const capability = reservations[0].materialize('materialized-at-limit');
    expect(ledger.snapshot()).toMatchObject({ openReservations: reservations.length - 1, liveAllocations: 1 });
    const exact = ledger.adopt('exact-metadata-fit', 0);
    expect(codeOf(() => ledger.adopt('metadata-overflow', 0))).toBe('metadata-limit');
    capability.release();
    exact.release();
    for (const reservation of reservations.slice(1)) reservation.fail();
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, liveAllocations: 0, availableBytes: 0 });
  });
});

describe('an identity that is undefined', () => {
  it('is still released, not mistaken for an unknown holder', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    ledger.adopt(undefined as unknown as object, 60).release();
    expect(ledger.snapshot().liveBytes).toBe(0);
  });
});
