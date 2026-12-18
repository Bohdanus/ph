import { describe, expect, it } from 'vitest';

import {
  LIMIT_NAMES,
  readLimits,
  requiredLimitsFor,
  verifyGrantedLimits,
  WEBGPU_DEFAULT_LIMITS,
} from '../device-limits.ts';
import { makeLimits } from './fake-gpu.ts';

describe('WEBGPU_DEFAULT_LIMITS', () => {
  it('records the WebGPU defaults, written down rather than derived', () => {
    expect(WEBGPU_DEFAULT_LIMITS).toEqual({
      maxTextureDimension2D: 8192,
      maxTextureArrayLayers: 256,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 268435456,
      maxComputeWorkgroupStorageSize: 16384,
      maxComputeInvocationsPerWorkgroup: 256,
      maxStorageTexturesPerShaderStage: 4,
      maxStorageBuffersPerShaderStage: 8,
    });
    expect(Object.isFrozen(WEBGPU_DEFAULT_LIMITS)).toBe(true);
  });

  it('has a default for exactly the limits it lists, in a fixed order', () => {
    expect([...LIMIT_NAMES]).toEqual([
      'maxTextureDimension2D',
      'maxTextureArrayLayers',
      'maxStorageBufferBindingSize',
      'maxBufferSize',
      'maxComputeWorkgroupStorageSize',
      'maxComputeInvocationsPerWorkgroup',
      'maxStorageTexturesPerShaderStage',
      'maxStorageBuffersPerShaderStage',
    ]);
    expect(Object.keys(WEBGPU_DEFAULT_LIMITS).sort()).toEqual([...LIMIT_NAMES].sort());
  });
});

describe('readLimits', () => {
  it('reads prototype getters, which Object.keys and spreads cannot see', () => {
    const limits = makeLimits({ maxComputeWorkgroupStorageSize: 32768 });
    expect(Object.keys(limits)).toEqual([]);
    expect({ ...limits }).toEqual({});
    const read = readLimits(limits);
    expect(read.maxComputeWorkgroupStorageSize).toBe(32768);
    expect(read.maxBufferSize).toBe(268435456);
    expect(Object.keys(read).sort()).toEqual([...LIMIT_NAMES].sort());
  });

  it('keeps only finite non-negative numbers, and zero is a value', () => {
    expect(
      readLimits({
        maxTextureDimension2D: 0,
        maxTextureArrayLayers: -1,
        maxBufferSize: Number.NaN,
        maxStorageBufferBindingSize: Number.POSITIVE_INFINITY,
        maxComputeWorkgroupStorageSize: '16384',
        maxComputeInvocationsPerWorkgroup: null,
        maxStorageTexturesPerShaderStage: 4,
        notALimit: 5,
      })
    ).toEqual({ maxTextureDimension2D: 0, maxStorageTexturesPerShaderStage: 4 });
  });

  it('returns an empty set, without throwing, for anything that is not an object', () => {
    for (const bad of [null, undefined, 5, 'limits', true, Symbol('x')]) {
      expect(readLimits(bad)).toEqual({});
    }
  });

  it('reads a callable that carries limits, since a host object may be one', () => {
    const callable = Object.assign(() => 0, { maxBufferSize: 5, maxTextureDimension2D: 6 });
    expect(readLimits(callable)).toEqual({ maxBufferSize: 5, maxTextureDimension2D: 6 });
  });

  it('skips a limit whose getter throws and still reads the rest', () => {
    const hostile = {
      get maxBufferSize(): number {
        throw new Error('detached');
      },
      maxTextureDimension2D: 8192,
    };
    expect(readLimits(hostile)).toEqual({ maxTextureDimension2D: 8192 });
  });

  it('returns a new object each time, so callers cannot alias the browser object', () => {
    const source = { maxBufferSize: 1 };
    expect(readLimits(source)).not.toBe(readLimits(source));
  });
});

