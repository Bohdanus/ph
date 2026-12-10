import { describe, expect, it } from 'vitest';

import {
  AtlasAllocator,
  type AtlasConfig,
  AtlasError,
  assertAtlasConfig,
  bankBytes,
  isRefusal,
  type SlotRef,
} from '../webgpu/atlas-allocator';

const MiB = 1024 * 1024;

/** Tiny banks so tests cross bank boundaries and run out quickly. */
const SMALL: AtlasConfig = { format: 'rgba16float', tileSize: 4, slicesPerBank: 2, maxBanks: 3, budgetBytes: 10_000 };

function slot(a: AtlasAllocator): SlotRef {
  const r = a.allocate();
  if (isRefusal(r)) throw new Error(`unexpected refusal ${r.refused}`);
  return r;
}

describe('bank sizing and configuration', () => {
  it('a 256-slice bank of 256-texel RGBA16F tiles is 128 MiB, as the card states', () => {
    expect(bankBytes({ format: 'rgba16float', tileSize: 256, slicesPerBank: 256, maxBanks: 1, budgetBytes: 1 })).toBe(
      128 * MiB
    );
  });

  it('counts every mip level', () => {
    // 4x4 + 2x2 + 1x1 texels at 4 bytes, one slice.
    expect(
      bankBytes({ format: 'rgba8unorm', tileSize: 4, slicesPerBank: 1, maxBanks: 1, budgetBytes: 1, mipLevelCount: 3 })
    ).toBe((16 + 4 + 1) * 4);
  });

  it.each([
    ['zero tile', { tileSize: 0 }],
    ['fractional slices', { slicesPerBank: 1.5 }],
    ['too many mips', { mipLevelCount: 4 }],
    ['a bank larger than the budget', { budgetBytes: 100 }],
    ['unknown format', { format: 'r16float' }],
  ])('refuses %s', (_name, change) => {
    expect(() => assertAtlasConfig({ ...SMALL, ...change } as AtlasConfig)).toThrow(AtlasError);
  });

  it('refuses sizes the device cannot create', () => {
    const limits = { maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 };
    expect(() => assertAtlasConfig({ ...SMALL, slicesPerBank: 257, budgetBytes: 1e9 }, limits)).toThrow(
      /maxTextureArrayLayers/
    );
    expect(() => assertAtlasConfig({ ...SMALL, tileSize: 16384, budgetBytes: 1e12 }, limits)).toThrow(
      /maxTextureDimension2D/
    );
    expect(() => assertAtlasConfig(SMALL, limits)).not.toThrow();
  });
});

describe('allocation across banks', () => {
  it('fills banks in order, opens new ones lazily and stops at maxBanks', () => {
    const a = new AtlasAllocator(SMALL);
    const refs = Array.from({ length: 6 }, () => slot(a));
    expect(refs.map((r) => [r.bank, r.slice])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ]);
    expect(a.allocate()).toMatchObject({ refused: 'atlas-full' });
  });

  it('refuses a bank the budget cannot hold, before opening it', () => {
    const a = new AtlasAllocator({ ...SMALL, budgetBytes: bankBytes(SMALL) * 2 - 1 });
    slot(a);
    slot(a);
    expect(a.allocate()).toEqual({
      refused: 'over-budget',
      neededBytes: bankBytes(SMALL),
      availableBytes: bankBytes(SMALL) - 1,
    });
    expect(a.stats().banks).toBe(1);
  });
});

describe('generations', () => {
  it('a released ref is no longer current, and its slot comes back with a new generation', () => {
    const a = new AtlasAllocator(SMALL);
    const first = slot(a);
    a.release(first);
    expect(a.isCurrent(first)).toBe(false);
    const second = slot(a);
    expect([second.bank, second.slice]).toEqual([first.bank, first.slice]);
    expect(second.generation).toBe(first.generation + 1);
    expect(a.isCurrent(second)).toBe(true);
  });

  it('a stale ref cannot release, pin or otherwise touch the slot it used to name', () => {
    const a = new AtlasAllocator(SMALL);
    const stale = slot(a);
    a.release(stale);
    const owner = slot(a);
    const epoch = a.beginSubmission();
    expect(() => a.release(stale)).toThrow(/stale/);
    expect(() => a.pin(stale, epoch)).toThrow(/stale/);
    expect(a.isCurrent(owner)).toBe(true);
  });
});

