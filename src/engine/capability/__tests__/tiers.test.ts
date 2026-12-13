import { describe, expect, it } from 'vitest';

import { TILE_SIZE } from '../../raster/tile-address.ts';
import { pipelineNeedsForTier, TIER_NAMES, TIERS, TILE_BYTES, isTierName } from '../tier-table.ts';
import {
  chooseTier,
  QUOTA_RULES,
  quotaLevel,
  storageWatermarks,
  telemetryTier,
  TIER_RULES,
  type TierReason,
} from '../tiers.ts';
import { availableGpu, deepFreeze, GIB, makeSnapshot, MIB } from './fixtures.ts';

describe('the tier table', () => {
  it('has the text_12 tiers, with the byte figures written down', () => {
    expect(TILE_BYTES).toBe(524288);
    expect(TIERS.desktop).toEqual({ name: 'desktop', tiles: 512, bytes: 268435456 });
    expect(TIERS.mobile).toEqual({ name: 'mobile', tiles: 192, bytes: 100663296 });
  });

  it('agrees with the arithmetic: 512 and 192 tiles of 524,288 bytes', () => {
    expect(512 * 524288).toBe(268435456);
    expect(192 * 524288).toBe(100663296);
    expect(TIERS.desktop.tiles * TILE_BYTES).toBe(TIERS.desktop.bytes);
    expect(TIERS.mobile.tiles * TILE_BYTES).toBe(TIERS.mobile.bytes);
    expect(TIERS.desktop.bytes).toBe(256 * MIB);
    expect(TIERS.mobile.bytes).toBe(96 * MIB);
  });

  it('is a 256 x 256 rgba16float tile, tied to the raster tile size', () => {
    expect(TILE_BYTES).toBe(TILE_SIZE * TILE_SIZE * 8);
  });

  it('is frozen, so no caller can change a budget', () => {
    expect(Object.isFrozen(TIERS)).toBe(true);
    expect(Object.isFrozen(TIERS.desktop)).toBe(true);
    expect(Object.isFrozen(TIERS.mobile)).toBe(true);
    expect([...TIER_NAMES]).toEqual(['desktop', 'mobile']);
  });

  it('names tiers exactly', () => {
    expect(isTierName('desktop')).toBe(true);
    expect(isTierName('mobile')).toBe(true);
    for (const bad of ['Desktop', 'phone', '', null, undefined, 1, {}]) expect(isTierName(bad)).toBe(false);
  });

  it('derives pipeline needs from the tier bytes', () => {
    expect(pipelineNeedsForTier('desktop')).toEqual({
      maxBufferSize: 268435456,
      maxStorageBufferBindingSize: 268435456,
    });
    expect(pipelineNeedsForTier('mobile')).toEqual({
      maxBufferSize: 100663296,
      maxStorageBufferBindingSize: 100663296,
    });
  });
});

describe('storageWatermarks', () => {
  it('plans an unknown or malformed quota at the 512 MiB floor, not at zero and not at 10 GiB', () => {
    for (const unknown of [null, undefined, Number.NaN, -1, Number.POSITIVE_INFINITY, '5368709120', {}]) {
      expect(storageWatermarks(unknown)).toEqual({
        basis: 'unknown-floor',
        planningQuotaBytes: 536870912,
        softBytes: 268435456,
        hardBytes: 429496729,
      });
    }
  });

  it('uses a measured quota as measured, with soft at 50% and hard at 80%', () => {
    expect(storageWatermarks(GIB)).toEqual({
      basis: 'measured',
      planningQuotaBytes: 1073741824,
      softBytes: 536870912,
      hardBytes: 858993459,
    });
    expect(storageWatermarks(100 * MIB)).toEqual({
      basis: 'measured',
      planningQuotaBytes: 104857600,
      softBytes: 52428800,
      hardBytes: 83886080,
    });
  });

  it('caps a large quota at 2 GiB, because the 10 GiB headless figure is not representative', () => {
    expect(storageWatermarks(10 * GIB)).toEqual({
      basis: 'measured-capped',
      planningQuotaBytes: 2147483648,
      softBytes: 1073741824,
      hardBytes: 1717986918,
    });
  });

  it('puts the ceiling boundary exactly at 2 GiB', () => {
    expect(storageWatermarks(2 * GIB).basis).toBe('measured');
    expect(storageWatermarks(2 * GIB).planningQuotaBytes).toBe(2147483648);
    expect(storageWatermarks(2 * GIB + 1).basis).toBe('measured-capped');
    expect(storageWatermarks(2 * GIB + 1).planningQuotaBytes).toBe(2147483648);
  });

  it('does not inflate a measured quota that is below the floor', () => {
    expect(storageWatermarks(1 * MIB)).toEqual({
      basis: 'measured',
      planningQuotaBytes: 1048576,
      softBytes: 524288,
      hardBytes: 838860,
    });
    expect(storageWatermarks(536870911).planningQuotaBytes).toBe(536870911);
  });

  it('treats a measured zero as zero, not as unknown', () => {
    expect(storageWatermarks(0)).toEqual({ basis: 'measured', planningQuotaBytes: 0, softBytes: 0, hardBytes: 0 });
  });

  it('states its constants', () => {
    expect(QUOTA_RULES).toEqual({
      floorBytes: 536870912,
      ceilingBytes: 2147483648,
      softFraction: 0.5,
      hardFraction: 0.8,
      minTileBudget: 16,
    });
    expect(TIER_RULES).toEqual({
      lowDeviceMemoryGiB: 4,
      minCoresWithMemoryHint: 4,
      minCoresWithoutMemoryHint: 8,
      minTouchPointsForTablet: 2,
    });
  });
});

