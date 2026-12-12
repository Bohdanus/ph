import { describe, expect, it } from 'vitest';

import type { CapabilityReport } from '../../backends/capabilities.ts';
import type { AcquisitionRecord } from '../device.ts';
import {
  buildCapabilitySnapshot,
  CAPABILITY_SNAPSHOT_VERSION,
  currentSnapshotEnvironment,
  emptyCapabilitySnapshot,
  gpuFeature,
  parseCapabilitySnapshot,
  takeCapabilitySnapshot,
  type SnapshotEnvironment,
  type SnapshotInputs,
} from '../snapshot.ts';
import { pipelineNeedsForTier } from '../tier-table.ts';
import { chooseTier } from '../tiers.ts';
import { CI_LIKE_ADAPTER, FakeGpu } from './fake-gpu.ts';
import { availableGpu, GIB, makeSnapshot, MIB } from './fixtures.ts';

const STORAGE_FORMATS = [
  'rgba8unorm',
  'rgba16float',
  'rgba32float',
  'r32float',
  'r32uint',
  'r16float',
  'rg16float',
  'r8unorm',
] as const;

function report(overrides: Partial<CapabilityReport> = {}): CapabilityReport {
  const layoutValidates = Object.fromEntries(
    STORAGE_FORMATS.map((format) => [format, { writeOnly: true, readWrite: false }])
  ) as never;
  return {
    version: 1,
    environment: 'window',
    hardwareConcurrency: 8,
    offscreenCanvas: true,
    webgpu: {
      status: 'available',
      isFallbackAdapter: false,
      adapter: { vendor: 'ci-vendor', architecture: 'ci-arch', description: 'CI Adapter' },
      adapterFeatures: ['subgroups', 'float32-filterable', 'timestamp-query'],
      enabledFeatures: ['float32-filterable'],
      limits: {
        maxTextureDimension2D: 8192,
        maxStorageBufferBindingSize: 134217728,
        maxBufferSize: 268435456,
        maxComputeWorkgroupStorageSize: 16384,
        maxStorageTexturesPerShaderStage: 4,
      },
      layoutValidates,
    },
    ...overrides,
  };
}

const acquisition: AcquisitionRecord = {
  adapterLimits: { maxBufferSize: 4294967296, maxStorageBufferBindingSize: 2147483647 },
  requestedLimits: { maxStorageBufferBindingSize: 268435456 },
  grantedLimits: { maxBufferSize: 268435456, maxStorageBufferBindingSize: 268435456 },
  unmetNeeds: [],
  loweredRequests: [],
  limitMismatches: [],
  requestedFeatures: [],
  unavailableFeatures: [],
  grantedFeatures: [],
};

function inputs(overrides: Partial<SnapshotInputs> = {}): SnapshotInputs {
  return {
    report: report(),
    acquisition,
    deviceMemory: 8,
    hardwareConcurrency: 8,
    maxTouchPoints: 0,
    crossOriginIsolated: false,
    sharedArrayBufferAvailable: true,
    opfsAvailable: true,
    webLocksAvailable: true,
    storageQuotaBytes: 10 * GIB,
    storageUsageBytes: 5 * MIB,
    jsHeapLimitBytes: 3760193536,
    ...overrides,
  };
}

