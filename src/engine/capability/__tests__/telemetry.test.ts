import { describe, expect, it, vi } from 'vitest';

import { takeCapabilitySnapshot } from '../snapshot.ts';
import {
  classifyDeviceLost,
  classifyGpuError,
  createTelemetry,
  isCrash,
  TELEMETRY_SCHEMA_VERSION,
  type CanvasLike,
  type TelemetryEvent,
} from '../telemetry.ts';
import { chooseTier, storageWatermarks, telemetryTier } from '../tiers.ts';
import { CI_LIKE_ADAPTER, FakeDevice, FakeGpu } from './fake-gpu.ts';
import { availableGpu, GIB, makeSnapshot } from './fixtures.ts';

const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

function collect() {
  const events: TelemetryEvent[] = [];
  return { events, sink: (event: TelemetryEvent) => events.push(event) };
}

const device = () => new FakeDevice({}, []);

class GPUValidationError {
  message = 'Validation error on NVIDIA GeForce RTX 3090';
}
class GPUOutOfMemoryError {
  message = 'out of memory on ampere';
}
class GPUInternalError {
  message = 'internal';
}

describe('classifyDeviceLost', () => {
  it('calls a destroyed device deliberate', () => {
    expect(classifyDeviceLost({ reason: 'destroyed', message: '' })).toEqual({ reason: 'destroyed', deliberate: true });
  });

  it('calls an unknown loss, a driver reset, not deliberate', () => {
    expect(classifyDeviceLost({ reason: 'unknown', message: 'reset' })).toEqual({
      reason: 'unknown',
      deliberate: false,
    });
  });

  it('reports any other reason as other and not deliberate, without echoing it', () => {
    for (const reason of ['gpu-process-crashed', 'Destroyed', 'DESTROYED', '', 'destroyed ', 7, null, {}]) {
      expect(classifyDeviceLost({ reason })).toEqual({ reason: 'other', deliberate: false });
    }
  });

  it('is not fooled by a message that says destroyed', () => {
    expect(classifyDeviceLost({ reason: 'unknown', message: 'destroyed' })).toEqual({
      reason: 'unknown',
      deliberate: false,
    });
  });

  it('treats a missing or malformed info as an unknown kind of loss, never as deliberate', () => {
    const hostile = {
      get reason(): string {
        throw new Error('boom');
      },
    };
    for (const bad of [undefined, null, 'destroyed', 5, [], {}, hostile]) {
      expect(classifyDeviceLost(bad)).toEqual({ reason: 'other', deliberate: false });
    }
  });
});

describe('classifyGpuError', () => {
  it('names the three GPUError kinds by class', () => {
    expect(classifyGpuError(new GPUValidationError())).toBe('validation');
    expect(classifyGpuError(new GPUOutOfMemoryError())).toBe('out-of-memory');
    expect(classifyGpuError(new GPUInternalError())).toBe('internal');
  });

  it('calls anything else other', () => {
    for (const bad of [new Error('x'), null, undefined, 5, 'GPUValidationError', {}, Object.create(null)]) {
      expect(classifyGpuError(bad)).toBe('other');
    }
  });

  it('does not throw for an object whose constructor lookup throws', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      }
    );
    expect(classifyGpuError(hostile)).toBe('other');
  });
});

describe('isCrash', () => {
  const base = { schema: 1 as const, tier: 'desktop' as const };
  it('is true for a device loss nobody asked for', () => {
    expect(isCrash({ ...base, type: 'device-lost', reason: 'unknown', deliberate: false })).toBe(true);
    expect(isCrash({ ...base, type: 'device-lost', reason: 'other', deliberate: false })).toBe(true);
  });
  it('is false for a deliberate teardown', () => {
    expect(isCrash({ ...base, type: 'device-lost', reason: 'destroyed', deliberate: true })).toBe(false);
  });
  it('is true for a lost canvas context', () => {
    expect(isCrash({ ...base, type: 'context-lost', surface: 'webgl' })).toBe(true);
    expect(isCrash({ ...base, type: 'context-lost', surface: 'canvas2d' })).toBe(true);
  });
  it('is false for errors, watermarks and tier changes', () => {
    expect(isCrash({ ...base, type: 'uncaptured-error', errorKind: 'validation' })).toBe(false);
    expect(isCrash({ ...base, type: 'quota-watermark', level: 'hard' })).toBe(false);
    expect(isCrash({ ...base, type: 'tier-change', from: null, source: 'auto' })).toBe(false);
  });
});

