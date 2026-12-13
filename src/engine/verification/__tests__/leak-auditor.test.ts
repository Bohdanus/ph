import { describe, expect, it } from 'vitest';

import {
  AllocationLedger,
  auditOperations,
  bufferBytes,
  compareSnapshots,
  instrumentDevice,
  textureBytes,
  type InstrumentableDevice,
} from '../leak-auditor.ts';

/**
 * Expected byte counts are written out by hand from the formula in the file comment, never read back
 * from the code: `width * height * layers * samples * bytesPerTexel`, summed over mip levels.
 */
describe('textureBytes', () => {
  it("sizes one atlas tile, 256 x 256 rgba16float, as 524,288 bytes (the tier table's tile)", () => {
    expect(textureBytes({ size: [256, 256], format: 'rgba16float' })).toBe(524_288);
  });

  it('knows the bytes per texel of the formats the harness uses', () => {
    const one = (format: string) => textureBytes({ size: [1, 1], format });
    expect(one('r8unorm')).toBe(1);
    expect(one('rg8unorm')).toBe(2);
    expect(one('r16float')).toBe(2);
    expect(one('rgba8unorm')).toBe(4);
    expect(one('bgra8unorm')).toBe(4);
    expect(one('r32float')).toBe(4);
    expect(one('r32uint')).toBe(4);
    expect(one('rg16float')).toBe(4);
    expect(one('rgba16float')).toBe(8);
    expect(one('rg32float')).toBe(8);
    expect(one('rgba32float')).toBe(16);
    expect(one('depth32float')).toBe(4);
    expect(one('stencil8')).toBe(1);
  });

  it('counts array layers: 256 x 256 x 4 rgba32float is 4,194,304 bytes', () => {
    expect(textureBytes({ size: [256, 256, 4], format: 'rgba32float' })).toBe(4_194_304);
    expect(textureBytes({ size: { width: 256, height: 256, depthOrArrayLayers: 4 }, format: 'rgba32float' })).toBe(
      4_194_304
    );
  });

  it('sums the mip chain: 256 x 256 rgba8unorm with 9 levels is 87,381 texels * 4 = 349,524 bytes', () => {
    // 65536 + 16384 + 4096 + 1024 + 256 + 64 + 16 + 4 + 1 = 87381.
    expect(textureBytes({ size: [256, 256], format: 'rgba8unorm', mipLevelCount: 9 })).toBe(349_524);
    expect(textureBytes({ size: [256, 256], format: 'rgba8unorm', mipLevelCount: 1 })).toBe(262_144);
  });

  it('never lets a mip level collapse to zero: a 4 x 1 texture keeps width 1 at the last level', () => {
    // Levels: 4 x 1, 2 x 1, 1 x 1 = 4 + 2 + 1 = 7 texels of r8unorm.
    expect(textureBytes({ size: [4, 1], format: 'r8unorm', mipLevelCount: 3 })).toBe(7);
    // The same on the other side: 1 x 4 has levels 1 x 4, 1 x 2, 1 x 1 = 4 + 2 + 1 = 7 texels, width never 0.
    expect(textureBytes({ size: [1, 4], format: 'r8unorm', mipLevelCount: 3 })).toBe(7);
    // And a 1 x 1 texture asked for 3 levels (more than it has) still counts width 1, height 1 at each: 3 texels.
    expect(textureBytes({ size: [1, 1], format: 'r8unorm', mipLevelCount: 3 })).toBe(3);
  });

  it('multiplies by the sample count: 8 x 8 rgba8unorm at 4 samples is 1024 bytes', () => {
    expect(textureBytes({ size: [8, 8], format: 'rgba8unorm', sampleCount: 4 })).toBe(1024);
  });

  it('halves the depth of a 3d texture per level: 4 x 4 x 4 r32float, 3 levels, is (64 + 8 + 1) * 4 = 292', () => {
    expect(textureBytes({ size: [4, 4, 4], format: 'r32float', mipLevelCount: 3, dimension: '3d' })).toBe(292);
    // The same size as a 2d array keeps its 4 layers at every level: (16 + 4 + 1) * 4 layers * 4 bytes.
    expect(textureBytes({ size: [4, 4, 4], format: 'r32float', mipLevelCount: 3 })).toBe(336);
  });

  it('ignores height and depth for a 1d texture', () => {
    expect(textureBytes({ size: [100, 9, 9], format: 'r8unorm', dimension: '1d' })).toBe(100);
  });

  it('accepts a size with only a width, as a 1d texture descriptor may give', () => {
    expect(textureBytes({ size: [10], format: 'r8unorm' })).toBe(10);
    expect(textureBytes({ size: { width: 10 }, format: 'r8unorm' })).toBe(10);
  });

  it('is null, never a guess, for formats with no fixed size and for names it does not know', () => {
    for (const format of [
      'bc1-rgba-unorm',
      'etc2-rgb8unorm',
      'astc-4x4-unorm',
      'depth24plus',
      'depth24plus-stencil8',
      'depth32float-stencil8',
      'made-up',
    ]) {
      expect(textureBytes({ size: [4, 4], format }), format).toBeNull();
    }
  });

  it('is null for a size, mip count, sample count or dimension that is not valid', () => {
    expect(textureBytes({ size: [0, 4], format: 'r8unorm' })).toBeNull();
    expect(textureBytes({ size: [4, -1], format: 'r8unorm' })).toBeNull();
    expect(textureBytes({ size: [4.5, 4], format: 'r8unorm' })).toBeNull();
    expect(textureBytes({ size: [Number.NaN, 4], format: 'r8unorm' })).toBeNull();
    expect(textureBytes({ size: undefined, format: 'r8unorm' })).toBeNull();
    expect(textureBytes({ size: null, format: 'r8unorm' })).toBeNull();
    expect(textureBytes({ size: '4x4', format: 'r8unorm' })).toBeNull();
    expect(textureBytes({ size: [4, 4], format: 'r8unorm', mipLevelCount: 0 })).toBeNull();
    expect(textureBytes({ size: [4, 4], format: 'r8unorm', mipLevelCount: 1.5 })).toBeNull();
    expect(textureBytes({ size: [4, 4], format: 'r8unorm', sampleCount: 1.5 })).toBeNull();
    expect(textureBytes({ size: [4, 4], format: 'r8unorm', sampleCount: 0 })).toBeNull();
    expect(textureBytes({ size: [4, 4], format: 'r8unorm', dimension: '4d' })).toBeNull();
  });
});