describe('buildCapabilitySnapshot', () => {
  it('builds the full snapshot for a CI-like adapter, with every field named for what was checked', () => {
    expect(buildCapabilitySnapshot(inputs())).toEqual({
      version: 1,
      environment: 'window',
      deviceMemoryGiB: 8,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      offscreenCanvasAvailable: true,
      crossOriginIsolated: false,
      sharedArrayBufferAvailable: true,
      opfsAvailable: true,
      webLocksAvailable: true,
      storage: { quotaBytes: 10737418240, usageBytes: 5242880 },
      jsHeapLimitBytes: 3760193536,
      gpu: {
        status: 'available',
        isFallbackAdapter: false,
        adapter: { vendor: 'ci-vendor', architecture: 'ci-arch', description: 'CI Adapter' },
        adapterFeatures: ['float32-filterable', 'subgroups', 'timestamp-query'],
        enabledFeatures: ['float32-filterable'],
        limits: {
          adapterLimits: { maxBufferSize: 4294967296, maxStorageBufferBindingSize: 2147483647 },
          requestedLimits: { maxStorageBufferBindingSize: 268435456 },
          grantedLimits: { maxBufferSize: 268435456, maxStorageBufferBindingSize: 268435456 },
          unmetNeeds: [],
          loweredRequests: [],
          limitMismatches: [],
        },
      },
    });
  });

  it('is version 1', () => {
    expect(CAPABILITY_SNAPSHOT_VERSION).toBe(1);
    expect(buildCapabilitySnapshot(inputs()).version).toBe(1);
  });

  it('turns every unknown input into null', () => {
    const empty = buildCapabilitySnapshot({
      report: null,
      acquisition: null,
      deviceMemory: undefined,
      hardwareConcurrency: undefined,
      crossOriginIsolated: undefined,
      sharedArrayBufferAvailable: undefined,
      opfsAvailable: undefined,
      webLocksAvailable: undefined,
      storageQuotaBytes: undefined,
      storageUsageBytes: undefined,
    });
    expect(empty).toEqual(emptyCapabilitySnapshot());
    expect(empty).toEqual({
      version: 1,
      environment: null,
      deviceMemoryGiB: null,
      hardwareConcurrency: null,
      maxTouchPoints: null,
      offscreenCanvasAvailable: null,
      crossOriginIsolated: null,
      sharedArrayBufferAvailable: null,
      opfsAvailable: null,
      webLocksAvailable: null,
      storage: { quotaBytes: null, usageBytes: null },
      jsHeapLimitBytes: null,
      gpu: { status: 'unknown' },
    });
  });

  it('copies the acquisition record: changing the snapshot later never changes the record, and the reverse', () => {
    const record: AcquisitionRecord = {
      ...acquisition,
      adapterLimits: { ...acquisition.adapterLimits },
      requestedLimits: { maxBufferSize: 536870912 },
      grantedLimits: { maxBufferSize: 536870912 },
      unmetNeeds: [{ name: 'maxTextureDimension2D', needed: 20000, offered: 16384 }],
      loweredRequests: [{ name: 'maxTextureDimension2D', needed: 20000, asked: 16384, adapterLimit: 16384 }],
      limitMismatches: [{ name: 'maxBufferSize', requested: 536870912, granted: 268435456 }],
    };
    const before = JSON.stringify(record);
    const snapshot = buildCapabilitySnapshot(inputs({ acquisition: record }));
    if (snapshot.gpu.status !== 'available' || !snapshot.gpu.limits) throw new Error('expected limits');
    const limits = snapshot.gpu.limits;
    expect(JSON.stringify(limits.loweredRequests)).toBe(JSON.stringify(record.loweredRequests));

    // The snapshot is written to after it is built (a consumer tidying it up, say): the record stays as it was.
    limits.loweredRequests[0].asked = 1;
    limits.loweredRequests.push({ name: 'maxBufferSize', needed: 9, asked: null, adapterLimit: 3 });
    limits.unmetNeeds[0].needed = 1;
    limits.unmetNeeds.push({ name: 'maxBufferSize', needed: 9, offered: 3 });
    limits.limitMismatches[0].granted = 1;
    limits.limitMismatches.push({ name: 'maxBufferSize', requested: 9, granted: 3 });
    if (limits.adapterLimits) limits.adapterLimits.maxBufferSize = 1;
    if (limits.requestedLimits) limits.requestedLimits.maxBufferSize = 1;
    if (limits.grantedLimits) limits.grantedLimits.maxBufferSize = 1;
    expect(JSON.stringify(record)).toBe(before);

    // And the record is written to after the snapshot is built: the snapshot stays as it was.
    const fresh = buildCapabilitySnapshot(inputs({ acquisition: record }));
    const frozen = JSON.stringify(fresh);
    record.loweredRequests[0].needed = 1;
    record.loweredRequests.push({ name: 'maxBufferSize', needed: 9, asked: null, adapterLimit: 3 });
    record.unmetNeeds[0].offered = 1;
    record.unmetNeeds.push({ name: 'maxBufferSize', needed: 9, offered: 3 });
    record.limitMismatches[0].requested = 1;
    record.limitMismatches.push({ name: 'maxBufferSize', requested: 9, granted: 3 });
    expect(JSON.stringify(fresh)).toBe(frozen);
  });

  describe('normalises each input', () => {
    it('deviceMemory is a positive finite number', () => {
      for (const good of [0.25, 0.5, 1, 2, 4, 8]) {
        expect(buildCapabilitySnapshot(inputs({ deviceMemory: good })).deviceMemoryGiB).toBe(good);
      }
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '8', null, undefined, {}]) {
        expect(buildCapabilitySnapshot(inputs({ deviceMemory: bad })).deviceMemoryGiB).toBeNull();
      }
    });

    it('jsHeapLimitBytes is a positive finite number, and anything else is unknown', () => {
      for (const good of [1, 3760193536, 2 ** 40]) {
        expect(buildCapabilitySnapshot(inputs({ jsHeapLimitBytes: good })).jsHeapLimitBytes).toBe(good);
      }
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '3586', null, undefined, {}]) {
        expect(buildCapabilitySnapshot(inputs({ jsHeapLimitBytes: bad })).jsHeapLimitBytes).toBeNull();
      }
      const absent = inputs();
      delete absent.jsHeapLimitBytes;
      expect(buildCapabilitySnapshot(absent).jsHeapLimitBytes).toBeNull();
    });

    it('maxTouchPoints is a whole number of zero or more, and zero is an answer, not unknown', () => {
      for (const good of [0, 1, 2, 5, 10, 256]) {
        expect(buildCapabilitySnapshot(inputs({ maxTouchPoints: good })).maxTouchPoints).toBe(good);
      }
      for (const bad of [-1, 1.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, '5', true, null, undefined, {}, []]) {
        expect(buildCapabilitySnapshot(inputs({ maxTouchPoints: bad })).maxTouchPoints, String(bad)).toBeNull();
      }
      const absent = inputs();
      delete absent.maxTouchPoints;
      expect(buildCapabilitySnapshot(absent).maxTouchPoints).toBeNull();
    });

    it('hardwareConcurrency is a positive integer', () => {
      expect(buildCapabilitySnapshot(inputs({ hardwareConcurrency: 1 })).hardwareConcurrency).toBe(1);
      for (const bad of [0, -2, 1.5, Number.NaN, '4', null, undefined]) {
        expect(buildCapabilitySnapshot(inputs({ hardwareConcurrency: bad })).hardwareConcurrency).toBeNull();
      }
    });

    it('the yes/no fields are booleans or null, and a truthy non-boolean is null', () => {
      for (const field of [
        'crossOriginIsolated',
        'sharedArrayBufferAvailable',
        'opfsAvailable',
        'webLocksAvailable',
      ] as const) {
        expect(buildCapabilitySnapshot(inputs({ [field]: true }))[field]).toBe(true);
        expect(buildCapabilitySnapshot(inputs({ [field]: false }))[field]).toBe(false);
        for (const bad of [1, 0, 'true', '', null, undefined, {}]) {
          expect(buildCapabilitySnapshot(inputs({ [field]: bad }))[field]).toBeNull();
        }
      }
    });

    it('storage figures are finite non-negative numbers, and zero is a figure', () => {
      const built = buildCapabilitySnapshot(inputs({ storageQuotaBytes: 0, storageUsageBytes: 0 }));
      expect(built.storage).toEqual({ quotaBytes: 0, usageBytes: 0 });
      for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '10', null, undefined]) {
        const out = buildCapabilitySnapshot(inputs({ storageQuotaBytes: bad, storageUsageBytes: bad }));
        expect(out.storage).toEqual({ quotaBytes: null, usageBytes: null });
      }
    });

    it('offscreenCanvas and environment come from the report, and an unknown environment is null', () => {
      expect(
        buildCapabilitySnapshot(inputs({ report: report({ offscreenCanvas: false }) })).offscreenCanvasAvailable
      ).toBe(false);
      for (const name of ['worker', 'window', 'other'] as const) {
        expect(buildCapabilitySnapshot(inputs({ report: report({ environment: name }) })).environment).toBe(name);
      }
      expect(
        buildCapabilitySnapshot(inputs({ report: report({ environment: 'frame' as never }) })).environment
      ).toBeNull();
    });
  });

  describe('the gpu section', () => {
    it('records the status of an unavailable WebGPU without any message', () => {
      for (const status of ['absent', 'no-adapter'] as const) {
        const built = buildCapabilitySnapshot(inputs({ report: report({ webgpu: { status } }) }));
        expect(built.gpu).toEqual({ status });
      }
      const failed = buildCapabilitySnapshot(
        inputs({ report: report({ webgpu: { status: 'device-failed', message: 'NVIDIA driver 535 refused' } }) })
      );
      expect(failed.gpu).toEqual({ status: 'device-failed' });
      expect(JSON.stringify(failed)).not.toContain('NVIDIA');
    });

    it('is unknown when there is no report', () => {
      expect(buildCapabilitySnapshot(inputs({ report: null })).gpu).toEqual({ status: 'unknown' });
    });

    it('has no limits when the second device could not be made', () => {
      const built = buildCapabilitySnapshot(inputs({ acquisition: null }));
      expect(built.gpu.status === 'available' && built.gpu.limits).toBeNull();
    });

    it('has no limits when the adapter offered none that could be read', () => {
      const built = buildCapabilitySnapshot(inputs({ acquisition: { ...acquisition, adapterLimits: null } }));
      expect(built.gpu.status === 'available' && built.gpu.limits).toBeNull();
    });

    it('keeps the labelled fallback flag as true, false or null', () => {
      const flag = (value: unknown) => {
        const webgpu = { ...(report().webgpu as object), isFallbackAdapter: value } as CapabilityReport['webgpu'];
        const gpu = buildCapabilitySnapshot(inputs({ report: report({ webgpu }) })).gpu;
        return gpu.status === 'available' ? gpu.isFallbackAdapter : 'not available';
      };
      expect(flag(true)).toBe(true);
      expect(flag(false)).toBe(false);
      expect(flag(null)).toBeNull();
      expect(flag('yes')).toBeNull();
    });

    it('sorts the feature lists so the snapshot does not depend on set order', () => {
      const webgpu = {
        ...(report().webgpu as object),
        adapterFeatures: ['timestamp-query', 'subgroups', 'float32-filterable'],
      } as CapabilityReport['webgpu'];
      const gpu = buildCapabilitySnapshot(inputs({ report: report({ webgpu }) })).gpu;
      expect(gpu.status === 'available' && gpu.adapterFeatures).toEqual([
        'float32-filterable',
        'subgroups',
        'timestamp-query',
      ]);
    });
  });

  it('is JSON-safe: a round trip changes nothing, and there is no undefined anywhere', () => {
    for (const built of [buildCapabilitySnapshot(inputs()), emptyCapabilitySnapshot()]) {
      expect(JSON.parse(JSON.stringify(built))).toStrictEqual(built);
    }
  });

  it('copies what it was given, so changing the snapshot cannot change the acquisition record', () => {
    const record: AcquisitionRecord = JSON.parse(JSON.stringify(acquisition));
    const built = buildCapabilitySnapshot(inputs({ acquisition: record }));
    if (built.gpu.status !== 'available' || !built.gpu.limits) throw new Error('expected limits');
    built.gpu.limits.requestedLimits = { maxBufferSize: 1 };
    built.gpu.limits.adapterLimits = {};
    expect(record).toEqual(acquisition);
  });

  it('shares no nested object with the acquisition record, in either direction', () => {
    const record: AcquisitionRecord = {
      ...JSON.parse(JSON.stringify(acquisition)),
      unmetNeeds: [{ name: 'maxBufferSize', needed: 8 * GIB, offered: 4 * GIB }],
      limitMismatches: [{ name: 'maxStorageBufferBindingSize', requested: 256 * MIB, granted: 128 * MIB }],
    };
    const before = JSON.stringify(record);
    const built = buildCapabilitySnapshot(inputs({ acquisition: record }));
    if (built.gpu.status !== 'available' || !built.gpu.limits) throw new Error('expected limits');
    const limits = built.gpu.limits;
    // Changing the snapshot's nested values leaves the record alone...
    limits.adapterLimits!.maxBufferSize = 1;
    limits.requestedLimits!.maxStorageBufferBindingSize = 1;
    limits.grantedLimits!.maxBufferSize = 1;
    limits.unmetNeeds[0].needed = 1;
    limits.unmetNeeds.push({ name: 'maxBufferSize', needed: 2, offered: null });
    limits.limitMismatches[0].granted = 1;
    limits.limitMismatches.push({ name: 'maxBufferSize', requested: 2, granted: null });
    expect(JSON.stringify(record)).toBe(before);
    // ...and changing the record afterwards leaves a fresh snapshot of it alone.
    const second = buildCapabilitySnapshot(inputs({ acquisition: record }));
    const secondBefore = JSON.stringify(second);
    record.adapterLimits!.maxBufferSize = 2;
    record.requestedLimits!.maxStorageBufferBindingSize = 2;
    record.grantedLimits!.maxBufferSize = 2;
    record.unmetNeeds[0].needed = 2;
    record.unmetNeeds.push({ name: 'maxBufferSize', needed: 3, offered: null });
    record.limitMismatches[0].granted = 2;
    record.limitMismatches.push({ name: 'maxBufferSize', requested: 3, granted: null });
    expect(JSON.stringify(second)).toBe(secondBefore);
  });

  it('does not change its inputs', () => {
    const given = inputs();
    const before = JSON.stringify(given);
    buildCapabilitySnapshot(given);
    expect(JSON.stringify(given)).toBe(before);
  });
});