describe('watchDevice', () => {
  it('reports a deliberate device.destroy() as deliberate, and not as a crash', async () => {
    const { events, sink } = collect();
    const d = device();
    createTelemetry(sink, { tier: () => 'desktop' }).watchDevice(d);
    d.destroy();
    await settle();
    expect(events).toEqual([
      { schema: 1, tier: 'desktop', type: 'device-lost', reason: 'destroyed', deliberate: true },
    ]);
    expect(events.some(isCrash)).toBe(false);
  });

  it('reports a driver reset as a loss that is not deliberate and is a crash', async () => {
    const { events, sink } = collect();
    const d = device();
    createTelemetry(sink, { tier: () => 'mobile' }).watchDevice(d);
    d.loseNow('unknown', 'GPU process crashed on NVIDIA');
    await settle();
    expect(events).toEqual([{ schema: 1, tier: 'mobile', type: 'device-lost', reason: 'unknown', deliberate: false }]);
    expect(events.filter(isCrash)).toHaveLength(1);
  });

  it('separates the two when both happen on different devices', async () => {
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink);
    const a = device();
    const b = device();
    telemetry.watchDevice(a);
    telemetry.watchDevice(b);
    a.destroy();
    b.loseNow();
    await settle();
    expect(events.map((e) => e.type === 'device-lost' && e.deliberate)).toEqual([true, false]);
  });

  it('reports a lost device once', async () => {
    const { events, sink } = collect();
    const d = device();
    createTelemetry(sink).watchDevice(d);
    d.destroy();
    d.destroy();
    d.loseNow();
    await settle();
    expect(events).toHaveLength(1);
  });

  it('reports an uncaptured error by kind, without its message', async () => {
    const { events, sink } = collect();
    const d = device();
    createTelemetry(sink, { tier: () => 'desktop' }).watchDevice(d);
    d.fireError(new GPUValidationError());
    d.fireError(new GPUOutOfMemoryError());
    d.fireError(new GPUInternalError());
    d.fireError(new Error('something else'));
    expect(events.map((e) => e.type === 'uncaptured-error' && e.errorKind)).toEqual([
      'validation',
      'out-of-memory',
      'internal',
      'other',
    ]);
    expect(JSON.stringify(events)).not.toContain('NVIDIA');
    expect(JSON.stringify(events)).not.toContain('ampere');
  });

  it('reports an uncaptured error whose event has no error', async () => {
    const { events, sink } = collect();
    const d = device();
    createTelemetry(sink).watchDevice(d);
    d.fireError(undefined);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'uncaptured-error', errorKind: 'other' });
  });

  it('stops reporting after the returned function is called, for errors and for the loss', async () => {
    const { events, sink } = collect();
    const d = device();
    const stop = createTelemetry(sink).watchDevice(d);
    expect(d.listenerCount).toBe(1);
    stop();
    expect(d.listenerCount).toBe(0);
    d.fireError(new GPUValidationError());
    d.destroy();
    await settle();
    expect(events).toEqual([]);
  });

  it('listens with addEventListener and leaves a handler assigned to onuncapturederror alone', async () => {
    const { events, sink } = collect();
    const d = device();
    const own = vi.fn();
    d.onuncapturederror = own;
    createTelemetry(sink).watchDevice(d);
    expect(d.onuncapturederror).toBe(own);
    d.fireError(new GPUValidationError());
    expect(own).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
  });

  describe('a device without addEventListener', () => {
    function bare() {
      let resolve!: (info: unknown) => void;
      const lost = new Promise<unknown>((r) => {
        resolve = r;
      });
      return { lost, resolve, onuncapturederror: null as ((event: unknown) => void) | null };
    }

    it('uses the onuncapturederror property and chains nothing it did not own', async () => {
      const { events, sink } = collect();
      const d = bare();
      createTelemetry(sink).watchDevice(d);
      d.onuncapturederror?.({ error: new GPUInternalError() });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'uncaptured-error', errorKind: 'internal' });
    });

    it('restores the previous handler when stopped', () => {
      const { sink } = collect();
      const d = bare();
      const previous = vi.fn();
      d.onuncapturederror = previous;
      const stop = createTelemetry(sink).watchDevice(d);
      expect(d.onuncapturederror).not.toBe(previous);
      stop();
      expect(d.onuncapturederror).toBe(previous);
    });

    it('does not clobber a handler somebody else installed after it', () => {
      const { sink } = collect();
      const d = bare();
      const stop = createTelemetry(sink).watchDevice(d);
      const later = vi.fn();
      d.onuncapturederror = later;
      stop();
      expect(d.onuncapturederror).toBe(later);
    });

    it('still reports the loss', async () => {
      const { events, sink } = collect();
      const d = bare();
      createTelemetry(sink).watchDevice(d);
      d.resolve({ reason: 'destroyed' });
      await settle();
      expect(events).toMatchObject([{ type: 'device-lost', deliberate: true }]);
    });
  });

  it('survives a device whose lost promise rejects, or is not a promise', async () => {
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink);
    telemetry.watchDevice({ lost: Promise.reject(new Error('never in a browser')), addEventListener() {} });
    telemetry.watchDevice({ lost: undefined as never, addEventListener() {} });
    await settle();
    expect(events).toMatchObject([{ type: 'device-lost', reason: 'other', deliberate: false }]);
  });

  it('survives a device whose addEventListener throws', async () => {
    const { events, sink } = collect();
    const d = {
      lost: Promise.resolve<unknown>({ reason: 'unknown' }),
      addEventListener() {
        throw new Error('nope');
      },
    };
    expect(() => createTelemetry(sink).watchDevice(d)).not.toThrow();
    await settle();
    expect(events).toHaveLength(1);
  });

  it('survives a sink that throws, and keeps reporting to it', async () => {
    const seen: string[] = [];
    const sink = (event: TelemetryEvent) => {
      seen.push(event.type);
      throw new Error('sink failed');
    };
    const d = device();
    createTelemetry(sink).watchDevice(d);
    expect(() => d.fireError(new GPUValidationError())).not.toThrow();
    expect(() => d.fireError(new GPUValidationError())).not.toThrow();
    d.destroy();
    await settle();
    expect(seen).toEqual(['uncaptured-error', 'uncaptured-error', 'device-lost']);
  });

  it('attaches no tier when none is supplied, and when the supplier throws', async () => {
    const a = collect();
    const d1 = device();
    createTelemetry(a.sink).watchDevice(d1);
    d1.fireError(new GPUInternalError());
    const b = collect();
    const d2 = device();
    createTelemetry(b.sink, {
      tier: () => {
        throw new Error('tier');
      },
    }).watchDevice(d2);
    d2.fireError(new GPUInternalError());
    expect(a.events[0].tier).toBeNull();
    expect(b.events[0].tier).toBeNull();
  });

  it('reads the tier when the event happens, not when the device was watched', async () => {
    const { events, sink } = collect();
    let tier: 'desktop' | 'mobile' = 'desktop';
    const d = device();
    createTelemetry(sink, { tier: () => tier }).watchDevice(d);
    tier = 'mobile';
    d.fireError(new GPUInternalError());
    expect(events[0].tier).toBe('mobile');
  });
});