describe('requiredLimitsFor', () => {
  const offered = (values: Record<string, number>) => makeLimits(values);

  it('requests the card example: workgroup storage 32768 is offered but only 16384 is the default', () => {
    const result = requiredLimitsFor(offered({ maxComputeWorkgroupStorageSize: 32768 }), {
      maxComputeWorkgroupStorageSize: 32768,
    });
    expect(result).toEqual({
      requiredLimits: { maxComputeWorkgroupStorageSize: 32768 },
      unmet: [],
      lowered: [],
      metByDefault: [],
    });
  });

  it('requests nothing for a need the defaults already cover, and says so', () => {
    const result = requiredLimitsFor(offered({ maxBufferSize: 4294967296 }), { maxBufferSize: 268435456 });
    expect(result).toEqual({ requiredLimits: {}, unmet: [], lowered: [], metByDefault: ['maxBufferSize'] });
  });

  it('treats the default itself as covered and one above it as a request (boundary)', () => {
    const adapter = offered({ maxComputeWorkgroupStorageSize: 65536 });
    expect(requiredLimitsFor(adapter, { maxComputeWorkgroupStorageSize: 16384 }).requiredLimits).toEqual({});
    expect(requiredLimitsFor(adapter, { maxComputeWorkgroupStorageSize: 16385 }).requiredLimits).toEqual({
      maxComputeWorkgroupStorageSize: 16385,
    });
  });

  it('requests exactly what is needed, never the adapter maximum', () => {
    const result = requiredLimitsFor(offered({ maxBufferSize: 4294967296 }), { maxBufferSize: 536870912 });
    expect(result.requiredLimits).toEqual({ maxBufferSize: 536870912 });
  });

  it('does not report a need equal to the offer as unmet (boundary)', () => {
    const result = requiredLimitsFor(offered({ maxBufferSize: 536870912 }), { maxBufferSize: 536870912 });
    expect(result.unmet).toEqual([]);
    expect(result.requiredLimits).toEqual({ maxBufferSize: 536870912 });
  });

  it('reports a need one above the offer as unmet and requests the offer', () => {
    const result = requiredLimitsFor(offered({ maxBufferSize: 536870912 }), { maxBufferSize: 536870913 });
    expect(result.unmet).toEqual([{ name: 'maxBufferSize', needed: 536870913, offered: 536870912 }]);
    expect(result.requiredLimits).toEqual({ maxBufferSize: 536870912 });
  });

  it('reports an unmet need without a request when the offer is no better than the default', () => {
    const result = requiredLimitsFor(offered({}), { maxComputeWorkgroupStorageSize: 32768 });
    expect(result.unmet).toEqual([{ name: 'maxComputeWorkgroupStorageSize', needed: 32768, offered: 16384 }]);
    expect(result.requiredLimits).toEqual({});
  });

  it('requests nothing, and lists the need as unmet, when the offer is below the default', () => {
    // A conforming adapter never offers less than the default; this is what a broken one would look like.
    const result = requiredLimitsFor(offered({ maxBufferSize: 209715200 }), { maxBufferSize: 314572800 });
    expect(result.unmet).toEqual([{ name: 'maxBufferSize', needed: 314572800, offered: 209715200 }]);
    expect(result.requiredLimits).toEqual({});
    expect(result.metByDefault).toEqual([]);
  });

  describe('lowering a request to the adapter limit', () => {
    it('lowers a need above the offer and records the need, the value asked and the offer', () => {
      const result = requiredLimitsFor(offered({ maxTextureDimension2D: 16384 }), { maxTextureDimension2D: 20000 });
      expect(result.requiredLimits).toEqual({ maxTextureDimension2D: 16384 });
      expect(result.lowered).toEqual([
        { name: 'maxTextureDimension2D', needed: 20000, asked: 16384, adapterLimit: 16384 },
      ]);
      expect(result.unmet).toEqual([{ name: 'maxTextureDimension2D', needed: 20000, offered: 16384 }]);
    });

    it('records nothing for a need equal to the offer, and lowers one a single unit above it (boundary)', () => {
      const adapter = offered({ maxTextureDimension2D: 16384 });
      const exact = requiredLimitsFor(adapter, { maxTextureDimension2D: 16384 });
      expect(exact.lowered).toEqual([]);
      expect(exact.requiredLimits).toEqual({ maxTextureDimension2D: 16384 });
      const above = requiredLimitsFor(adapter, { maxTextureDimension2D: 16385 });
      expect(above.lowered).toEqual([
        { name: 'maxTextureDimension2D', needed: 16385, asked: 16384, adapterLimit: 16384 },
      ]);
    });

    it('records asked as null when the offer is no better than the default, so nothing was asked', () => {
      const result = requiredLimitsFor(offered({}), { maxTextureDimension2D: 10000 });
      expect(result.requiredLimits).toEqual({});
      expect(result.lowered).toEqual([
        { name: 'maxTextureDimension2D', needed: 10000, asked: null, adapterLimit: 8192 },
      ]);
    });

    it('records nothing for a need the defaults cover', () => {
      const result = requiredLimitsFor(offered({}), { maxTextureDimension2D: 8192 });
      expect(result.lowered).toEqual([]);
    });

    it('records nothing for an invalid need or an unreadable offer, which are only unmet', () => {
      const invalid = requiredLimitsFor(offered({}), { maxBufferSize: Number.NaN });
      expect(invalid.lowered).toEqual([]);
      expect(invalid.unmet).toHaveLength(1);
      const unreadable = requiredLimitsFor({}, { maxTextureDimension2D: 20000 });
      expect(unreadable.lowered).toEqual([]);
      expect(unreadable.unmet).toEqual([{ name: 'maxTextureDimension2D', needed: 20000, offered: null }]);
    });

    it('lists every lowering in LIMIT_NAMES order, whatever order the needs were written in', () => {
      const adapter = offered({ maxBufferSize: 4294967296, maxTextureDimension2D: 16384 });
      const result = requiredLimitsFor(adapter, { maxBufferSize: 8589934592, maxTextureDimension2D: 32768 });
      expect(result.lowered.map((l) => l.name)).toEqual(['maxTextureDimension2D', 'maxBufferSize']);
    });

    it('never returns a request above the adapter limit, nor a lowering that contradicts it (seeded sweep)', () => {
      let seed = 987654321;
      const next = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      const pick = () => {
        const roll = next();
        if (roll < 0.1) return undefined;
        if (roll < 0.15) return Number.NaN;
        if (roll < 0.2) return -1;
        // Around the defaults, and well above them.
        return Math.floor(next() * 2 ** (10 + Math.floor(next() * 24)));
      };
      let lowerings = 0;
      for (let i = 0; i < 2000; i++) {
        const offeredValues: Record<string, number> = {};
        const needs: Record<string, unknown> = {};
        for (const name of LIMIT_NAMES) {
          const o = pick();
          if (o !== undefined) offeredValues[name] = o;
          const n = pick();
          if (n !== undefined) needs[name] = n;
        }
        // A plain object, so a limit left out is unreadable rather than filled in with its default.
        const result = requiredLimitsFor(offeredValues, needs);
        const label = JSON.stringify({ offeredValues, needs });
        for (const [name, value] of Object.entries(result.requiredLimits) as [
          keyof typeof WEBGPU_DEFAULT_LIMITS,
          number,
        ][]) {
          const offer = offeredValues[name];
          expect(Number.isFinite(offer) && offer >= 0, label).toBe(true);
          expect(value, label).toBeLessThanOrEqual(offer);
          expect(value, label).toBeGreaterThan(WEBGPU_DEFAULT_LIMITS[name]);
          expect(value, label).toBeLessThanOrEqual(needs[name] as number);
        }
        for (const entry of result.lowered) {
          lowerings++;
          expect(entry.adapterLimit, label).toBe(offeredValues[entry.name]);
          expect(entry.needed, label).toBeGreaterThan(entry.adapterLimit);
          expect(entry.asked === null || entry.asked <= entry.adapterLimit, label).toBe(true);
          expect(entry.asked, label).toBe(result.requiredLimits[entry.name] ?? null);
          expect(
            result.unmet.some((u) => u.name === entry.name),
            label
          ).toBe(true);
        }
      }
      // The sweep reaches the case it is about, so it cannot pass by never lowering anything.
      expect(lowerings).toBeGreaterThan(300);
    });
  });

  it('leaves a need unmet, and requests nothing, when the offer cannot be read', () => {
    for (const unreadable of [null, undefined, {}, 'x']) {
      const result = requiredLimitsFor(unreadable, { maxBufferSize: 536870912 });
      expect(result.unmet).toEqual([{ name: 'maxBufferSize', needed: 536870912, offered: null }]);
      expect(result.requiredLimits).toEqual({});
    }
  });

  it('treats a need that is not a finite non-negative number as unmet', () => {
    const result = requiredLimitsFor(offered({}), {
      maxBufferSize: Number.NaN,
      maxTextureDimension2D: -1,
      maxTextureArrayLayers: '512',
    });
    expect(result.requiredLimits).toEqual({});
    expect(result.metByDefault).toEqual([]);
    expect(result.unmet.map((u) => u.name)).toEqual([
      'maxTextureDimension2D',
      'maxTextureArrayLayers',
      'maxBufferSize',
    ]);
  });

  it('ignores keys that are not limits and needs that are undefined', () => {
    const result = requiredLimitsFor(offered({ maxBufferSize: 4294967296 }), {
      somethingElse: 1,
      maxBufferSize: undefined,
    });
    expect(result).toEqual({ requiredLimits: {}, unmet: [], lowered: [], metByDefault: [] });
  });

  it('returns nothing for empty, null or non-object needs', () => {
    for (const needs of [{}, null, undefined, 5, 'x']) {
      expect(requiredLimitsFor(offered({ maxBufferSize: 4294967296 }), needs)).toEqual({
        requiredLimits: {},
        unmet: [],
        lowered: [],
        metByDefault: [],
      });
    }
  });

  it('produces the same result whatever order the needs were written in', () => {
    const adapter = offered({ maxBufferSize: 4294967296, maxTextureDimension2D: 16384 });
    const a = requiredLimitsFor(adapter, { maxBufferSize: 536870912, maxTextureDimension2D: 16384 });
    const b = requiredLimitsFor(adapter, { maxTextureDimension2D: 16384, maxBufferSize: 536870912 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(Object.keys(a.requiredLimits)).toEqual(['maxTextureDimension2D', 'maxBufferSize']);
  });

  it('does not request limits that were not needed even when the adapter offers more', () => {
    const result = requiredLimitsFor(offered({ maxBufferSize: 4294967296, maxTextureDimension2D: 16384 }), {
      maxBufferSize: 536870912,
    });
    expect(Object.keys(result.requiredLimits)).toEqual(['maxBufferSize']);
  });

  it('does not throw on a hostile needs object', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      }
    );
    expect(requiredLimitsFor(offered({}), hostile)).toEqual({
      requiredLimits: {},
      unmet: [],
      lowered: [],
      metByDefault: [],
    });
  });
});