describe('quotaLevel', () => {
  const marks = storageWatermarks(GIB); // soft 536870912, hard 858993459

  it('is ok below the soft watermark and soft exactly at it (boundary)', () => {
    expect(quotaLevel(0, marks)).toBe('ok');
    expect(quotaLevel(536870911, marks)).toBe('ok');
    expect(quotaLevel(536870912, marks)).toBe('soft');
  });

  it('is soft below the hard watermark and hard exactly at it (boundary)', () => {
    expect(quotaLevel(858993458, marks)).toBe('soft');
    expect(quotaLevel(858993459, marks)).toBe('hard');
    expect(quotaLevel(5 * GIB, marks)).toBe('hard');
  });

  it('is unknown for usage that is not a finite non-negative number', () => {
    for (const bad of [null, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
      expect(quotaLevel(bad, marks)).toBe('unknown');
    }
  });

  it('reaches hard at once for a zero quota', () => {
    expect(quotaLevel(0, storageWatermarks(0))).toBe('hard');
  });
});

type Case = {
  name: string;
  snapshot: Parameters<typeof makeSnapshot>[0];
  tier: 'desktop' | 'mobile';
  reasons: TierReason[];
};

describe('chooseTier: the rules', () => {
  const cases: Case[] = [
    { name: '8 GiB, 8 cores, hardware adapter', snapshot: {}, tier: 'desktop', reasons: [] },
    // deviceMemory
    {
      name: 'deviceMemory 4 is low (boundary)',
      snapshot: { deviceMemoryGiB: 4 },
      tier: 'mobile',
      reasons: ['device-memory-low'],
    },
    { name: 'deviceMemory 2 is low', snapshot: { deviceMemoryGiB: 2 }, tier: 'mobile', reasons: ['device-memory-low'] },
    {
      name: 'deviceMemory 0.25 is low',
      snapshot: { deviceMemoryGiB: 0.25 },
      tier: 'mobile',
      reasons: ['device-memory-low'],
    },
    {
      name: 'deviceMemory 3.9999 is low (fractional, below the boundary)',
      snapshot: { deviceMemoryGiB: 3.9999 },
      tier: 'mobile',
      reasons: ['device-memory-low'],
    },
    {
      name: 'deviceMemory 4.0001 is not low (fractional, above the boundary)',
      snapshot: { deviceMemoryGiB: 4.0001 },
      tier: 'desktop',
      reasons: [],
    },
    { name: 'deviceMemory 5 is not low (boundary)', snapshot: { deviceMemoryGiB: 5 }, tier: 'desktop', reasons: [] },
    {
      name: 'deviceMemory 8 with 16 cores',
      snapshot: { deviceMemoryGiB: 8, hardwareConcurrency: 16 },
      tier: 'desktop',
      reasons: [],
    },
    // cores with a memory hint
    {
      name: '4 cores with a memory hint (boundary)',
      snapshot: { hardwareConcurrency: 4 },
      tier: 'desktop',
      reasons: [],
    },
    {
      name: '3 cores with a memory hint',
      snapshot: { hardwareConcurrency: 3 },
      tier: 'mobile',
      reasons: ['cores-low'],
    },
    { name: '1 core with a memory hint', snapshot: { hardwareConcurrency: 1 }, tier: 'mobile', reasons: ['cores-low'] },
    {
      name: 'memory alone never selects desktop: 8 GiB and unknown cores',
      snapshot: { hardwareConcurrency: null },
      tier: 'mobile',
      reasons: ['cores-unknown'],
    },
    // no memory hint
    { name: 'unknown memory, 8 cores (boundary)', snapshot: { deviceMemoryGiB: null }, tier: 'desktop', reasons: [] },
    {
      name: 'unknown memory, 7 cores',
      snapshot: { deviceMemoryGiB: null, hardwareConcurrency: 7 },
      tier: 'mobile',
      reasons: ['cores-low-for-unknown-memory'],
    },
    {
      name: 'unknown memory, 4 cores',
      snapshot: { deviceMemoryGiB: null, hardwareConcurrency: 4 },
      tier: 'mobile',
      reasons: ['cores-low-for-unknown-memory'],
    },
    {
      name: 'unknown memory, unknown cores',
      snapshot: { deviceMemoryGiB: null, hardwareConcurrency: null },
      tier: 'mobile',
      reasons: ['cores-unknown'],
    },
    {
      name: 'unknown memory, 16 cores',
      snapshot: { deviceMemoryGiB: null, hardwareConcurrency: 16 },
      tier: 'desktop',
      reasons: [],
    },
    {
      name: 'low memory and few cores report both',
      snapshot: { deviceMemoryGiB: 2, hardwareConcurrency: 2 },
      tier: 'mobile',
      reasons: ['device-memory-low', 'cores-low'],
    },
    // adapter labelling
    {
      name: 'a labelled fallback adapter',
      snapshot: { gpu: availableGpu({ isFallbackAdapter: true }) },
      tier: 'mobile',
      reasons: ['software-adapter'],
    },
    {
      name: 'an adapter that does not say whether it is a fallback, with a hardware name',
      snapshot: { gpu: availableGpu({ isFallbackAdapter: null }) },
      tier: 'desktop',
      reasons: [],
    },
    {
      name: 'an unlabelled SwiftShader adapter, named in the description',
      snapshot: { gpu: availableGpu({ isFallbackAdapter: false, description: 'SwiftShader Device (Subzero)' }) },
      tier: 'mobile',
      reasons: ['software-adapter-name'],
    },
    {
      name: 'a software adapter named in the architecture, in mixed case',
      snapshot: { gpu: availableGpu({ isFallbackAdapter: null, architecture: 'SwiftShader' }) },
      tier: 'mobile',
      reasons: ['software-adapter-name'],
    },
    {
      name: 'llvmpipe named in the vendor',
      snapshot: { gpu: availableGpu({ vendor: 'llvmpipe' }) },
      tier: 'mobile',
      reasons: ['software-adapter-name'],
    },
    {
      name: 'lavapipe named in the description',
      snapshot: { gpu: availableGpu({ description: 'lavapipe (LLVM 15)' }) },
      tier: 'mobile',
      reasons: ['software-adapter-name'],
    },
    {
      name: 'Microsoft Basic Render Driver',
      snapshot: { gpu: availableGpu({ description: 'Microsoft Basic Render Driver' }) },
      tier: 'mobile',
      reasons: ['software-adapter-name'],
    },
    {
      name: 'a labelled and named software adapter reports both',
      snapshot: { gpu: availableGpu({ isFallbackAdapter: true, description: 'SwiftShader' }) },
      tier: 'mobile',
      reasons: ['software-adapter', 'software-adapter-name'],
    },
    {
      name: 'null adapter strings do not match',
      snapshot: { gpu: availableGpu({ vendor: null, architecture: null, description: null }) },
      tier: 'desktop',
      reasons: [],
    },
    // adapter limits
    {
      name: 'maxBufferSize exactly the desktop need (boundary)',
      snapshot: {
        gpu: availableGpu({
          limits: { adapterLimits: { maxBufferSize: 268435456, maxStorageBufferBindingSize: 268435456 } },
        }),
      },
      tier: 'desktop',
      reasons: [],
    },
    {
      name: 'maxBufferSize one byte short',
      snapshot: {
        gpu: availableGpu({
          limits: { adapterLimits: { maxBufferSize: 268435455, maxStorageBufferBindingSize: 2 * GIB } },
        }),
      },
      tier: 'mobile',
      reasons: ['adapter-limits-below-desktop-atlas'],
    },
    {
      name: 'maxStorageBufferBindingSize one byte short',
      snapshot: {
        gpu: availableGpu({
          limits: { adapterLimits: { maxBufferSize: 4 * GIB, maxStorageBufferBindingSize: 268435455 } },
        }),
      },
      tier: 'mobile',
      reasons: ['adapter-limits-below-desktop-atlas'],
    },
    {
      name: 'the WebGPU default storage binding (128 MiB) cannot hold the desktop atlas',
      snapshot: {
        gpu: availableGpu({
          limits: { adapterLimits: { maxBufferSize: 268435456, maxStorageBufferBindingSize: 134217728 } },
        }),
      },
      tier: 'mobile',
      reasons: ['adapter-limits-below-desktop-atlas'],
    },
    {
      name: 'a missing offer for one of the two limits',
      snapshot: { gpu: availableGpu({ limits: { adapterLimits: { maxBufferSize: 4 * GIB } } }) },
      tier: 'mobile',
      reasons: ['adapter-limits-unknown'],
    },
    {
      name: 'no offer at all',
      snapshot: { gpu: availableGpu({ limits: { adapterLimits: null } }) },
      tier: 'mobile',
      reasons: ['adapter-limits-unknown'],
    },
    {
      name: 'an adapter whose second device could not be made',
      snapshot: { gpu: availableGpu({ limits: null }) },
      tier: 'mobile',
      reasons: ['adapter-limits-unknown'],
    },
    {
      name: 'a device that granted less than was requested',
      snapshot: {
        gpu: availableGpu({
          limits: {
            limitMismatches: [{ name: 'maxStorageBufferBindingSize', requested: 268435456, granted: 134217728 }],
          },
        }),
      },
      tier: 'mobile',
      reasons: ['device-limits-mismatch'],
    },
    // no WebGPU: the atlas rules do not apply
    { name: 'no WebGPU, strong machine', snapshot: { gpu: { status: 'absent' } }, tier: 'desktop', reasons: [] },
    {
      name: 'WebGPU without an adapter, strong machine',
      snapshot: { gpu: { status: 'no-adapter' } },
      tier: 'desktop',
      reasons: [],
    },
    {
      name: 'WebGPU device failed, strong machine',
      snapshot: { gpu: { status: 'device-failed' } },
      tier: 'desktop',
      reasons: [],
    },
    {
      name: 'GPU status unknown, strong machine',
      snapshot: { gpu: { status: 'unknown' } },
      tier: 'desktop',
      reasons: [],
    },
    {
      name: 'no WebGPU and a weak machine',
      snapshot: { gpu: { status: 'absent' }, deviceMemoryGiB: 2 },
      tier: 'mobile',
      reasons: ['device-memory-low'],
    },
    {
      name: 'every rule at once, in rule order',
      snapshot: {
        deviceMemoryGiB: 1,
        hardwareConcurrency: null,
        gpu: availableGpu({ isFallbackAdapter: true, description: 'SwiftShader', limits: null }),
      },
      tier: 'mobile',
      reasons: [
        'software-adapter',
        'software-adapter-name',
        'adapter-limits-unknown',
        'device-memory-low',
        'cores-unknown',
      ],
    },
  ];

  for (const c of cases) {
    it(`${c.name}: ${c.tier}`, () => {
      const choice = chooseTier(makeSnapshot(c.snapshot));
      expect(choice.tier).toBe(c.tier);
      expect(choice.autoTier).toBe(c.tier);
      expect(choice.reasons).toEqual(c.reasons);
      expect(choice.source).toBe('auto');
    });
  }

  it('does not trust a core count that is not a whole number of at least 1', () => {
    for (const cores of [4.5, 8.5, Number.POSITIVE_INFINITY, Number.NaN, 0, -8, '8' as never]) {
      const choice = chooseTier(makeSnapshot({ hardwareConcurrency: cores }));
      expect(choice.reasons, String(cores)).toEqual(['cores-unknown']);
      expect(choice.inputs.hardwareConcurrency.value, String(cores)).toBeNull();
    }
  });

  it('reads a deviceMemory of zero or less as unknown, not as low', () => {
    for (const memory of [0, -4, Number.NaN, Number.POSITIVE_INFINITY, '8' as never]) {
      const choice = chooseTier(makeSnapshot({ deviceMemoryGiB: memory }));
      expect(choice.inputs.deviceMemory.use, String(memory)).toBe('unknown');
      expect(choice.inputs.deviceMemory.valueGiB, String(memory)).toBeNull();
      expect(choice.reasons, String(memory)).toEqual([]);
      // With no memory hint the stricter core minimum applies.
      expect(choice.inputs.hardwareConcurrency.minimum, String(memory)).toBe(8);
    }
  });

  it('reads a missing or empty snapshot as all unknown, which is mobile', () => {
    for (const snapshot of [null, undefined, {} as never]) {
      const choice = chooseTier(snapshot);
      expect(choice.tier).toBe('mobile');
      expect(choice.reasons).toEqual(['cores-unknown']);
      expect(choice.tileBudget).toBe(192);
    }
  });
});

describe('chooseTier: touch tablets without a memory hint (the iPad)', () => {
  // iPadOS Safari: a Macintosh-like user agent, no deviceMemory, 8 or more cores, maxTouchPoints 5.
  const ipad = (extra: Parameters<typeof makeSnapshot>[0] = {}) =>
    makeSnapshot({ deviceMemoryGiB: null, hardwareConcurrency: 8, maxTouchPoints: 5, ...extra });
  // Safari on a Mac: the same, but no touch screen.
  const macSafari = (extra: Parameters<typeof makeSnapshot>[0] = {}) =>
    makeSnapshot({ deviceMemoryGiB: null, hardwareConcurrency: 10, maxTouchPoints: 0, ...extra });

  it('judges an iPad-shaped machine mobile, for the touch reason alone', () => {
    const choice = chooseTier(ipad());
    expect(choice.tier).toBe('mobile');
    expect(choice.autoTier).toBe('mobile');
    expect(choice.source).toBe('auto');
    expect(choice.reasons).toEqual(['touch-device-without-memory-hint']);
    expect(choice.inputs.maxTouchPoints).toEqual({ value: 5, tabletMinimum: 2, use: 'touch-tablet-forces-mobile' });
    expect(choice.tileBudget).toBe(192);
    expect(choice.byteBudget).toBe(100663296);
  });

  it('keeps a Mac Safari-shaped machine (no touch, 10 cores) on desktop', () => {
    const choice = chooseTier(macSafari());
    expect(choice.tier).toBe('desktop');
    expect(choice.reasons).toEqual([]);
    expect(choice.inputs.maxTouchPoints).toEqual({ value: 0, tabletMinimum: 2, use: 'below-tablet-minimum' });
    expect(choice.tileBudget).toBe(512);
  });

  it('puts the boundary at 2 touch points: 0 and 1 stay desktop, 2 and more are mobile', () => {
    const expected: [number, 'desktop' | 'mobile', string][] = [
      [0, 'desktop', 'below-tablet-minimum'],
      [1, 'desktop', 'below-tablet-minimum'],
      [2, 'mobile', 'touch-tablet-forces-mobile'],
      [3, 'mobile', 'touch-tablet-forces-mobile'],
      [5, 'mobile', 'touch-tablet-forces-mobile'],
      [10, 'mobile', 'touch-tablet-forces-mobile'],
      [256, 'mobile', 'touch-tablet-forces-mobile'],
    ];
    for (const [touch, tier, use] of expected) {
      const choice = chooseTier(ipad({ maxTouchPoints: touch }));
      expect(choice.tier, String(touch)).toBe(tier);
      expect(choice.inputs.maxTouchPoints.use, String(touch)).toBe(use);
      expect(choice.reasons, String(touch)).toEqual(tier === 'mobile' ? ['touch-device-without-memory-hint'] : []);
    }
  });

  it('keeps a touch laptop on Chrome desktop-capable, because it reports its memory', () => {
    for (const touch of [2, 5, 10]) {
      for (const memory of [8, 16, 5]) {
        const choice = chooseTier(
          makeSnapshot({ deviceMemoryGiB: memory, hardwareConcurrency: 8, maxTouchPoints: touch })
        );
        expect(choice.tier, `${memory} GiB, ${touch} touch`).toBe('desktop');
        expect(choice.reasons, `${memory} GiB, ${touch} touch`).toEqual([]);
        expect(choice.inputs.maxTouchPoints, `${memory} GiB, ${touch} touch`).toEqual({
          value: touch,
          tabletMinimum: 2,
          use: 'memory-known-not-applied',
        });
      }
    }
  });

  it('does not let a known low memory figure hide behind touch: only the memory reason is given', () => {
    const choice = chooseTier(makeSnapshot({ deviceMemoryGiB: 4, hardwareConcurrency: 8, maxTouchPoints: 10 }));
    expect(choice.tier).toBe('mobile');
    expect(choice.reasons).toEqual(['device-memory-low']);
    expect(choice.inputs.maxTouchPoints.use).toBe('memory-known-not-applied');
  });

  it('behaves exactly as before for unknown touch points, with or without a memory hint', () => {
    const noHint = chooseTier(ipad({ maxTouchPoints: null }));
    expect(noHint.tier).toBe('desktop');
    expect(noHint.reasons).toEqual([]);
    expect(noHint.inputs.maxTouchPoints).toEqual({ value: null, tabletMinimum: 2, use: 'unknown' });
    const hint = chooseTier(makeSnapshot({ deviceMemoryGiB: 8, maxTouchPoints: null }));
    expect(hint.tier).toBe('desktop');
    expect(hint.inputs.maxTouchPoints.use).toBe('unknown');
    // Unknown is not zero and not a tablet: the same result as a snapshot without the field at all.
    const old = makeSnapshot({ deviceMemoryGiB: null }) as unknown as Record<string, unknown>;
    delete old.maxTouchPoints;
    expect(chooseTier(old as never)).toEqual(chooseTier(ipad({ maxTouchPoints: null })));
  });

  it('does not take a malformed touch count as a tablet', () => {
    // Negative, fractional, non-finite, and non-number values are unknown, so they cannot force mobile.
    for (const touch of [-1, -5, 1.5, 2.5, 5.5, Number.NaN, Number.POSITIVE_INFINITY, '5', true, [], {}] as never[]) {
      const choice = chooseTier(ipad({ maxTouchPoints: touch }));
      expect(choice.tier, String(touch)).toBe('desktop');
      expect(choice.reasons, String(touch)).toEqual([]);
      expect(choice.inputs.maxTouchPoints, String(touch)).toEqual({ value: null, tabletMinimum: 2, use: 'unknown' });
    }
  });

  it('judges a tablet mobile whether or not WebGPU is there, and whatever its adapter', () => {
    for (const gpu of [
      { status: 'absent' as const },
      { status: 'unknown' as const },
      { status: 'no-adapter' as const },
    ]) {
      const choice = chooseTier(ipad({ gpu }));
      expect(choice.tier, gpu.status).toBe('mobile');
      expect(choice.reasons, gpu.status).toEqual(['touch-device-without-memory-hint']);
    }
  });

  it('lists the touch reason after the rules before it, in rule order', () => {
    expect(chooseTier(ipad({ hardwareConcurrency: 4 })).reasons).toEqual([
      'cores-low-for-unknown-memory',
      'touch-device-without-memory-hint',
    ]);
    expect(chooseTier(ipad({ hardwareConcurrency: null })).reasons).toEqual([
      'cores-unknown',
      'touch-device-without-memory-hint',
    ]);
    expect(
      chooseTier(ipad({ gpu: availableGpu({ isFallbackAdapter: true, description: 'SwiftShader', limits: null }) }))
        .reasons
    ).toEqual([
      'software-adapter',
      'software-adapter-name',
      'adapter-limits-unknown',
      'touch-device-without-memory-hint',
    ]);
  });

  it('is overridden like every other rule, and still records why the rules said mobile', () => {
    const choice = chooseTier(ipad(), 'desktop');
    expect(choice.tier).toBe('desktop');
    expect(choice.source).toBe('override');
    expect(choice.autoTier).toBe('mobile');
    expect(choice.reasons).toEqual(['touch-device-without-memory-hint']);
    expect(choice.tileBudget).toBe(512);
    expect(chooseTier(macSafari(), 'mobile').tier).toBe('mobile');
  });

  it('feeds the telemetry tier, which stays a coarse desktop or mobile', () => {
    expect(telemetryTier(ipad())).toBe('mobile');
    expect(telemetryTier(macSafari())).toBe('desktop');
    expect(telemetryTier(makeSnapshot({ maxTouchPoints: 10 }))).toBe('desktop');
  });

  it('gives the same answer every time, through JSON, and without modifying a frozen snapshot', () => {
    const snapshot = deepFreeze(ipad());
    const first = JSON.stringify(chooseTier(snapshot));
    for (let i = 0; i < 50; i++) expect(JSON.stringify(chooseTier(snapshot))).toBe(first);
    expect(JSON.stringify(chooseTier(JSON.parse(JSON.stringify(snapshot))))).toBe(first);
  });

  it('states the rule constant', () => {
    expect(TIER_RULES.minTouchPointsForTablet).toBe(2);
  });
});

describe('chooseTier: the override', () => {
  it('wins on a strong machine and is recorded as the source', () => {
    const choice = chooseTier(makeSnapshot(), 'mobile');
    expect(choice.tier).toBe('mobile');
    expect(choice.source).toBe('override');
    expect(choice.autoTier).toBe('desktop');
    expect(choice.inputs.override).toBe('applied');
    expect(choice.tileBudget).toBe(192);
    expect(choice.byteBudget).toBe(100663296);
  });

  it('wins on a weak machine, and still records why the rules said mobile', () => {
    const choice = chooseTier(
      makeSnapshot({ deviceMemoryGiB: 2, gpu: availableGpu({ isFallbackAdapter: true }) }),
      'desktop'
    );
    expect(choice.tier).toBe('desktop');
    expect(choice.source).toBe('override');
    expect(choice.autoTier).toBe('mobile');
    expect(choice.reasons).toEqual(['software-adapter', 'device-memory-low']);
    expect(choice.tileBudget).toBe(512);
  });

  it('is applied when it equals the automatic choice, and still recorded as the source', () => {
    const choice = chooseTier(makeSnapshot(), 'desktop');
    expect(choice.source).toBe('override');
    expect(choice.tier).toBe('desktop');
  });

  it('ignores a value that is not a tier name, and records that it did', () => {
    for (const bad of ['huge', 'Desktop', '', 7, {}, true]) {
      const choice = chooseTier(makeSnapshot(), bad);
      expect(choice.tier).toBe('desktop');
      expect(choice.source).toBe('auto');
      expect(choice.inputs.override).toBe('invalid-ignored');
    }
  });

  it('treats null and undefined as no override', () => {
    for (const none of [null, undefined]) {
      const choice = chooseTier(makeSnapshot(), none);
      expect(choice.source).toBe('auto');
      expect(choice.inputs.override).toBe('none');
    }
    expect(chooseTier(makeSnapshot()).inputs.override).toBe('none');
  });

  it('does not lift the storage cap: a tiny quota still lowers the budget under an override', () => {
    const choice = chooseTier(makeSnapshot({ quotaBytes: 100 * MIB }), 'desktop');
    expect(choice.tier).toBe('desktop');
    expect(choice.tileBudget).toBe(100);
  });

  it('does not lift the storage cap for a mobile override either, and records that the quota set the budget', () => {
    const choice = chooseTier(makeSnapshot({ quotaBytes: 100 * MIB }), 'mobile');
    expect(choice.tier).toBe('mobile');
    expect(choice.source).toBe('override');
    expect(choice.tierTiles).toBe(192);
    expect(choice.tileBudget).toBe(100);
    expect(choice.budgetLoweredBy).toBe('quota');
  });
});

describe('chooseTier: the budget and the quota', () => {
  it('gives the full tier budget when the quota is the headless 10 GiB', () => {
    const choice = chooseTier(makeSnapshot());
    expect(choice).toMatchObject({
      tier: 'desktop',
      tileBudget: 512,
      byteBudget: 268435456,
      tierTiles: 512,
      tierBytes: 268435456,
      budgetLoweredBy: null,
      tileFloorApplied: false,
    });
    expect(choice.storage.basis).toBe('measured-capped');
  });

  it('gives the full budget when the quota is unknown, because the floor was chosen to allow it', () => {
    const choice = chooseTier(makeSnapshot({ quotaBytes: null }));
    expect(choice.tileBudget).toBe(512);
    expect(choice.budgetLoweredBy).toBeNull();
    expect(choice.storage.basis).toBe('unknown-floor');
    expect(choice.storage.softBytes).toBe(268435456);
  });

  it('fits desktop exactly at a 512 MiB quota and drops one tile just below it (boundary)', () => {
    expect(chooseTier(makeSnapshot({ quotaBytes: 536870912 })).tileBudget).toBe(512);
    const below = chooseTier(makeSnapshot({ quotaBytes: 536870911 }));
    expect(below.tileBudget).toBe(511);
    expect(below.budgetLoweredBy).toBe('quota');
    expect(below.byteBudget).toBe(511 * 524288);
  });

  it('lowers the budget to what the soft watermark can back', () => {
    const choice = chooseTier(makeSnapshot({ quotaBytes: 100 * MIB }));
    expect(choice.tileBudget).toBe(100);
    expect(choice.byteBudget).toBe(52428800);
    expect(choice.budgetLoweredBy).toBe('quota');
    expect(choice.tileFloorApplied).toBe(false);
    expect(choice.inputs.quota).toEqual({ quotaBytes: 104857600, basis: 'measured', lowersBudget: true });
  });

  it('never goes below the 16-tile floor, and says the floor set it', () => {
    for (const quota of [0, 1, 1 * MIB, 16 * MIB - 2]) {
      const choice = chooseTier(makeSnapshot({ quotaBytes: quota }));
      expect(choice.tileBudget).toBe(16);
      expect(choice.byteBudget).toBe(8388608);
      expect(choice.budgetLoweredBy).toBe('quota');
      expect(choice.tileFloorApplied).toBe(true);
    }
  });

  it('stops being floored exactly when the soft watermark backs 16 tiles (boundary)', () => {
    // Soft watermark = 0.5 * quota; 16 tiles = 8 MiB, so a 16 MiB quota backs exactly 16 and needs no floor.
    const below = chooseTier(makeSnapshot({ quotaBytes: 16 * MIB - 2 }));
    expect(below.tileBudget).toBe(16);
    expect(below.tileFloorApplied).toBe(true);
    const exact = chooseTier(makeSnapshot({ quotaBytes: 16 * MIB }));
    expect(exact.tileBudget).toBe(16);
    expect(exact.tileFloorApplied).toBe(false);
    expect(exact.budgetLoweredBy).toBe('quota');
    const above = chooseTier(makeSnapshot({ quotaBytes: 17 * MIB }));
    expect(above.tileBudget).toBe(17);
    expect(above.tileFloorApplied).toBe(false);
  });

  it('caps the mobile tier at its own 192 tiles, and drops it when the quota is under 192 MiB', () => {
    const mobile = makeSnapshot({ deviceMemoryGiB: 2 });
    expect(chooseTier(mobile).tileBudget).toBe(192);
    expect(chooseTier({ ...mobile, storage: { quotaBytes: 192 * MIB, usageBytes: 0 } }).tileBudget).toBe(192);
    expect(chooseTier({ ...mobile, storage: { quotaBytes: 192 * MIB - 2, usageBytes: 0 } }).tileBudget).toBe(191);
  });

  it('does not throw for a tiny, zero, negative or non-numeric quota', () => {
    for (const quota of [0, 1, -5, Number.NaN, 'big', null]) {
      const snapshot = { ...makeSnapshot(), storage: { quotaBytes: quota as never, usageBytes: null } };
      expect(() => chooseTier(snapshot)).not.toThrow();
      expect(chooseTier(snapshot).tileBudget).toBeGreaterThanOrEqual(16);
    }
  });
});

describe('chooseTier: how each input was used', () => {
  it('records the use of every input for a strong desktop', () => {
    expect(chooseTier(makeSnapshot()).inputs).toEqual({
      override: 'none',
      deviceMemory: { valueGiB: 8, use: 'above-low-threshold' },
      hardwareConcurrency: { value: 8, minimum: 4, use: 'meets-minimum' },
      maxTouchPoints: { value: 0, tabletMinimum: 2, use: 'memory-known-not-applied' },
      fallbackAdapter: { labelled: false, nameMatchesSoftware: false, use: 'not-software' },
      adapterLimits: {
        maxBufferSize: 4294967296,
        maxStorageBufferBindingSize: 2147483648,
        desktopNeedBytes: 268435456,
        deviceLimitMismatches: 0,
        use: 'holds-desktop-atlas',
      },
      quota: { quotaBytes: 10737418240, basis: 'measured-capped', lowersBudget: false },
      jsHeapLimit: { bytes: 3760193536, use: 'recorded-only' },
    });
  });

  it('records the use of every input for a weak machine without WebGPU', () => {
    const choice = chooseTier(
      makeSnapshot({ deviceMemoryGiB: null, hardwareConcurrency: 4, quotaBytes: null, gpu: { status: 'absent' } })
    );
    expect(choice.inputs).toEqual({
      override: 'none',
      deviceMemory: { valueGiB: null, use: 'unknown' },
      hardwareConcurrency: { value: 4, minimum: 8, use: 'below-minimum-forces-mobile' },
      maxTouchPoints: { value: 0, tabletMinimum: 2, use: 'below-tablet-minimum' },
      fallbackAdapter: { labelled: null, nameMatchesSoftware: false, use: 'not-applicable' },
      adapterLimits: {
        maxBufferSize: null,
        maxStorageBufferBindingSize: null,
        desktopNeedBytes: 268435456,
        deviceLimitMismatches: 0,
        use: 'not-applicable',
      },
      quota: { quotaBytes: null, basis: 'unknown-floor', lowersBudget: false },
      jsHeapLimit: { bytes: 3760193536, use: 'recorded-only' },
    });
  });

  it('takes no part in the choice: the JS heap limit changes nothing but its own record', () => {
    // Chromium reports 3586 MiB on the CI machine; Firefox and Safari report nothing. Neither may decide.
    const heaps: (number | null)[] = [null, 1, 64 * MIB, 512 * MIB, 3586 * MIB, 64 * GIB, Number.MAX_SAFE_INTEGER];
    const machines = [
      makeSnapshot(),
      makeSnapshot({ deviceMemoryGiB: 4 }),
      makeSnapshot({ deviceMemoryGiB: null, hardwareConcurrency: 8 }),
      makeSnapshot({ hardwareConcurrency: 2 }),
      makeSnapshot({ gpu: { status: 'absent' } }),
      makeSnapshot({ gpu: availableGpu({ isFallbackAdapter: true }) }),
      makeSnapshot({ quotaBytes: 100 * MIB }),
    ];
    for (const machine of machines) {
      const reference = chooseTier({ ...machine, jsHeapLimitBytes: null });
      for (const heap of heaps) {
        const choice = chooseTier({ ...machine, jsHeapLimitBytes: heap });
        const { jsHeapLimit, ...rest } = choice.inputs;
        const { jsHeapLimit: referenceHeap, ...referenceRest } = reference.inputs;
        expect(choice.tier, String(heap)).toBe(reference.tier);
        expect(choice.reasons, String(heap)).toEqual(reference.reasons);
        expect(choice.tileBudget, String(heap)).toBe(reference.tileBudget);
        expect(rest, String(heap)).toEqual(referenceRest);
        expect(referenceHeap).toEqual({ bytes: null, use: 'recorded-only' });
        expect(jsHeapLimit).toEqual({ bytes: heap, use: 'recorded-only' });
      }
    }
  });

  it('records an unusable JS heap limit as unknown', () => {
    for (const heap of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '3586' as never, undefined as never]) {
      const choice = chooseTier({ ...makeSnapshot(), jsHeapLimitBytes: heap });
      expect(choice.inputs.jsHeapLimit, String(heap)).toEqual({ bytes: null, use: 'recorded-only' });
    }
  });

  it('records a low memory hint, a software adapter and a limits mismatch as the inputs that forced mobile', () => {
    const choice = chooseTier(
      makeSnapshot({
        deviceMemoryGiB: 4,
        gpu: availableGpu({
          isFallbackAdapter: true,
          limits: { limitMismatches: [{ name: 'maxBufferSize', requested: 1, granted: 0 }] },
        }),
      })
    );
    expect(choice.inputs.deviceMemory.use).toBe('low-forces-mobile');
    expect(choice.inputs.fallbackAdapter.use).toBe('software-forces-mobile');
    expect(choice.inputs.adapterLimits.use).toBe('device-mismatch-forces-mobile');
    expect(choice.inputs.adapterLimits.deviceLimitMismatches).toBe(1);
  });

  it('records unknown cores as forcing mobile', () => {
    const choice = chooseTier(makeSnapshot({ hardwareConcurrency: null }));
    expect(choice.inputs.hardwareConcurrency).toEqual({ value: null, minimum: 4, use: 'unknown-forces-mobile' });
  });

  it('records the offered limits that were too small', () => {
    const choice = chooseTier(
      makeSnapshot({
        gpu: availableGpu({ limits: { adapterLimits: { maxBufferSize: 1, maxStorageBufferBindingSize: 2 } } }),
      })
    );
    expect(choice.inputs.adapterLimits).toMatchObject({
      maxBufferSize: 1,
      maxStorageBufferBindingSize: 2,
      use: 'below-desktop-atlas-forces-mobile',
    });
  });

  it('keeps vendor, architecture and description out of the whole choice', () => {
    const text = JSON.stringify(
      chooseTier(
        makeSnapshot({ gpu: availableGpu({ vendor: 'zzvendor', architecture: 'zzarch', description: 'zzdesc' }) })
      )
    );
    for (const secret of ['zzvendor', 'zzarch', 'zzdesc', 'nvidia']) expect(text).not.toContain(secret);
  });
});