describe('watchCanvas', () => {
  function fakeCanvas() {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const canvas: CanvasLike & { fire(type: string, event?: unknown): void; count(type: string): number } = {
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(listener);
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      fire(type, event = {}) {
        for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
      },
      count: (type) => listeners.get(type)?.size ?? 0,
    };
    return canvas;
  }

  it('reports a lost WebGL context, and listens for webglcontextlost only', () => {
    const { events, sink } = collect();
    const canvas = fakeCanvas();
    createTelemetry(sink, { tier: () => 'desktop' }).watchCanvas(canvas, 'webgl');
    expect(canvas.count('webglcontextlost')).toBe(1);
    expect(canvas.count('contextlost')).toBe(0);
    canvas.fire('webglcontextlost');
    expect(events).toEqual([{ schema: 1, tier: 'desktop', type: 'context-lost', surface: 'webgl' }]);
    expect(events.filter(isCrash)).toHaveLength(1);
  });

  it('reports a lost 2D context, and listens for contextlost only', () => {
    const { events, sink } = collect();
    const canvas = fakeCanvas();
    createTelemetry(sink).watchCanvas(canvas, 'canvas2d');
    expect(canvas.count('contextlost')).toBe(1);
    expect(canvas.count('webglcontextlost')).toBe(0);
    canvas.fire('contextlost');
    expect(events).toMatchObject([{ type: 'context-lost', surface: 'canvas2d' }]);
  });

  it('does not prevent the default of an uncaptured error, so the browser still logs it', () => {
    const { events, sink } = collect();
    const d = device();
    createTelemetry(sink).watchDevice(d);
    const preventDefault = vi.fn();
    d.fireError(new GPUValidationError(), { preventDefault });
    expect(events).toHaveLength(1);
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('does not prevent the default, so the browser can still restore the context', () => {
    const { sink } = collect();
    const canvas = fakeCanvas();
    createTelemetry(sink).watchCanvas(canvas, 'webgl');
    const event = { preventDefault: vi.fn() };
    canvas.fire('webglcontextlost', event);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('reports nothing after it was stopped, even if the browser still calls the listener', () => {
    const { events, sink } = collect();
    let attached: ((event: unknown) => void) | undefined;
    const canvas: CanvasLike = {
      addEventListener(_type, listener) {
        attached = listener;
      },
      // A canvas that does not detach, as a hostile or broken host might.
      removeEventListener() {},
    };
    const stop = createTelemetry(sink).watchCanvas(canvas, 'webgl');
    attached?.({});
    expect(events).toHaveLength(1);
    stop();
    attached?.({});
    attached?.({});
    expect(events).toHaveLength(1);
  });

  it('stops reporting when stopped', () => {
    const { events, sink } = collect();
    const canvas = fakeCanvas();
    const stop = createTelemetry(sink).watchCanvas(canvas, 'webgl');
    stop();
    expect(canvas.count('webglcontextlost')).toBe(0);
    canvas.fire('webglcontextlost');
    expect(events).toEqual([]);
  });

  it('does not throw for a canvas that cannot take a listener, or cannot remove one', () => {
    const { events, sink } = collect();
    const broken: CanvasLike = {
      addEventListener() {
        throw new Error('no');
      },
    };
    const stop = createTelemetry(sink).watchCanvas(broken, 'webgl');
    expect(() => stop()).not.toThrow();
    const removeThrows: CanvasLike = {
      addEventListener() {},
      removeEventListener() {
        throw new Error('no');
      },
    };
    expect(() => createTelemetry(sink).watchCanvas(removeThrows, 'webgl')()).not.toThrow();
    expect(events).toEqual([]);
  });
});

describe('reportQuota', () => {
  const marks = storageWatermarks(GIB); // soft 536870912, hard 858993459

  it('reports each change of level once, in both directions', () => {
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink, { tier: () => 'desktop' });
    telemetry.reportQuota(0, marks);
    telemetry.reportQuota(536870911, marks);
    expect(events).toEqual([]);
    telemetry.reportQuota(536870912, marks);
    telemetry.reportQuota(600000000, marks);
    telemetry.reportQuota(858993459, marks);
    telemetry.reportQuota(900000000, marks);
    telemetry.reportQuota(100, marks);
    expect(events.map((e) => e.type === 'quota-watermark' && e.level)).toEqual(['soft', 'hard', 'ok']);
  });

  it('can jump from ok straight to hard', () => {
    const { events, sink } = collect();
    createTelemetry(sink).reportQuota(2 * GIB, marks);
    expect(events).toMatchObject([{ type: 'quota-watermark', level: 'hard' }]);
  });

  it('ignores usage it cannot read, and does not forget the last level', () => {
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink);
    telemetry.reportQuota(600000000, marks);
    telemetry.reportQuota(null, marks);
    telemetry.reportQuota(Number.NaN, marks);
    telemetry.reportQuota(600000001, marks);
    expect(events).toHaveLength(1);
  });

  it('carries the level and the tier, and no byte figures', () => {
    const { events, sink } = collect();
    createTelemetry(sink, { tier: () => 'mobile' }).reportQuota(700000000, marks);
    expect(events).toEqual([{ schema: 1, tier: 'mobile', type: 'quota-watermark', level: 'soft' }]);
    expect(JSON.stringify(events)).not.toContain('700000000');
    expect(JSON.stringify(events)).not.toContain('536870912');
  });
});

describe('reportTier', () => {
  it('reports the first tier, with no previous one, and then each change', () => {
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink, { tier: () => 'desktop' });
    telemetry.reportTier({ tier: 'desktop', source: 'auto' });
    telemetry.reportTier({ tier: 'desktop', source: 'override' });
    telemetry.reportTier({ tier: 'mobile', source: 'override' });
    telemetry.reportTier({ tier: 'desktop', source: 'auto' });
    expect(events).toEqual([
      { schema: 1, tier: 'desktop', type: 'tier-change', from: null, source: 'auto' },
      { schema: 1, tier: 'mobile', type: 'tier-change', from: 'desktop', source: 'override' },
      { schema: 1, tier: 'desktop', type: 'tier-change', from: 'mobile', source: 'auto' },
    ]);
  });

  it('puts the new tier on the event even when the supplier still returns the old one', () => {
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink, { tier: () => 'desktop' });
    telemetry.reportTier({ tier: 'mobile', source: 'auto' });
    expect(events[0].tier).toBe('mobile');
  });
});