describe('parseCapabilitySnapshot', () => {
  const full = () => buildCapabilitySnapshot(inputs());

  it('accepts snapshots the module builds, including after a JSON round trip', () => {
    for (const snapshot of [
      full(),
      emptyCapabilitySnapshot(),
      makeSnapshot(),
      makeSnapshot({ gpu: { status: 'absent' } }),
    ]) {
      expect(parseCapabilitySnapshot(snapshot)).toEqual(snapshot);
      expect(parseCapabilitySnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    }
  });

  it('accepts an available adapter with no limits and with null adapter strings', () => {
    expect(parseCapabilitySnapshot(makeSnapshot({ gpu: availableGpu({ limits: null }) }))).not.toBeNull();
    expect(
      parseCapabilitySnapshot(
        makeSnapshot({ gpu: availableGpu({ vendor: null, architecture: null, description: null }) })
      )
    ).not.toBeNull();
  });

  it('returns null for anything that is not a snapshot, and never throws', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      }
    );
    for (const bad of [null, undefined, 5, 'x', true, [], {}, hostile]) {
      expect(parseCapabilitySnapshot(bad)).toBeNull();
    }
  });

  it('returns null for a different version', () => {
    for (const version of [0, 2, '1', null, undefined]) {
      expect(parseCapabilitySnapshot({ ...full(), version })).toBeNull();
    }
  });

  describe('returns null when a field has the wrong type', () => {
    const wrong: [string, (s: Record<string, unknown>) => void][] = [
      ['environment', (s) => (s.environment = 'frame')],
      ['deviceMemoryGiB string', (s) => (s.deviceMemoryGiB = '8')],
      ['deviceMemoryGiB zero', (s) => (s.deviceMemoryGiB = 0)],
      ['hardwareConcurrency fraction', (s) => (s.hardwareConcurrency = 2.5)],
      ['hardwareConcurrency zero', (s) => (s.hardwareConcurrency = 0)],
      ['offscreenCanvasAvailable', (s) => (s.offscreenCanvasAvailable = 1)],
      ['crossOriginIsolated', (s) => (s.crossOriginIsolated = 'false')],
      ['sharedArrayBufferAvailable', (s) => (s.sharedArrayBufferAvailable = 0)],
      ['opfsAvailable', (s) => (s.opfsAvailable = 'yes')],
      ['webLocksAvailable', (s) => (s.webLocksAvailable = {})],
      ['maxTouchPoints missing', (s) => delete s.maxTouchPoints],
      ['maxTouchPoints string', (s) => (s.maxTouchPoints = '5')],
      ['maxTouchPoints negative', (s) => (s.maxTouchPoints = -1)],
      ['maxTouchPoints fraction', (s) => (s.maxTouchPoints = 2.5)],
      ['maxTouchPoints NaN', (s) => (s.maxTouchPoints = Number.NaN)],
      ['maxTouchPoints infinite', (s) => (s.maxTouchPoints = Number.POSITIVE_INFINITY)],
      ['maxTouchPoints boolean', (s) => (s.maxTouchPoints = true)],
      ['jsHeapLimitBytes missing', (s) => delete s.jsHeapLimitBytes],
      ['jsHeapLimitBytes string', (s) => (s.jsHeapLimitBytes = '3586')],
      ['jsHeapLimitBytes zero', (s) => (s.jsHeapLimitBytes = 0)],
      ['jsHeapLimitBytes negative', (s) => (s.jsHeapLimitBytes = -5)],
      ['storage missing', (s) => delete s.storage],
      ['storage not an object', (s) => (s.storage = 5)],
      ['storage.quotaBytes negative', (s) => (s.storage = { quotaBytes: -1, usageBytes: 0 })],
      ['storage.usageBytes string', (s) => (s.storage = { quotaBytes: 0, usageBytes: '0' })],
      ['gpu missing', (s) => delete s.gpu],
      ['gpu status', (s) => (s.gpu = { status: 'maybe' })],
      ['gpu not an object', (s) => (s.gpu = 'available')],
    ];
    for (const [name, mutate] of wrong) {
      it(name, () => {
        const snapshot = JSON.parse(JSON.stringify(full()));
        mutate(snapshot);
        expect(parseCapabilitySnapshot(snapshot)).toBeNull();
      });
    }

    // The mutators reach into nested fields of an arbitrary snapshot, which `unknown` cannot express.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wrongGpu: [string, (g: Record<string, any>) => void][] = [
      ['isFallbackAdapter string', (g) => (g.isFallbackAdapter = 'no')],
      ['adapter missing', (g) => delete g.adapter],
      ['adapter vendor number', (g) => (g.adapter.vendor = 7)],
      ['adapter architecture number', (g) => (g.adapter.architecture = 7)],
      ['adapter description number', (g) => (g.adapter.description = 7)],
      ['adapterFeatures not an array', (g) => (g.adapterFeatures = 'subgroups')],
      ['adapterFeatures with a number', (g) => (g.adapterFeatures = ['subgroups', 3])],
      ['enabledFeatures not an array', (g) => (g.enabledFeatures = null)],
      ['limits a string', (g) => (g.limits = 'x')],
      ['limits adapterLimits unknown name', (g) => (g.limits.adapterLimits = { maxFoo: 1 })],
      ['limits adapterLimits negative', (g) => (g.limits.adapterLimits = { maxBufferSize: -1 })],
      ['limits requestedLimits string value', (g) => (g.limits.requestedLimits = { maxBufferSize: '1' })],
      ['limits grantedLimits array', (g) => (g.limits.grantedLimits = [])],
      ['limits unmetNeeds not an array', (g) => (g.limits.unmetNeeds = {})],
      ['limits unmetNeeds bad name', (g) => (g.limits.unmetNeeds = [{ name: 'maxFoo', needed: 1, offered: null }])],
      [
        'limits unmetNeeds bad offered',
        (g) => (g.limits.unmetNeeds = [{ name: 'maxBufferSize', needed: 1, offered: 'x' }]),
      ],
      [
        'limits unmetNeeds bad needed',
        (g) => (g.limits.unmetNeeds = [{ name: 'maxBufferSize', needed: 'x', offered: 1 }]),
      ],
      [
        'limits mismatches bad granted',
        (g) => (g.limits.limitMismatches = [{ name: 'maxBufferSize', requested: 1, granted: 'x' }]),
      ],
      ['limits mismatches bad name', (g) => (g.limits.limitMismatches = [{ name: 'nope', requested: 1, granted: 1 }])],
      [
        'limits mismatches bad requested',
        (g) => (g.limits.limitMismatches = [{ name: 'maxBufferSize', requested: -1, granted: 1 }]),
      ],
      ['limits mismatches not an array', (g) => (g.limits.limitMismatches = 'none')],
      ['limits loweredRequests missing', (g) => delete g.limits.loweredRequests],
      ['limits loweredRequests not an array', (g) => (g.limits.loweredRequests = {})],
      [
        'limits loweredRequests bad name',
        (g) => (g.limits.loweredRequests = [{ name: 'nope', needed: 5, asked: 3, adapterLimit: 3 }]),
      ],
      [
        'limits loweredRequests needed a string',
        (g) => (g.limits.loweredRequests = [{ name: 'maxBufferSize', needed: '5', asked: 3, adapterLimit: 3 }]),
      ],
      [
        'limits loweredRequests asked a string',
        (g) => (g.limits.loweredRequests = [{ name: 'maxBufferSize', needed: 5, asked: '3', adapterLimit: 3 }]),
      ],
      [
        'limits loweredRequests asked negative',
        (g) => (g.limits.loweredRequests = [{ name: 'maxBufferSize', needed: 5, asked: -3, adapterLimit: 3 }]),
      ],
      [
        'limits loweredRequests adapterLimit negative',
        (g) => (g.limits.loweredRequests = [{ name: 'maxBufferSize', needed: 5, asked: null, adapterLimit: -3 }]),
      ],
      [
        'limits loweredRequests adapterLimit missing',
        (g) => (g.limits.loweredRequests = [{ name: 'maxBufferSize', needed: 5, asked: null }]),
      ],
      [
        'limits loweredRequests asked above the adapter limit (what must never happen)',
        (g) => (g.limits.loweredRequests = [{ name: 'maxBufferSize', needed: 9, asked: 4, adapterLimit: 3 }]),
      ],
    ];
    for (const [name, mutate] of wrongGpu) {
      it(`gpu ${name}`, () => {
        const snapshot = JSON.parse(JSON.stringify(full()));
        mutate(snapshot.gpu);
        expect(parseCapabilitySnapshot(snapshot)).toBeNull();
      });
    }
  });

  it('accepts any whole number of touch points from zero, and null', () => {
    for (const touch of [0, 1, 2, 5, 10, null]) {
      const snapshot = JSON.parse(JSON.stringify(full()));
      snapshot.maxTouchPoints = touch;
      expect(parseCapabilitySnapshot(snapshot), String(touch)).toEqual(snapshot);
    }
  });

  it('accepts a well-formed lowered request, asked at the offer or not asked at all', () => {
    const snapshot = JSON.parse(JSON.stringify(full()));
    snapshot.gpu.limits.loweredRequests = [
      { name: 'maxBufferSize', needed: 9, asked: 3, adapterLimit: 3 },
      { name: 'maxTextureDimension2D', needed: 9, asked: null, adapterLimit: 8192 },
    ];
    expect(parseCapabilitySnapshot(snapshot)).toEqual(snapshot);
  });

  it('accepts a well-formed unmet need and a well-formed mismatch', () => {
    const snapshot = JSON.parse(JSON.stringify(full()));
    snapshot.gpu.limits.unmetNeeds = [{ name: 'maxBufferSize', needed: 5, offered: null }];
    snapshot.gpu.limits.limitMismatches = [{ name: 'maxBufferSize', requested: 5, granted: null }];
    expect(parseCapabilitySnapshot(snapshot)).not.toBeNull();
  });
});