describe('bufferBytes', () => {
  it('is the size as requested', () => {
    expect(bufferBytes({ size: 16 })).toBe(16);
    expect(bufferBytes({ size: 0 })).toBe(0);
    expect(bufferBytes({ size: 268_435_456 })).toBe(268_435_456);
  });

  it('is null for a size that is not a non-negative integer', () => {
    for (const size of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '16', undefined, null, { size: 16 }, [16]]) {
      expect(bufferBytes({ size }), String(size)).toBeNull();
    }
  });
});

describe('AllocationLedger', () => {
  it('counts what is allocated and what is released, by kind', () => {
    const ledger = new AllocationLedger();
    const a = ledger.allocate('texture', 100);
    ledger.allocate('buffer', 40);
    ledger.allocate('buffer', 8);
    expect(ledger.snapshot()).toMatchObject({
      createdCount: 3,
      destroyedCount: 0,
      liveCount: 3,
      liveBytes: 148,
      unknownLiveCount: 0,
      peakLiveBytes: 148,
      byKind: { texture: { liveCount: 1, liveBytes: 100 }, buffer: { liveCount: 2, liveBytes: 48 } },
    });
    expect(ledger.release(a)).toBe(true);
    expect(ledger.snapshot()).toMatchObject({
      createdCount: 3,
      destroyedCount: 1,
      liveCount: 2,
      liveBytes: 48,
      peakLiveBytes: 148,
      byKind: { texture: { liveCount: 0, liveBytes: 0 }, buffer: { liveCount: 2, liveBytes: 48 } },
    });
  });

  it('counts a double release once and ignores an id it never issued', () => {
    const ledger = new AllocationLedger();
    const id = ledger.allocate('buffer', 10);
    expect(ledger.release(id)).toBe(true);
    expect(ledger.release(id)).toBe(false);
    expect(ledger.release(999)).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ createdCount: 1, destroyedCount: 1, liveCount: 0, liveBytes: 0 });
  });

  it('counts a resource of unknown size as live but not in bytes, and says how many', () => {
    const ledger = new AllocationLedger();
    const unknown = ledger.allocate('texture', null);
    ledger.allocate('texture', 64);
    expect(ledger.snapshot()).toMatchObject({ liveCount: 2, liveBytes: 64, unknownLiveCount: 1 });
    ledger.release(unknown);
    expect(ledger.snapshot()).toMatchObject({ liveCount: 1, liveBytes: 64, unknownLiveCount: 0 });
  });

  it('releaseAll frees everything live and reports how many', () => {
    const ledger = new AllocationLedger();
    const first = ledger.allocate('texture', 1);
    ledger.allocate('buffer', 2);
    ledger.allocate('buffer', null);
    ledger.release(first);
    expect(ledger.releaseAll()).toBe(2);
    expect(ledger.snapshot()).toMatchObject({ liveCount: 0, liveBytes: 0, unknownLiveCount: 0, destroyedCount: 3 });
    expect(ledger.releaseAll()).toBe(0);
  });

  it('keeps the peak after the live total falls, and lists live entries with their labels', () => {
    const ledger = new AllocationLedger();
    const big = ledger.allocate('buffer', 1000, 'big');
    ledger.allocate('texture', 10, 'small');
    ledger.release(big);
    expect(ledger.snapshot().peakLiveBytes).toBe(1010);
    expect(ledger.liveEntries()).toEqual([{ id: 2, kind: 'texture', bytes: 10, label: 'small' }]);
  });

  it('hands back a snapshot that later changes do not alter', () => {
    const ledger = new AllocationLedger();
    ledger.allocate('buffer', 5);
    const before = ledger.snapshot();
    ledger.allocate('buffer', 5);
    ledger.allocate('texture', null);
    expect(before).toEqual({
      createdCount: 1,
      destroyedCount: 0,
      liveCount: 1,
      liveBytes: 5,
      unknownLiveCount: 0,
      peakLiveBytes: 5,
      byKind: { texture: { liveCount: 0, liveBytes: 0 }, buffer: { liveCount: 1, liveBytes: 5 } },
    });
  });
});

