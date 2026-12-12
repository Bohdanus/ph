import type { LimitMismatch, LimitSet, LoweredRequest } from '../device-limits.ts';
import type { CapabilitySnapshot, GpuSnapshot } from '../snapshot.ts';

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

export type GpuFixture = {
  isFallbackAdapter?: boolean | null;
  vendor?: string | null;
  architecture?: string | null;
  description?: string | null;
  adapterFeatures?: string[];
  enabledFeatures?: string[];
  /** `null` means the second device could not be created, so there are no limits at all. */
  limits?: null | {
    adapterLimits?: LimitSet | null;
    requestedLimits?: LimitSet | null;
    grantedLimits?: LimitSet | null;
    limitMismatches?: LimitMismatch[];
    loweredRequests?: LoweredRequest[];
  };
};

/** An adapter that comfortably holds the desktop atlas: 4 GiB buffers, 2 GiB storage bindings. */
export function availableGpu(fixture: GpuFixture = {}): GpuSnapshot {
  const limits =
    fixture.limits === null
      ? null
      : {
          adapterLimits: { maxBufferSize: 4 * GIB, maxStorageBufferBindingSize: 2 * GIB },
          requestedLimits: { maxStorageBufferBindingSize: 256 * MIB },
          grantedLimits: { maxBufferSize: 256 * MIB, maxStorageBufferBindingSize: 256 * MIB },
          unmetNeeds: [],
          loweredRequests: [],
          limitMismatches: [],
          ...fixture.limits,
        };
  return {
    status: 'available',
    isFallbackAdapter: fixture.isFallbackAdapter === undefined ? false : fixture.isFallbackAdapter,
    adapter: {
      vendor: fixture.vendor === undefined ? 'nvidia' : fixture.vendor,
      architecture: fixture.architecture === undefined ? 'ampere' : fixture.architecture,
      description: fixture.description === undefined ? 'GeForce RTX 3090' : fixture.description,
    },
    adapterFeatures: fixture.adapterFeatures ?? ['float32-filterable', 'subgroups', 'timestamp-query'],
    enabledFeatures: fixture.enabledFeatures ?? ['float32-filterable'],
    limits,
  };
}

export type SnapshotFixture = {
  deviceMemoryGiB?: number | null;
  hardwareConcurrency?: number | null;
  maxTouchPoints?: number | null;
  quotaBytes?: number | null;
  usageBytes?: number | null;
  jsHeapLimitBytes?: number | null;
  crossOriginIsolated?: boolean | null;
  sharedArrayBufferAvailable?: boolean | null;
  gpu?: GpuSnapshot;
};

/** A strong desktop by default: 8 GiB, 8 cores, no touch screen, a hardware adapter, a 10 GiB (headless-style) quota. */
export function makeSnapshot(fixture: SnapshotFixture = {}): CapabilitySnapshot {
  const pick = <K extends keyof SnapshotFixture>(key: K, fallback: NonNullable<SnapshotFixture[K]> | null) =>
    (key in fixture ? fixture[key] : fallback) as never;
  return {
    version: 1,
    environment: 'window',
    deviceMemoryGiB: pick('deviceMemoryGiB', 8),
    hardwareConcurrency: pick('hardwareConcurrency', 8),
    maxTouchPoints: pick('maxTouchPoints', 0),
    offscreenCanvasAvailable: true,
    crossOriginIsolated: pick('crossOriginIsolated', false),
    sharedArrayBufferAvailable: pick('sharedArrayBufferAvailable', false),
    opfsAvailable: true,
    webLocksAvailable: true,
    storage: { quotaBytes: pick('quotaBytes', 10 * GIB), usageBytes: pick('usageBytes', 1 * MIB) },
    jsHeapLimitBytes: pick('jsHeapLimitBytes', 3586 * MIB),
    gpu: fixture.gpu ?? availableGpu(),
  };
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
