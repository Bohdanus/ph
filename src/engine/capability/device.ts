/**
 * Acquiring a GPU device with the limits the pipelines asked for (PEWORK-211).
 *
 * Rules:
 *  - Every call to `acquireDevice` calls `gpu.requestAdapter()` itself. A `GPUAdapter` is consumed
 *    by its first successful `requestDevice`; a second `requestDevice` on it fails ("adapter is
 *    consumed"). So no adapter is kept, cached or accepted as an argument, and recovery after a
 *    device loss is simply another `acquireDevice` call.
 *  - The request carries `requiredLimits` for the needs the defaults do not cover, clamped to the
 *    adapter's offer (`requiredLimitsFor`). The device's own limits are read back after the request
 *    and checked (`verifyGrantedLimits`). Both the request and the grant are recorded.
 *  - Optional features are requested only when the adapter lists them; the ones it does not list are
 *    recorded as unavailable, never assumed (the CI adapter offers subgroups and timestamp-query
 *    but not shader-f16).
 *  - It never throws. A failure is a status, with no message: the card's telemetry rule is that
 *    free-form driver text does not leave the process.
 */
import {
  readLimits,
  requiredLimitsFor,
  verifyGrantedLimits,
  type LimitMismatch,
  type LimitSet,
  type LoweredRequest,
  type UnmetNeed,
} from './device-limits.ts';

export type AcquireOptions = {
  /** What the pipelines need. Only the part the WebGPU defaults do not cover is requested. */
  needs?: LimitSet;
  /** Features requested when the adapter lists them. */
  requiredFeatures?: readonly string[];
  adapterOptions?: GPURequestAdapterOptions;
};

/** What one acquisition asked for and received. Everything not yet known is null or empty. */
export type AcquisitionRecord = {
  /** `adapter.limits`: what the adapter could grant. Null when no adapter was obtained. */
  adapterLimits: LimitSet | null;
  /** The `requiredLimits` passed to `requestDevice`. Null when no device was requested. */
  requestedLimits: LimitSet | null;
  /** `device.limits` after the request. Null when no device was granted. */
  grantedLimits: LimitSet | null;
  unmetNeeds: UnmetNeed[];
  /** Requests lowered to the adapter's limit, each with the value asked and the offer. */
  loweredRequests: LoweredRequest[];
  limitMismatches: LimitMismatch[];
  requestedFeatures: string[];
  unavailableFeatures: string[];
  /** `device.features`, sorted. Null when no device was granted. */
  grantedFeatures: string[] | null;
};

export type AcquireStatus = 'ok' | 'no-gpu' | 'no-adapter' | 'adapter-request-failed' | 'device-request-failed';

export type AcquireResult =
  | { status: 'ok'; device: GPUDevice; record: AcquisitionRecord }
  | { status: Exclude<AcquireStatus, 'ok'>; device: null; record: AcquisitionRecord };

function emptyRecord(): AcquisitionRecord {
  return {
    adapterLimits: null,
    requestedLimits: null,
    grantedLimits: null,
    unmetNeeds: [],
    loweredRequests: [],
    limitMismatches: [],
    requestedFeatures: [],
    unavailableFeatures: [],
    grantedFeatures: null,
  };
}

/** Reads a property that a host object could make throw; undefined when it does. */
function read<T>(getter: () => T): T | undefined {
  try {
    return getter();
  } catch {
    return undefined;
  }
}

function featureList(source: unknown): string[] {
  const list: string[] = [];
  try {
    if (source !== null && typeof source === 'object') {
      for (const feature of source as Iterable<unknown>) list.push(String(feature));
    }
  } catch {
    // An unreadable feature set is reported as empty rather than failing the acquisition.
  }
  return list.sort();
}

function adapterHasFeature(adapter: GPUAdapter, feature: string): boolean {
  try {
    return adapter.features.has(feature as GPUFeatureName);
  } catch {
    return false;
  }
}

/** Requests a fresh adapter, then a device from it with the limits `options.needs` asks for. */
export async function acquireDevice(gpu: GPU | null | undefined, options: AcquireOptions = {}): Promise<AcquireResult> {
  const record = emptyRecord();
  if (!gpu || typeof gpu.requestAdapter !== 'function') return { status: 'no-gpu', device: null, record };

  let adapter: GPUAdapter | null;
  try {
    adapter = await gpu.requestAdapter(options.adapterOptions);
  } catch {
    return { status: 'adapter-request-failed', device: null, record };
  }
  if (!adapter) return { status: 'no-adapter', device: null, record };

  const offered = read(() => adapter.limits);
  record.adapterLimits = readLimits(offered);
  const { requiredLimits, unmet, lowered } = requiredLimitsFor(offered, options.needs ?? {});
  record.unmetNeeds = unmet;
  record.loweredRequests = lowered;
  record.requestedLimits = requiredLimits;

  const wanted = [...new Set(options.requiredFeatures ?? [])];
  record.requestedFeatures = wanted.filter((feature) => adapterHasFeature(adapter, feature)).sort();
  record.unavailableFeatures = wanted.filter((feature) => !adapterHasFeature(adapter, feature)).sort();

  let device: GPUDevice;
  try {
    const descriptor: GPUDeviceDescriptor = {};
    if (Object.keys(requiredLimits).length > 0) descriptor.requiredLimits = requiredLimits as Record<string, number>;
    if (record.requestedFeatures.length > 0) descriptor.requiredFeatures = record.requestedFeatures as GPUFeatureName[];
    device = await adapter.requestDevice(descriptor);
  } catch {
    return { status: 'device-request-failed', device: null, record };
  }

  const granted = read(() => device.limits);
  record.grantedLimits = readLimits(granted);
  record.limitMismatches = verifyGrantedLimits(granted, requiredLimits);
  record.grantedFeatures = featureList(read(() => device.features));
  return { status: 'ok', device, record };
}

/**
 * A `DeviceProvider` (the shape `CompositeSession` takes) that acquires a fresh adapter and device
 * on every call, which is what recovery after a device loss needs. `onAcquire` sees each result,
 * including failures, so the caller can keep the record without this function holding state.
 */
export function deviceProviderFor(
  gpu: GPU | null | undefined,
  options: AcquireOptions = {},
  onAcquire?: (result: AcquireResult) => void
): () => Promise<GPUDevice | null> {
  return async () => {
    const result = await acquireDevice(gpu, options);
    try {
      onAcquire?.(result);
    } catch {
      // An observer must not decide whether the device is usable.
    }
    return result.device;
  };
}