describe('chooseTier: determinism and safety', () => {
  it('returns the same tier, budget and record for the same snapshot, every time', () => {
    const snapshot = makeSnapshot({ quotaBytes: 300 * MIB, deviceMemoryGiB: 8 });
    const first = JSON.stringify(chooseTier(snapshot));
    for (let i = 0; i < 200; i++) expect(JSON.stringify(chooseTier(snapshot))).toBe(first);
  });

  it('gives the same answer for a snapshot that went through JSON, and whatever its key order', () => {
    const snapshot = makeSnapshot({ quotaBytes: 300 * MIB });
    const viaJson = JSON.parse(JSON.stringify(snapshot));
    const reordered = Object.fromEntries(Object.entries(snapshot).reverse());
    const expected = JSON.stringify(chooseTier(snapshot));
    expect(JSON.stringify(chooseTier(viaJson))).toBe(expected);
    expect(JSON.stringify(chooseTier(reordered as never))).toBe(expected);
  });

  it('does not modify its input, which may be frozen', () => {
    const frozen = deepFreeze(makeSnapshot());
    expect(() => chooseTier(frozen, 'mobile')).not.toThrow();
  });

  it('does not share state between calls', () => {
    const a = chooseTier(makeSnapshot());
    a.reasons.push('cores-low');
    a.inputs.deviceMemory.valueGiB = 99;
    expect(chooseTier(makeSnapshot()).reasons).toEqual([]);
    expect(chooseTier(makeSnapshot()).inputs.deviceMemory.valueGiB).toBe(8);
  });

  it('does not throw on malformed snapshots', () => {
    const malformed: unknown[] = [
      { gpu: { status: 'available' } },
      { gpu: { status: 'available', limits: 5, adapter: 5, isFallbackAdapter: 'yes' } },
      { gpu: { status: 'available', adapter: { vendor: 5 }, limits: { adapterLimits: 'x', limitMismatches: 'y' } } },
      { deviceMemoryGiB: 'eight', hardwareConcurrency: '8', storage: null },
      { storage: 5 },
      5,
      'x',
      [],
    ];
    for (const value of malformed) expect(() => chooseTier(value as never)).not.toThrow();
    expect(chooseTier({ gpu: { status: 'available' } } as never).tier).toBe('mobile');
  });
});

describe('telemetryTier', () => {
  it('is only ever desktop or mobile', () => {
    expect(telemetryTier(makeSnapshot())).toBe('desktop');
    expect(telemetryTier(makeSnapshot({ deviceMemoryGiB: 2 }))).toBe('mobile');
    expect(telemetryTier(null)).toBe('mobile');
  });

  it('reflects an override, because that is the tier in use', () => {
    expect(telemetryTier(makeSnapshot(), 'mobile')).toBe('mobile');
    expect(telemetryTier(makeSnapshot({ deviceMemoryGiB: 2 }), 'desktop')).toBe('desktop');
  });
});