describe('compareSnapshots', () => {
  const snapshotOf = (build: (ledger: AllocationLedger) => void) => {
    const ledger = new AllocationLedger();
    build(ledger);
    return ledger.snapshot();
  };
  const empty = snapshotOf(() => {});

  it('reports no leak when nothing is left over', () => {
    const verdict = compareSnapshots(empty, empty);
    expect(verdict).toMatchObject({ leaked: false, deltaCount: 0, deltaBytes: 0, message: '' });
  });

  it('reports a leaked texture with its count, its kind and its bytes', () => {
    const after = snapshotOf((l) => l.allocate('texture', 524_288));
    const verdict = compareSnapshots(empty, after);
    expect(verdict).toMatchObject({
      leaked: true,
      deltaCount: 1,
      deltaBytes: 524_288,
      deltaTextures: 1,
      deltaBuffers: 0,
    });
    expect(verdict.message).toBe('leaked 1 live resource(s) (1 texture(s), 0 buffer(s)) and 524288 byte(s)');
  });

  it('catches a leaked resource of unknown size by count alone', () => {
    const after = snapshotOf((l) => l.allocate('texture', null));
    expect(compareSnapshots(empty, after)).toMatchObject({ leaked: true, deltaCount: 1, deltaBytes: 0 });
  });

  it('measures against the starting point, not zero: resources that were already live are not a leak', () => {
    const before = snapshotOf((l) => l.allocate('buffer', 100));
    const after = snapshotOf((l) => l.allocate('buffer', 100));
    expect(compareSnapshots(before, after).leaked).toBe(false);
  });

  it('honours an allowance exactly: equal is allowed, one over is a leak', () => {
    const after = snapshotOf((l) => {
      l.allocate('buffer', 100);
      l.allocate('buffer', 50);
    });
    expect(compareSnapshots(empty, after, { count: 2, bytes: 150 }).leaked).toBe(false);
    expect(compareSnapshots(empty, after, { count: 1, bytes: 150 }).leaked).toBe(true);
    expect(compareSnapshots(empty, after, { count: 2, bytes: 149 }).leaked).toBe(true);
  });

  it('an allowance that names only one field leaves the other at zero', () => {
    const after = snapshotOf((l) => {
      l.allocate('buffer', 100);
      l.allocate('buffer', 50);
    });
    // Only a count allowance: the 150 leaked bytes are still over the default byte allowance of 0.
    expect(compareSnapshots(empty, after, { count: 2 }).leaked).toBe(true);
    // Only a byte allowance: the 2 leaked resources are still over the default count allowance of 0.
    expect(compareSnapshots(empty, after, { bytes: 150 }).leaked).toBe(true);
    expect(compareSnapshots(empty, after, {}).leaked).toBe(true);
    // A resource of unknown size leaks no bytes, so a count allowance alone is enough for it.
    const unknown = snapshotOf((l) => l.allocate('texture', null));
    expect(compareSnapshots(empty, unknown, { count: 1 }).leaked).toBe(false);
  });

  it('is not a leak when the run freed more than it allocated', () => {
    const before = snapshotOf((l) => l.allocate('buffer', 100));
    const verdict = compareSnapshots(before, empty);
    expect(verdict).toMatchObject({ leaked: false, deltaCount: -1, deltaBytes: -100 });
  });
});