describe('verifyGrantedLimits', () => {
  it('returns nothing when every requested limit was granted, including a larger grant', () => {
    expect(verifyGrantedLimits(makeLimits({ maxBufferSize: 536870912 }), { maxBufferSize: 536870912 })).toEqual([]);
    expect(verifyGrantedLimits(makeLimits({ maxBufferSize: 1073741824 }), { maxBufferSize: 536870912 })).toEqual([]);
  });

  it('reports a grant below the request, and one unit below is enough (boundary)', () => {
    expect(verifyGrantedLimits(makeLimits({ maxBufferSize: 536870911 }), { maxBufferSize: 536870912 })).toEqual([
      { name: 'maxBufferSize', requested: 536870912, granted: 536870911 },
    ]);
  });

  it('shows the card failure: a device made without requiredLimits has only the defaults', () => {
    const plain = makeLimits({});
    expect(verifyGrantedLimits(plain, { maxComputeWorkgroupStorageSize: 32768 })).toEqual([
      { name: 'maxComputeWorkgroupStorageSize', requested: 32768, granted: 16384 },
    ]);
  });

  it('reports an unreadable limit as granted null even when the request is 0', () => {
    expect(verifyGrantedLimits({}, { maxBufferSize: 0 })).toEqual([
      { name: 'maxBufferSize', requested: 0, granted: null },
    ]);
  });

  it('reports a limit that cannot be read as granted null', () => {
    expect(verifyGrantedLimits({}, { maxBufferSize: 1 })).toEqual([
      { name: 'maxBufferSize', requested: 1, granted: null },
    ]);
    expect(verifyGrantedLimits(null, { maxBufferSize: 1 })).toEqual([
      { name: 'maxBufferSize', requested: 1, granted: null },
    ]);
  });

  it('checks only what was requested, in LIMIT_NAMES order', () => {
    const granted = makeLimits({});
    expect(verifyGrantedLimits(granted, {})).toEqual([]);
    const out = verifyGrantedLimits(granted, { maxBufferSize: 1e12, maxTextureDimension2D: 1e6 });
    expect(out.map((m) => m.name)).toEqual(['maxTextureDimension2D', 'maxBufferSize']);
  });
});