describe('every event', () => {
  it('has schema 1', async () => {
    expect(TELEMETRY_SCHEMA_VERSION).toBe(1);
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink);
    const d = device();
    telemetry.watchDevice(d);
    d.fireError(new GPUInternalError());
    d.destroy();
    telemetry.reportQuota(2 * GIB, storageWatermarks(GIB));
    telemetry.reportTier({ tier: 'desktop', source: 'auto' });
    await settle();
    expect(events.length).toBe(4);
    for (const event of events) expect(event.schema).toBe(1);
  });
});

describe('privacy', () => {
  const FORBIDDEN = [
    'zz-vendor',
    'zz-architecture',
    'zz-description',
    'zz-driver-text',
    '12345',
    '8589934592',
    // The JS heap limit the snapshot records from performance.memory.
    '3760193536',
    // The touch input and the tier reason it can give: the tier is the only thing an event may say.
    'maxTouchPoints',
    'touch-device',
  ];

  it('puts none of the adapter identity or exact figures in any event', async () => {
    // No memory hint and 7 touch points: the touch rule, not memory, is what makes this machine mobile.
    const snapshot = makeSnapshot({
      deviceMemoryGiB: null,
      quotaBytes: 8589934592,
      usageBytes: 12345,
      jsHeapLimitBytes: 3760193536,
      maxTouchPoints: 7,
      gpu: availableGpu({ vendor: 'zz-vendor', architecture: 'zz-architecture', description: 'zz-description' }),
    });
    const tier = telemetryTier(snapshot);
    expect(tier).toBe('mobile');
    expect(chooseTier(snapshot).reasons).toEqual(['touch-device-without-memory-hint']);
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink, { tier: () => tier });
    const d = device();
    telemetry.watchDevice(d);
    d.fireError(Object.assign(new GPUValidationError(), { message: 'zz-driver-text zz-vendor' }));
    d.loseNow('unknown', 'zz-driver-text zz-architecture zz-description');
    const lostDevice = device();
    telemetry.watchDevice(lostDevice);
    lostDevice.loseNow('zz-driver-text-reason', 'zz-vendor');
    const canvas = {
      addEventListener(_type: string, listener: (event: unknown) => void) {
        listener({ statusMessage: 'zz-driver-text' });
      },
    };
    telemetry.watchCanvas(canvas, 'webgl');
    telemetry.reportQuota(12345, storageWatermarks(8589934592));
    telemetry.reportQuota(8589934592, storageWatermarks(8589934592));
    telemetry.reportTier({ tier, source: 'auto' });
    await settle();

    expect(events.length).toBeGreaterThanOrEqual(6);
    const text = JSON.stringify(events);
    for (const secret of FORBIDDEN) expect(text).not.toContain(secret);
  });

  it('keeps events to a fixed set of keys and values', async () => {
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink, { tier: () => 'desktop' });
    const d = device();
    telemetry.watchDevice(d);
    d.fireError(new GPUOutOfMemoryError());
    d.destroy();
    telemetry.watchCanvas(
      {
        addEventListener(_t, l) {
          l({});
        },
      },
      'canvas2d'
    );
    telemetry.reportQuota(2 * GIB, storageWatermarks(GIB));
    telemetry.reportTier({ tier: 'desktop', source: 'override' });
    await settle();
    const allowedKeys = [
      'deliberate',
      'errorKind',
      'from',
      'level',
      'reason',
      'schema',
      'source',
      'surface',
      'tier',
      'type',
    ];
    for (const event of events) {
      for (const key of Object.keys(event)) expect(allowedKeys).toContain(key);
      for (const value of Object.values(event)) {
        expect(['string', 'boolean', 'number', 'object']).toContain(typeof value);
        if (typeof value === 'string') expect(value.length).toBeLessThan(20);
      }
    }
  });

  it('matches every event to the exact schema of its type, with enumerated values only', async () => {
    // Per type: the fields beyond schema, tier and type, and every value each may take. A new field, or
    // a free-form string in an old one, fails here whatever text it carries.
    const SCHEMA: Record<string, Record<string, readonly unknown[]>> = {
      'uncaptured-error': { errorKind: ['validation', 'out-of-memory', 'internal', 'other'] },
      'device-lost': { reason: ['destroyed', 'unknown', 'other'], deliberate: [true, false] },
      'context-lost': { surface: ['webgl', 'canvas2d'] },
      'quota-watermark': { level: ['ok', 'soft', 'hard'] },
      'tier-change': { from: [null, 'desktop', 'mobile'], source: ['auto', 'override'] },
    };
    const { events, sink } = collect();
    const telemetry = createTelemetry(sink, { tier: () => 'mobile' });
    const hostile = Object.assign(new GPUValidationError(), { message: 'vendor-text', name: 'adapter-name' });
    const d1 = device();
    telemetry.watchDevice(d1);
    d1.fireError(hostile);
    d1.fireError({ constructor: { name: 'vendor-text' }, message: 'driver-text' });
    d1.loseNow('unknown', 'driver-text');
    const d2 = device();
    telemetry.watchDevice(d2);
    d2.loseNow('vendor-text-reason', 'driver-text');
    const d3 = device();
    telemetry.watchDevice(d3);
    d3.destroy();
    for (const surface of ['webgl', 'canvas2d'] as const) {
      telemetry.watchCanvas(
        {
          addEventListener(_type, listener) {
            listener({ statusMessage: 'driver-text' });
          },
        },
        surface
      );
    }
    telemetry.reportQuota(GIB, storageWatermarks(2 * GIB));
    telemetry.reportQuota(2 * GIB, storageWatermarks(2 * GIB));
    telemetry.reportTier({ tier: 'desktop', source: 'auto' });
    telemetry.reportTier({ tier: 'mobile', source: 'override' });
    await settle();

    expect(new Set(events.map((e) => e.type))).toEqual(new Set(Object.keys(SCHEMA)));
    for (const event of events) {
      const fields = SCHEMA[event.type];
      expect(Object.keys(event).sort(), event.type).toEqual(['schema', 'tier', 'type', ...Object.keys(fields)].sort());
      expect(event.schema).toBe(1);
      expect([null, 'desktop', 'mobile']).toContain(event.tier);
      for (const [field, allowed] of Object.entries(fields)) {
        expect(allowed, `${event.type}.${field}=${String((event as Record<string, unknown>)[field])}`).toContain(
          (event as Record<string, unknown>)[field]
        );
      }
    }
  });

  it('sends only desktop or mobile as the tier of a real snapshot, whatever the adapter', async () => {
    const gpu = new FakeGpu({
      ...CI_LIKE_ADAPTER,
      info: { vendor: 'zz-vendor', architecture: 'zz-architecture', description: 'zz-description' },
    });
    const snapshot = await takeCapabilitySnapshot({
      probe: { environment: 'window', gpu: gpu as unknown as GPU, hardwareConcurrency: 8, offscreenCanvas: true },
      deviceMemory: 8,
      crossOriginIsolated: false,
      sharedArrayBuffer: undefined,
      storage: { estimate: async () => ({ quota: 8589934592, usage: 12345 }) },
      locks: undefined,
    });
    // The snapshot itself holds the adapter identity (it stays in the process) ...
    expect(JSON.stringify(snapshot)).toContain('zz-vendor');
    // ... and the tier is the only thing derived from it that may leave.
    const tier = telemetryTier(snapshot);
    expect(['desktop', 'mobile']).toContain(tier);
    const { events, sink } = collect();
    createTelemetry(sink, { tier: () => tier }).reportTier({ tier, source: 'auto' });
    const text = JSON.stringify(events);
    for (const secret of ['zz-vendor', 'zz-architecture', 'zz-description', '12345', '8589934592']) {
      expect(text).not.toContain(secret);
    }
  });
});