describe('gpuFeature', () => {
  const ci = makeSnapshot({
    gpu: availableGpu({
      adapterFeatures: ['float32-filterable', 'subgroups', 'timestamp-query'],
      enabledFeatures: ['float32-filterable'],
    }),
  });

  it('says shader-f16 is absent on the CI adapter, never assumed', () => {
    expect(gpuFeature(ci, 'shader-f16')).toBe('absent');
  });

  it('distinguishes enabled from merely offered', () => {
    expect(gpuFeature(ci, 'float32-filterable')).toBe('enabled');
    expect(gpuFeature(ci, 'subgroups')).toBe('offered-not-enabled');
    expect(gpuFeature(ci, 'timestamp-query')).toBe('offered-not-enabled');
  });

  it('is unknown without a usable adapter, and a missing snapshot', () => {
    for (const status of ['absent', 'no-adapter', 'device-failed', 'unknown'] as const) {
      expect(gpuFeature(makeSnapshot({ gpu: { status } }), 'shader-f16')).toBe('unknown');
    }
    expect(gpuFeature(null, 'shader-f16')).toBe('unknown');
    expect(gpuFeature(undefined, 'shader-f16')).toBe('unknown');
  });

  it('says enabled when a device was created with shader-f16', () => {
    const f16 = makeSnapshot({
      gpu: availableGpu({ adapterFeatures: ['shader-f16'], enabledFeatures: ['shader-f16'] }),
    });
    expect(gpuFeature(f16, 'shader-f16')).toBe('enabled');
  });
});