describe('auditOperations', () => {
  const texture = { size: [64, 64] as [number, number], format: 'rgba16float' }; // 32,768 bytes

  it('passes 200 iterations that each allocate and destroy', async () => {
    const ledger = new AllocationLedger();
    const result = await auditOperations(
      ledger,
      () => {
        const t = ledger.allocate('texture', textureBytes(texture));
        const b = ledger.allocate('buffer', 256);
        ledger.release(t);
        ledger.release(b);
      },
      200
    );
    expect(result).toMatchObject({ leaked: false, iterations: 200, deltaCount: 0, deltaBytes: 0 });
    expect(result.after.createdCount).toBe(400);
    expect(result.after.destroyedCount).toBe(400);
    expect(result.peakLiveBytes).toBe(32_768 + 256);
  });

  it('negative control: catches a texture leaked on a single iteration out of 200', async () => {
    const ledger = new AllocationLedger();
    const result = await auditOperations(
      ledger,
      (i) => {
        const t = ledger.allocate('texture', textureBytes(texture));
        if (i !== 117) ledger.release(t);
      },
      200
    );
    expect(result.leaked).toBe(true);
    expect(result).toMatchObject({ deltaCount: 1, deltaBytes: 32_768, deltaTextures: 1 });
  });

  it('negative control: catches a leak of one buffer every 50 iterations', async () => {
    const ledger = new AllocationLedger();
    const result = await auditOperations(
      ledger,
      (i) => {
        const id = ledger.allocate('buffer', 1024);
        if (i % 50 !== 0) ledger.release(id);
      },
      200
    );
    expect(result).toMatchObject({ leaked: true, deltaCount: 4, deltaBytes: 4096, deltaBuffers: 4 });
  });

  it('awaits an asynchronous operation before measuring', async () => {
    const ledger = new AllocationLedger();
    const result = await auditOperations(
      ledger,
      async () => {
        const id = ledger.allocate('buffer', 8);
        await Promise.resolve();
        ledger.release(id);
      },
      5
    );
    expect(result.leaked).toBe(false);
  });

  it('passes the iteration index to the operation, from 0, in order', async () => {
    const seen: number[] = [];
    await auditOperations(new AllocationLedger(), (i) => void seen.push(i), 4);
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it('zero iterations measure nothing and so leak nothing', async () => {
    const result = await auditOperations(
      new AllocationLedger(),
      () => {
        throw new Error('must not run');
      },
      0
    );
    expect(result).toMatchObject({ leaked: false, iterations: 0 });
  });

  it('rejects when an operation throws: a failing run cannot read as a clean one', async () => {
    const ledger = new AllocationLedger();
    await expect(
      auditOperations(
        ledger,
        (i) => {
          if (i === 2) throw new Error('boom');
        },
        5
      )
    ).rejects.toThrow('boom');
  });

  it('rejects when an asynchronous operation rejects, after the earlier iterations ran', async () => {
    const ledger = new AllocationLedger();
    const seen: number[] = [];
    await expect(
      auditOperations(
        ledger,
        async (i) => {
          seen.push(i);
          await Promise.resolve();
          if (i === 3) throw new Error('late boom');
        },
        10
      )
    ).rejects.toThrow('late boom');
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it('catches a leak on the very first and on the very last of 200 iterations', async () => {
    for (const leaking of [0, 199]) {
      const ledger = new AllocationLedger();
      const result = await auditOperations(
        ledger,
        (i) => {
          const id = ledger.allocate('buffer', 64);
          if (i !== leaking) ledger.release(id);
        },
        200
      );
      expect(result, `iteration ${leaking}`).toMatchObject({ leaked: true, deltaCount: 1, deltaBytes: 64 });
    }
  });

  it('reports the peak of THIS run, not of everything the ledger ever held', async () => {
    const ledger = new AllocationLedger();
    ledger.release(ledger.allocate('buffer', 1000)); // an earlier, larger peak
    expect(ledger.snapshot().peakLiveBytes).toBe(1000);
    const result = await auditOperations(
      ledger,
      () => {
        ledger.release(ledger.allocate('buffer', 10));
      },
      3
    );
    expect(result.peakLiveBytes).toBe(10);
    // What was already live when the run began counts toward its peak.
    const held = new AllocationLedger();
    held.allocate('buffer', 500);
    const second = await auditOperations(held, () => void held.release(held.allocate('buffer', 10)), 2);
    expect(second.peakLiveBytes).toBe(510);
    // A run that allocates nothing still peaked at what was live when it began.
    const idle = await auditOperations(held, () => {}, 2);
    expect(idle.peakLiveBytes).toBe(500);
  });

  it('applies an allowance', async () => {
    const ledger = new AllocationLedger();
    const result = await auditOperations(ledger, () => void ledger.allocate('buffer', 10), 3, { count: 3, bytes: 30 });
    expect(result.leaked).toBe(false);
  });
});

/** A device whose resources check `this`, the way a real GPUTexture does. */
class FakeResource {
  destroyed = 0;
  readonly #brand = true;
  destroy() {
    if (!this.#brand) throw new TypeError('illegal invocation');
    this.destroyed += 1;
  }
}

class FakeDevice implements InstrumentableDevice {
  destroyed = 0;
  created: FakeResource[] = [];
  createTexture(_descriptor: never): FakeResource {
    const resource = new FakeResource();
    this.created.push(resource);
    return resource;
  }
  createBuffer(_descriptor: never): FakeResource {
    const resource = new FakeResource();
    this.created.push(resource);
    return resource;
  }
  destroy() {
    this.destroyed += 1;
  }
}

const tex = (format: string, w = 4, h = 4, label?: string) => ({ size: [w, h], format, label }) as never;
const buf = (size: number) => ({ size, usage: 0 }) as never;

describe('instrumentDevice', () => {
  it('records each allocation with its computed bytes and returns the real resource', () => {
    const device = new FakeDevice();
    const { ledger } = instrumentDevice(device);
    const texture = device.createTexture(tex('rgba8unorm', 4, 4));
    const buffer = device.createBuffer(buf(100));
    expect(device.created).toEqual([texture, buffer]);
    expect(ledger.snapshot()).toMatchObject({
      liveCount: 2,
      liveBytes: 64 + 100,
      byKind: { texture: { liveCount: 1, liveBytes: 64 }, buffer: { liveCount: 1, liveBytes: 100 } },
    });
  });

  it('marks a resource released when it is destroyed, calls the real destroy once, and keeps `this`', () => {
    const device = new FakeDevice();
    const { ledger } = instrumentDevice(device);
    const texture = device.createTexture(tex('rgba8unorm'));
    texture.destroy();
    expect(texture.destroyed).toBe(1);
    expect(ledger.snapshot()).toMatchObject({ liveCount: 0, liveBytes: 0, destroyedCount: 1 });
  });

  it('does not count a second destroy of the same resource twice', () => {
    const device = new FakeDevice();
    const { ledger } = instrumentDevice(device);
    const a = device.createBuffer(buf(10));
    device.createBuffer(buf(20));
    a.destroy();
    a.destroy();
    expect(ledger.snapshot()).toMatchObject({ liveCount: 1, liveBytes: 20, destroyedCount: 1 });
  });

  it("a texture left undestroyed shows as a leak: the card's deliberately leaked texture", async () => {
    const device = new FakeDevice();
    const { ledger } = instrumentDevice(device);
    const result = await auditOperations(
      ledger,
      (i) => {
        const t = device.createTexture(tex('rgba16float', 256, 256, `tile-${i}`));
        if (i !== 7) t.destroy();
      },
      200
    );
    expect(result.leaked).toBe(true);
    expect(result).toMatchObject({ deltaCount: 1, deltaBytes: 524_288 });
    expect(ledger.liveEntries().map((e) => e.label)).toEqual(['tile-7']);
  });

  it('device.destroy() releases everything made through the wrapper and still destroys the device', () => {
    const device = new FakeDevice();
    const { ledger } = instrumentDevice(device);
    device.createTexture(tex('rgba8unorm'));
    device.createBuffer(buf(5));
    device.destroy();
    expect(device.destroyed).toBe(1);
    expect(ledger.snapshot()).toMatchObject({ liveCount: 0, destroyedCount: 2 });
  });

  it('records a resource of an unsizable format as live with unknown bytes', () => {
    const device = new FakeDevice();
    const { ledger } = instrumentDevice(device);
    device.createTexture(tex('bc1-rgba-unorm'));
    expect(ledger.snapshot()).toMatchObject({ liveCount: 1, liveBytes: 0, unknownLiveCount: 1 });
  });

  it("keeps the ledger it was given, and restore() puts the device's own methods back", () => {
    const device = new FakeDevice();
    const own = new AllocationLedger();
    const originalCreateTexture = device.createTexture;
    const { ledger, restore } = instrumentDevice(device, own);
    expect(ledger).toBe(own);
    expect(device.createTexture).not.toBe(originalCreateTexture);
    restore();
    expect(device.createTexture).toBe(originalCreateTexture);
    device.createTexture(tex('rgba8unorm'));
    expect(own.snapshot().createdCount).toBe(0);
  });

  it('does not see a resource made before it was instrumented', () => {
    const device = new FakeDevice();
    device.createTexture(tex('rgba8unorm'));
    const { ledger } = instrumentDevice(device);
    expect(ledger.snapshot().liveCount).toBe(0);
  });
});