describe('epochs and retirement', () => {
  it('a slot released while a submission still reads it is not reused until that epoch retires', () => {
    const a = new AtlasAllocator({ ...SMALL, maxBanks: 1 });
    const input = slot(a);
    slot(a); // fill the only bank
    const epoch = a.beginSubmission();
    a.pin(input, epoch);
    a.release(input); // e.g. the operation was cancelled after submit
    expect(a.stats()).toMatchObject({ retiring: 1, live: 1 });
    expect(a.allocate()).toMatchObject({ refused: 'atlas-full' });
    a.retire(epoch);
    const reused = slot(a);
    expect([reused.bank, reused.slice]).toEqual([input.bank, input.slice]);
  });

  it('out-of-order cancellation: a later operation released first waits for its own epoch only', () => {
    const a = new AtlasAllocator({ ...SMALL, maxBanks: 1 });
    const early = slot(a);
    const late = slot(a);
    const e1 = a.beginSubmission();
    a.pin(early, e1);
    const e2 = a.beginSubmission();
    a.pin(late, e2);
    a.release(late); // the later operation is cancelled first
    a.retire(e1);
    expect(a.allocate()).toMatchObject({ refused: 'atlas-full' }); // e2 still in flight
    a.retire(e2);
    expect(slot(a).slice).toBe(late.slice);
    expect(a.isCurrent(early)).toBe(true);
  });

  it('pinning to several epochs keeps the latest', () => {
    const a = new AtlasAllocator({
      ...SMALL,
      maxBanks: 1,
      slicesPerBank: 1,
      budgetBytes: bankBytes({ ...SMALL, slicesPerBank: 1 }),
    });
    const r = slot(a);
    const e1 = a.beginSubmission();
    const e2 = a.beginSubmission();
    a.pin(r, e2);
    a.pin(r, e1);
    a.release(r);
    a.retire(e1);
    expect(a.allocate()).toMatchObject({ refused: 'atlas-full' });
    a.retire(e2);
    expect(isRefusal(a.allocate())).toBe(false);
  });

  it('refuses epochs that are retired, never submitted, or retired backwards', () => {
    const a = new AtlasAllocator(SMALL);
    const r = slot(a);
    expect(() => a.pin(r, 1)).toThrow(/not in flight/);
    const e1 = a.beginSubmission();
    a.retire(e1);
    expect(() => a.pin(r, e1)).toThrow(/not in flight/);
    expect(() => a.retire(e1)).toThrow(/not in flight/);
  });
});

describe('scratch and readback reservations', () => {
  it('share the budget with banks and are freed only after their epoch retires', () => {
    const a = new AtlasAllocator({ ...SMALL, budgetBytes: bankBytes(SMALL) + 1000 });
    slot(a);
    const scratch = a.reserve('scratch', 600);
    if (isRefusal(scratch)) throw new Error('refused');
    expect(a.reserve('readback', 500)).toMatchObject({ refused: 'over-budget', availableBytes: 400 });
    const e = a.beginSubmission();
    a.pinReservation(scratch, e);
    a.releaseReservation(scratch);
    expect(a.availableBytes()).toBe(400);
    a.retire(e);
    expect(a.availableBytes()).toBe(1000);
    expect(() => a.releaseReservation(scratch)).toThrow(/not held/);
  });
});

describe('footprint planning', () => {
  it('reports what a dispatch needs without changing anything', () => {
    const a = new AtlasAllocator(SMALL);
    slot(a);
    const before = a.stats();
    // One free slot in bank 0; 3 new slots need one more bank.
    expect(a.planFootprint({ newSlots: 3, scratchBytes: 10 })).toEqual({
      fits: true,
      neededBytes: bankBytes(SMALL) + 10,
      availableBytes: SMALL.budgetBytes - bankBytes(SMALL),
      banksToOpen: 1,
    });
    expect(a.stats()).toEqual(before);
  });

  it('a too-large footprint fails before dispatch, by bank count or by bytes', () => {
    const a = new AtlasAllocator(SMALL);
    expect(a.planFootprint({ newSlots: 7 })).toMatchObject({ fits: false, reason: 'atlas-full', banksToOpen: 4 });
    expect(a.planFootprint({ newSlots: 1, readbackBytes: SMALL.budgetBytes })).toMatchObject({
      fits: false,
      reason: 'over-budget',
    });
  });
});

describe('randomised sequences keep the invariants', () => {
  /** Small deterministic PRNG so failures reproduce. */
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i: no slot is handed out while a live or unretired use remains', (seed) => {
    const random = rng(seed);
    const a = new AtlasAllocator({
      format: 'rgba8unorm',
      tileSize: 2,
      slicesPerBank: 3,
      maxBanks: 3,
      budgetBytes: 1000,
    });
    const live: SlotRef[] = [];
    /** Released slots and the epoch they were last pinned to. */
    const quarantined: { key: string; until: number }[] = [];
    const pins = new Map<string, number>();
    let retired = 0;
    let submitted = 0;
    const key = (r: SlotRef) => `${r.bank}/${r.slice}`;

    for (let step = 0; step < 600; step++) {
      const roll = random();
      if (roll < 0.35) {
        const r = a.allocate();
        if (!isRefusal(r)) {
          expect(
            live.some((l) => key(l) === key(r)),
            'slot already live'
          ).toBe(false);
          expect(
            quarantined.some((q) => q.key === key(r) && q.until > retired),
            'slot reused before its epoch retired'
          ).toBe(false);
          live.push(r);
          pins.delete(key(r));
        }
      } else if (roll < 0.55 && live.length > 0) {
        const r = live.splice(Math.floor(random() * live.length), 1)[0];
        a.release(r);
        quarantined.push({ key: key(r), until: pins.get(key(r)) ?? 0 });
        expect(a.isCurrent(r)).toBe(false);
      } else if (roll < 0.75 && live.length > 0) {
        const epoch = a.beginSubmission();
        submitted = epoch;
        for (const r of live) {
          if (random() < 0.5) {
            a.pin(r, epoch);
            pins.set(key(r), epoch);
          }
        }
      } else if (submitted > retired) {
        const epoch = retired + 1 + Math.floor(random() * (submitted - retired));
        a.retire(epoch);
        retired = epoch;
      }
      expect(a.usedBytes()).toBeLessThanOrEqual(1000);
      expect(a.stats().live).toBe(live.length);
    }
  });
});