type FakeStorage = { estimate?: unknown; getDirectory?: unknown };

function environment(gpu: FakeGpu | undefined, extra: Partial<SnapshotEnvironment> = {}): SnapshotEnvironment {
  const storage: FakeStorage = {
    estimate: async () => ({ quota: 10 * GIB, usage: 5 * MIB }),
    getDirectory: async () => ({}),
  };
  return {
    probe: {
      environment: 'window',
      gpu: gpu as unknown as GPU | undefined,
      hardwareConcurrency: 8,
      offscreenCanvas: true,
    },
    deviceMemory: 8,
    maxTouchPoints: 0,
    crossOriginIsolated: false,
    sharedArrayBuffer: function SharedArrayBuffer() {},
    storage,
    locks: { request: async () => undefined },
    performanceMemory: { jsHeapSizeLimit: 3760193536, totalJSHeapSize: 1, usedJSHeapSize: 1 },
    ...extra,
  };
}

describe('takeCapabilitySnapshot', () => {
  it('gathers the whole snapshot for a CI-like environment', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const snapshot = await takeCapabilitySnapshot(environment(gpu));
    expect(snapshot).toEqual({
      version: 1,
      environment: 'window',
      deviceMemoryGiB: 8,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      offscreenCanvasAvailable: true,
      crossOriginIsolated: false,
      sharedArrayBufferAvailable: true,
      opfsAvailable: true,
      webLocksAvailable: true,
      storage: { quotaBytes: 10737418240, usageBytes: 5242880 },
      jsHeapLimitBytes: 3760193536,
      gpu: {
        status: 'available',
        isFallbackAdapter: false,
        adapter: { vendor: 'ci-vendor', architecture: 'ci-arch', description: 'CI Adapter' },
        adapterFeatures: ['float32-filterable', 'subgroups', 'timestamp-query'],
        enabledFeatures: ['float32-filterable'],
        limits: {
          adapterLimits: {
            maxTextureDimension2D: 16384,
            maxTextureArrayLayers: 256,
            maxStorageBufferBindingSize: 2147483647,
            maxBufferSize: 4294967296,
            maxComputeWorkgroupStorageSize: 32768,
            maxComputeInvocationsPerWorkgroup: 256,
            maxStorageTexturesPerShaderStage: 4,
            maxStorageBuffersPerShaderStage: 8,
          },
          requestedLimits: { maxStorageBufferBindingSize: 268435456 },
          grantedLimits: {
            maxTextureDimension2D: 8192,
            maxTextureArrayLayers: 256,
            maxStorageBufferBindingSize: 268435456,
            maxBufferSize: 268435456,
            maxComputeWorkgroupStorageSize: 16384,
            maxComputeInvocationsPerWorkgroup: 256,
            maxStorageTexturesPerShaderStage: 4,
            maxStorageBuffersPerShaderStage: 8,
          },
          unmetNeeds: [],
          loweredRequests: [],
          limitMismatches: [],
        },
      },
    });
    expect(gpuFeature(snapshot, 'shader-f16')).toBe('absent');
  });

  it('records the offered workgroup storage (32768) apart from what the device was granted (16384)', async () => {
    const snapshot = await takeCapabilitySnapshot(environment(new FakeGpu(CI_LIKE_ADAPTER)));
    if (snapshot.gpu.status !== 'available' || !snapshot.gpu.limits) throw new Error('expected limits');
    expect(snapshot.gpu.limits.adapterLimits?.maxComputeWorkgroupStorageSize).toBe(32768);
    expect(snapshot.gpu.limits.grantedLimits?.maxComputeWorkgroupStorageSize).toBe(16384);
  });

  it('requests the limits it is told to, and records the request', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const snapshot = await takeCapabilitySnapshot(environment(gpu), {
      needs: { maxComputeWorkgroupStorageSize: 32768, maxBufferSize: 1 << 30 },
    });
    if (snapshot.gpu.status !== 'available' || !snapshot.gpu.limits) throw new Error('expected limits');
    expect(snapshot.gpu.limits.requestedLimits).toEqual({
      maxComputeWorkgroupStorageSize: 32768,
      maxBufferSize: 1073741824,
    });
    expect(snapshot.gpu.limits.grantedLimits?.maxComputeWorkgroupStorageSize).toBe(32768);
  });

  it('defaults the request to what the desktop tier needs', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    await takeCapabilitySnapshot(environment(gpu));
    expect(gpu.adapters[1].lastDescriptor?.requiredLimits).toEqual({ maxStorageBufferBindingSize: 268435456 });
    expect(pipelineNeedsForTier('desktop').maxStorageBufferBindingSize).toBe(268435456);
  });

  it('uses a fresh adapter for the probe device and for the acquisition device, and destroys both', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    await takeCapabilitySnapshot(environment(gpu));
    expect(gpu.requestAdapterCalls).toHaveLength(2);
    expect(gpu.adapters[0]).not.toBe(gpu.adapters[1]);
    expect(gpu.devices).toHaveLength(2);
    for (const device of gpu.devices) {
      expect(device.destroyCalls).toBe(1);
      expect((await device.lost).reason).toBe('destroyed');
    }
  });

  it('lowers a need above the adapter limit, records the lowering, and the snapshot survives a round trip', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const snapshot = await takeCapabilitySnapshot(environment(gpu), { needs: { maxTextureDimension2D: 20000 } });
    if (snapshot.gpu.status !== 'available' || !snapshot.gpu.limits) throw new Error('expected limits');
    expect(gpu.adapters[1].overLimitRejections).toBe(0);
    expect(snapshot.gpu.limits.requestedLimits).toEqual({ maxTextureDimension2D: 16384 });
    expect(snapshot.gpu.limits.loweredRequests).toEqual([
      { name: 'maxTextureDimension2D', needed: 20000, asked: 16384, adapterLimit: 16384 },
    ]);
    expect(snapshot.gpu.limits.grantedLimits?.maxTextureDimension2D).toBe(16384);
    expect(snapshot.gpu.limits.limitMismatches).toEqual([]);
    expect(parseCapabilitySnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it('records no lowering for the default desktop needs on the CI-like adapter', async () => {
    const snapshot = await takeCapabilitySnapshot(environment(new FakeGpu(CI_LIKE_ADAPTER)));
    if (snapshot.gpu.status !== 'available' || !snapshot.gpu.limits) throw new Error('expected limits');
    expect(snapshot.gpu.limits.loweredRequests).toEqual([]);
  });

  it('records an unmet need and still returns a snapshot', async () => {
    const gpu = new FakeGpu(CI_LIKE_ADAPTER);
    const snapshot = await takeCapabilitySnapshot(environment(gpu), {
      needs: { maxComputeWorkgroupStorageSize: 65536 },
    });
    if (snapshot.gpu.status !== 'available' || !snapshot.gpu.limits) throw new Error('expected limits');
    expect(snapshot.gpu.limits.unmetNeeds).toEqual([
      { name: 'maxComputeWorkgroupStorageSize', needed: 65536, offered: 32768 },
    ]);
    expect(snapshot.gpu.limits.requestedLimits).toEqual({ maxComputeWorkgroupStorageSize: 32768 });
  });

  it('has no limits when only the second device fails, and keeps the probe results', async () => {
    const gpu = new FakeGpu({
      ...CI_LIKE_ADAPTER,
      perAdapter: { 2: { ...CI_LIKE_ADAPTER, rejectRequestDevice: true } },
    });
    const snapshot = await takeCapabilitySnapshot(environment(gpu));
    expect(snapshot.gpu.status).toBe('available');
    if (snapshot.gpu.status !== 'available') return;
    expect(snapshot.gpu.limits?.grantedLimits).toBeNull();
    expect(snapshot.gpu.limits?.adapterLimits?.maxBufferSize).toBe(4294967296);
    expect(snapshot.gpu.enabledFeatures).toEqual(['float32-filterable']);
  });

  it('has no limits when the second adapter request returns nothing', async () => {
    const gpu = new FakeGpu({ ...CI_LIKE_ADAPTER, perAdapter: {} });
    let calls = 0;
    const original = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (options?: unknown) => {
      calls++;
      return calls === 2 ? null : original(options);
    };
    const snapshot = await takeCapabilitySnapshot(environment(gpu));
    expect(snapshot.gpu.status === 'available' && snapshot.gpu.limits).toBeNull();
  });

  it('reports the gpu status for a page without WebGPU, an adapter-less one and a failing device', async () => {
    expect((await takeCapabilitySnapshot(environment(undefined))).gpu).toEqual({ status: 'absent' });
    expect((await takeCapabilitySnapshot(environment(new FakeGpu({ noAdapter: true })))).gpu).toEqual({
      status: 'no-adapter',
    });
    expect((await takeCapabilitySnapshot(environment(new FakeGpu({ rejectRequestAdapter: true })))).gpu).toEqual({
      status: 'no-adapter',
    });
    expect(
      (await takeCapabilitySnapshot(environment(new FakeGpu({ ...CI_LIKE_ADAPTER, rejectRequestDevice: true })))).gpu
    ).toEqual({ status: 'device-failed' });
  });

  it('keeps the other fields when WebGPU is absent', async () => {
    const snapshot = await takeCapabilitySnapshot(environment(undefined));
    expect(snapshot).toMatchObject({
      deviceMemoryGiB: 8,
      hardwareConcurrency: 8,
      crossOriginIsolated: false,
      sharedArrayBufferAvailable: true,
      opfsAvailable: true,
      webLocksAvailable: true,
      storage: { quotaBytes: 10737418240, usageBytes: 5242880 },
      jsHeapLimitBytes: 3760193536,
    });
  });

  it('records what the page reports about isolation, true and false', async () => {
    const isolated = await takeCapabilitySnapshot(environment(undefined, { crossOriginIsolated: true }));
    expect(isolated.crossOriginIsolated).toBe(true);
    const plain = await takeCapabilitySnapshot(environment(undefined, { crossOriginIsolated: false }));
    expect(plain.crossOriginIsolated).toBe(false);
  });

  describe('feature availability', () => {
    it('SharedArrayBuffer is available only when its constructor is a function', async () => {
      const present = await takeCapabilitySnapshot(environment(undefined, { sharedArrayBuffer: class {} }));
      expect(present.sharedArrayBufferAvailable).toBe(true);
      for (const absent of [undefined, null, {}, 'SharedArrayBuffer']) {
        const out = await takeCapabilitySnapshot(environment(undefined, { sharedArrayBuffer: absent }));
        expect(out.sharedArrayBufferAvailable).toBe(false);
      }
    });

    it('OPFS is available only when storage.getDirectory is a function', async () => {
      const yes = await takeCapabilitySnapshot(environment(undefined, { storage: { getDirectory() {} } }));
      expect(yes.opfsAvailable).toBe(true);
      for (const storage of [{}, { getDirectory: 5 }, undefined, null]) {
        expect((await takeCapabilitySnapshot(environment(undefined, { storage }))).opfsAvailable).toBe(false);
      }
    });

    it('Web Locks are available only when locks.request is a function', async () => {
      const yes = await takeCapabilitySnapshot(environment(undefined, { locks: { request() {} } }));
      expect(yes.webLocksAvailable).toBe(true);
      for (const locks of [{}, { request: 'x' }, undefined, null]) {
        expect((await takeCapabilitySnapshot(environment(undefined, { locks }))).webLocksAvailable).toBe(false);
      }
    });

    it('says null, not false, when the check itself threw', async () => {
      const hostile = new Proxy(
        {},
        {
          get() {
            throw new Error('denied');
          },
        }
      );
      const out = await takeCapabilitySnapshot(environment(undefined, { storage: hostile, locks: hostile }));
      expect(out.opfsAvailable).toBeNull();
      expect(out.webLocksAvailable).toBeNull();
      expect(out.storage).toEqual({ quotaBytes: null, usageBytes: null });
    });
  });

  describe('storage estimate', () => {
    it('is null when estimate rejects, throws, is missing or returns junk', async () => {
      const cases: unknown[] = [
        { estimate: async () => Promise.reject(new Error('no')) },
        {
          estimate() {
            throw new Error('sync');
          },
        },
        {},
        { estimate: async () => null },
        { estimate: async () => 'big' },
        { estimate: async () => ({ quota: 'big', usage: -1 }) },
      ];
      for (const storage of cases) {
        const out = await takeCapabilitySnapshot(environment(undefined, { storage }));
        expect(out.storage).toEqual({ quotaBytes: null, usageBytes: null });
      }
    });

    it('keeps a zero quota as zero', async () => {
      const storage = { estimate: async () => ({ quota: 0, usage: 0 }) };
      expect((await takeCapabilitySnapshot(environment(undefined, { storage }))).storage).toEqual({
        quotaBytes: 0,
        usageBytes: 0,
      });
    });
  });

  describe('engines that expose less (Firefox- and WebKit-shaped: no deviceMemory, no performance.memory)', () => {
    it('hold every missing input as null, with or without WebGPU, and stay valid', async () => {
      const hardwareAdapter = new FakeGpu({ ...CI_LIKE_ADAPTER, isFallbackAdapter: undefined });
      for (const gpu of [undefined, hardwareAdapter]) {
        const env = environment(gpu as FakeGpu | undefined, {
          deviceMemory: undefined,
          performanceMemory: undefined,
          sharedArrayBuffer: undefined,
          crossOriginIsolated: false,
        });
        const out = await takeCapabilitySnapshot(env);
        expect(out.deviceMemoryGiB).toBeNull();
        expect(out.jsHeapLimitBytes).toBeNull();
        expect(out.hardwareConcurrency).toBe(8);
        expect(out.sharedArrayBufferAvailable).toBe(false);
        if (out.gpu.status === 'available') expect(out.gpu.isFallbackAdapter).toBeNull();
        expect(parseCapabilitySnapshot(JSON.parse(JSON.stringify(out)))).toEqual(out);
      }
    });

    it('reads a performance.memory that is hostile or the wrong shape as unknown, without throwing', async () => {
      const hostile = new Proxy(
        {},
        {
          get() {
            throw new Error('boom');
          },
        }
      );
      const throwing = {
        get jsHeapSizeLimit(): number {
          throw new Error('boom');
        },
      };
      const shapes = [hostile, throwing, 5, 'x', null, [], { jsHeapSizeLimit: '3586' }, { jsHeapSizeLimit: -1 }];
      for (const [index, memory] of shapes.entries()) {
        const out = await takeCapabilitySnapshot(environment(undefined, { performanceMemory: memory }));
        expect(out.jsHeapLimitBytes, `shape ${index}`).toBeNull();
        expect(out.deviceMemoryGiB).toBe(8);
      }
    });
  });

  describe('engine-shaped environments, from the gatherer through the tier choice', () => {
    const shaped = (
      cores: number,
      extra: Partial<SnapshotEnvironment>,
      gpu: FakeGpu | undefined = new FakeGpu(CI_LIKE_ADAPTER)
    ) =>
      environment(gpu, {
        probe: {
          environment: 'window',
          gpu: gpu as unknown as GPU | undefined,
          hardwareConcurrency: cores,
          offscreenCanvas: true,
        },
        ...extra,
      });

    it('iPad Safari (Macintosh UA, no deviceMemory, 8 cores, 5 touch points) is mobile', async () => {
      const snapshot = await takeCapabilitySnapshot(shaped(8, { deviceMemory: undefined, maxTouchPoints: 5 }));
      expect(snapshot.deviceMemoryGiB).toBeNull();
      expect(snapshot.maxTouchPoints).toBe(5);
      expect(parseCapabilitySnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
      const choice = chooseTier(snapshot);
      expect(choice.tier).toBe('mobile');
      expect(choice.reasons).toEqual(['touch-device-without-memory-hint']);
    });

    it('Safari on a Mac (no deviceMemory, 10 cores, 0 touch points) stays desktop, and 0 is kept as 0', async () => {
      const snapshot = await takeCapabilitySnapshot(shaped(10, { deviceMemory: undefined, maxTouchPoints: 0 }));
      expect(snapshot.maxTouchPoints).toBe(0);
      const choice = chooseTier(snapshot);
      expect(choice.tier).toBe('desktop');
      expect(choice.reasons).toEqual([]);
    });

    it('Firefox on a desktop (no deviceMemory, no performance.memory, 0 touch points) stays desktop', async () => {
      const snapshot = await takeCapabilitySnapshot(
        shaped(8, { deviceMemory: undefined, performanceMemory: undefined, maxTouchPoints: 0 })
      );
      expect(snapshot.jsHeapLimitBytes).toBeNull();
      expect(chooseTier(snapshot).tier).toBe('desktop');
    });

    it('Chrome on a touch laptop (deviceMemory 8, 10 touch points) stays desktop', async () => {
      const snapshot = await takeCapabilitySnapshot(shaped(8, { deviceMemory: 8, maxTouchPoints: 10 }));
      expect(snapshot.maxTouchPoints).toBe(10);
      const choice = chooseTier(snapshot);
      expect(choice.tier).toBe('desktop');
      expect(choice.reasons).toEqual([]);
    });

    it('a worker has no maxTouchPoints, so the snapshot holds null and the tier is decided as before', async () => {
      const snapshot = await takeCapabilitySnapshot(shaped(8, { deviceMemory: undefined, maxTouchPoints: undefined }));
      expect(snapshot.maxTouchPoints).toBeNull();
      expect(chooseTier(snapshot).tier).toBe('desktop');
      expect(chooseTier(snapshot).inputs.maxTouchPoints.use).toBe('unknown');
    });
  });

  describe('never throws', () => {
    it('resolves for an environment where every read is missing', async () => {
      const bare = {
        probe: { environment: 'other', gpu: undefined, hardwareConcurrency: null, offscreenCanvas: false },
        deviceMemory: undefined,
        crossOriginIsolated: undefined,
        sharedArrayBuffer: undefined,
        storage: undefined,
        locks: undefined,
      } as SnapshotEnvironment;
      const out = await takeCapabilitySnapshot(bare);
      expect(parseCapabilitySnapshot(out)).toEqual(out);
      expect(out).toEqual({
        version: 1,
        environment: 'other',
        deviceMemoryGiB: null,
        hardwareConcurrency: null,
        maxTouchPoints: null,
        offscreenCanvasAvailable: false,
        crossOriginIsolated: null,
        sharedArrayBufferAvailable: false,
        opfsAvailable: false,
        webLocksAvailable: false,
        storage: { quotaBytes: null, usageBytes: null },
        jsHeapLimitBytes: null,
        gpu: { status: 'absent' },
      });
    });

    it('resolves to the all-unknown snapshot for an environment that is not an object', async () => {
      for (const env of [undefined, null, 5, 'x'] as unknown[]) {
        // `undefined` takes the default environment, which is the real (jsdom) one.
        const out = await takeCapabilitySnapshot(env as SnapshotEnvironment);
        expect(parseCapabilitySnapshot(out)).not.toBeNull();
      }
      expect(await takeCapabilitySnapshot(null as never)).toEqual(emptyCapabilitySnapshot());
    });

    it('resolves when the probe environment itself is hostile', async () => {
      const hostile = new Proxy(
        {},
        {
          get() {
            throw new Error('boom');
          },
        }
      );
      const out = await takeCapabilitySnapshot({ ...environment(undefined), probe: hostile as never });
      expect(parseCapabilitySnapshot(out)).not.toBeNull();
    });
  });

  it('gives the same snapshot twice for the same environment', async () => {
    const a = await takeCapabilitySnapshot(environment(new FakeGpu(CI_LIKE_ADAPTER)));
    const b = await takeCapabilitySnapshot(environment(new FakeGpu(CI_LIKE_ADAPTER)));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('produces a snapshot parseCapabilitySnapshot accepts', async () => {
    const out = await takeCapabilitySnapshot(environment(new FakeGpu(CI_LIKE_ADAPTER)));
    expect(parseCapabilitySnapshot(JSON.parse(JSON.stringify(out)))).toEqual(out);
  });
});

describe('currentSnapshotEnvironment', () => {
  it('reads this scope without throwing, and takes a real snapshot in it', async () => {
    const env = currentSnapshotEnvironment();
    expect(env.probe.gpu).toBeUndefined();
    const out = await takeCapabilitySnapshot();
    expect(parseCapabilitySnapshot(out)).toEqual(out);
    expect(out.gpu).toEqual({ status: 'absent' });
    expect(out.crossOriginIsolated).toBeNull();
  });

  it('reads performance.memory.jsHeapSizeLimit when the scope has it, and null when it does not', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const real = g.performance;
    try {
      // Chromium: the object exists.
      Object.defineProperty(g, 'performance', {
        value: { memory: { jsHeapSizeLimit: 3760193536 } },
        configurable: true,
        writable: true,
      });
      expect(currentSnapshotEnvironment().performanceMemory).toEqual({ jsHeapSizeLimit: 3760193536 });
      expect((await takeCapabilitySnapshot()).jsHeapLimitBytes).toBe(3760193536);
      // Firefox and WebKit: it does not.
      Object.defineProperty(g, 'performance', { value: {}, configurable: true, writable: true });
      expect(currentSnapshotEnvironment().performanceMemory).toBeUndefined();
      expect((await takeCapabilitySnapshot()).jsHeapLimitBytes).toBeNull();
      // A scope with no performance object at all.
      Object.defineProperty(g, 'performance', { value: undefined, configurable: true, writable: true });
      expect(currentSnapshotEnvironment().performanceMemory).toBeUndefined();
    } finally {
      Object.defineProperty(g, 'performance', { value: real, configurable: true, writable: true });
    }
  });

  it('reads navigator.maxTouchPoints, and reads null where it is missing or throws', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const nav = g.navigator as unknown as Record<string, unknown>;
    const saved = Object.getOwnPropertyDescriptor(nav, 'maxTouchPoints');
    try {
      Object.defineProperty(nav, 'maxTouchPoints', { value: 5, configurable: true });
      expect(currentSnapshotEnvironment().maxTouchPoints).toBe(5);
      expect((await takeCapabilitySnapshot()).maxTouchPoints).toBe(5);
      Object.defineProperty(nav, 'maxTouchPoints', { value: 0, configurable: true });
      expect((await takeCapabilitySnapshot()).maxTouchPoints).toBe(0);
      Object.defineProperty(nav, 'maxTouchPoints', { value: undefined, configurable: true });
      expect((await takeCapabilitySnapshot()).maxTouchPoints).toBeNull();
      Object.defineProperty(nav, 'maxTouchPoints', {
        get() {
          throw new Error('boom');
        },
        configurable: true,
      });
      expect(currentSnapshotEnvironment().maxTouchPoints).toBeUndefined();
      expect((await takeCapabilitySnapshot()).maxTouchPoints).toBeNull();
    } finally {
      if (saved) Object.defineProperty(nav, 'maxTouchPoints', saved);
      else delete nav.maxTouchPoints;
    }
  });

  it('reads the values from navigator and globalThis, nowhere else', () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const nav = g.navigator as unknown as Record<string, unknown>;
    const saved = { sab: g.crossOriginIsolated, memory: Object.getOwnPropertyDescriptor(nav, 'deviceMemory') };
    try {
      g.crossOriginIsolated = true;
      Object.defineProperty(nav, 'deviceMemory', { value: 4, configurable: true });
      const env = currentSnapshotEnvironment();
      expect(env.crossOriginIsolated).toBe(true);
      expect(env.deviceMemory).toBe(4);
    } finally {
      if (saved.sab === undefined) delete g.crossOriginIsolated;
      else g.crossOriginIsolated = saved.sab;
      if (saved.memory) Object.defineProperty(nav, 'deviceMemory', saved.memory);
      else delete nav.deviceMemory;
    }
  });
});
