/**
 * Capability snapshot (PEWORK-211): one versioned, JSON-safe record of what this browser, in this
 * scope, can do, from which the tier, the isolation mode and the worker-pool size are chosen.
 *
 * Shape of the module:
 *  - `buildCapabilitySnapshot` is PURE. It takes values somebody already gathered and normalises them;
 *    it reads no global.
 *  - `takeCapabilitySnapshot(env)` is the thin gatherer. It reads only from `env`, never from a global,
 *    except through `currentSnapshotEnvironment()`, which is the default argument and the one place
 *    that touches `navigator` and `globalThis`.
 *  - Nothing here throws. An input that is unreadable, absent or malformed becomes `null` (or a
 *    `status` without a message). The shape never carries a reason string: free-form driver text is
 *    not stored.
 *
 * What each field is, and is not (measured in headless Chromium 158 for the card):
 *  - `deviceMemoryGiB` is `navigator.deviceMemory`: non-standard, secure-context only, rounded to a
 *    power of two and clamped. A hint, never the only tier signal. Safari and Firefox are unverified.
 *  - `maxTouchPoints` is `navigator.maxTouchPoints`, a non-negative whole number (0 on a desktop with
 *    no touch screen, 5 on an iPhone or iPad, 10 on many touch laptops). It is how a tablet is told
 *    from a desktop when `deviceMemory` is missing (iPadOS Safari reports a Macintosh user agent, no
 *    `deviceMemory`, 8 or more cores). It is only on `navigator` in a window: a worker has no
 *    `maxTouchPoints`, so a snapshot taken in a worker holds null here. Take the snapshot in the window.
 *  - `crossOriginIsolated` was false on a plain localhost server. SharedArrayBuffer and threaded WASM
 *    are therefore OFF unless COOP and COEP are deployed AND the page reports isolation at startup.
 *  - `gpu.adapterFeatures` lists what the adapter offers; `gpu.enabledFeatures` what a probe device
 *    was actually created with. The CI adapter offers subgroups, timestamp-query and float32-filterable
 *    but not shader-f16, so a feature is checked per device with `gpuFeature`, never assumed.
 *  - `gpu.limits` keeps offered, requested and granted limits apart, and lists every request that was
 *    lowered to the adapter's limit (`loweredRequests`: need, value asked, adapter limit). A real
 *    adapter rejects a device request above its own limits, so the request is never above them. See
 *    device-limits.ts.
 *  - `jsHeapLimitBytes` is `performance.memory.jsHeapSizeLimit`: Chromium only and non-standard
 *    (3586 MiB on the CI machine). It is RECORDED and never used to choose a tier. Firefox and Safari
 *    do not expose it, and `performance.measureUserAgentSpecificMemory` is undefined without
 *    cross-origin isolation, so neither is read. A browser that offers none of the optional inputs
 *    (Firefox, WebKit) yields a snapshot whose unknown fields are all null.
 *  - `storage.quotaBytes` is `navigator.storage.estimate().quota`, which read 10 GiB in headless
 *    Chromium and is not representative; tiers.ts derives watermarks from it with a floor.
 *  - `opfsAvailable` and `webLocksAvailable` mean the entry point exists (`getDirectory` and
 *    `locks.request` are functions). They do not prove a directory can be created or a lock taken.
 *
 * The probe device and the acquisition device the gatherer creates are destroyed before it returns.
 * That is a deliberate teardown: `device.lost` resolves with reason "destroyed" for them.
 */
import {
  currentProbeEnvironment,
  probeCapabilities,
  type CapabilityReport,
  type ProbeEnvironment,
} from '../backends/capabilities.ts';
import { acquireDevice, type AcquisitionRecord } from './device.ts';
import {
  LIMIT_NAMES,
  type LimitMismatch,
  type LimitSet,
  type LoweredRequest,
  type UnmetNeed,
} from './device-limits.ts';
import { pipelineNeedsForTier } from './tier-table.ts';

export const CAPABILITY_SNAPSHOT_VERSION = 1 as const;

export type GpuLimitsSnapshot = {
  /** `adapter.limits`: what the adapter could grant. */
  adapterLimits: LimitSet | null;
  /** The `requiredLimits` passed to `requestDevice`: only what the pipelines need beyond the defaults. */
  requestedLimits: LimitSet | null;
  /** `device.limits` of the device created with `requestedLimits`. */
  grantedLimits: LimitSet | null;
  unmetNeeds: UnmetNeed[];
  /** Requests lowered to `adapterLimits`: the need, the value passed to `requestDevice`, the offer. */
  loweredRequests: LoweredRequest[];
  limitMismatches: LimitMismatch[];
};

export type GpuSnapshot =
  | { status: 'unknown' | 'absent' | 'no-adapter' | 'device-failed' }
  | {
      status: 'available';
      /** The browser's own software-fallback label. Null when the browser does not say. */
      isFallbackAdapter: boolean | null;
      adapter: { vendor: string | null; architecture: string | null; description: string | null };
      adapterFeatures: string[];
      enabledFeatures: string[];
      /** Null when the second device, the one created with the requested limits, could not be made. */
      limits: GpuLimitsSnapshot | null;
    };

export type CapabilitySnapshot = {
  version: typeof CAPABILITY_SNAPSHOT_VERSION;
  environment: 'worker' | 'window' | 'other' | null;
  deviceMemoryGiB: number | null;
  hardwareConcurrency: number | null;
  /** `navigator.maxTouchPoints`: 0 or more, null when unknown (a worker, or an engine without it). */
  maxTouchPoints: number | null;
  offscreenCanvasAvailable: boolean | null;
  crossOriginIsolated: boolean | null;
  sharedArrayBufferAvailable: boolean | null;
  opfsAvailable: boolean | null;
  webLocksAvailable: boolean | null;
  storage: { quotaBytes: number | null; usageBytes: number | null };
  /** `performance.memory.jsHeapSizeLimit`. Recorded only: no tier rule reads it. */
  jsHeapLimitBytes: number | null;
  gpu: GpuSnapshot;
};

/** Values somebody already gathered. Booleans are `true`, `false` or "could not be checked". */
export type SnapshotInputs = {
  report: CapabilityReport | null;
  acquisition: AcquisitionRecord | null;
  deviceMemory: unknown;
  hardwareConcurrency: unknown;
  crossOriginIsolated: unknown;
  sharedArrayBufferAvailable: unknown;
  opfsAvailable: unknown;
  webLocksAvailable: unknown;
  storageQuotaBytes: unknown;
  storageUsageBytes: unknown;
  jsHeapLimitBytes?: unknown;
  maxTouchPoints?: unknown;
};

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

/** A whole number of zero or more. Zero is a real answer ("no touch screen"), not unknown. */
function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** A fully unknown snapshot: what a caller gets when nothing at all could be read. */
export function emptyCapabilitySnapshot(): CapabilitySnapshot {
  return {
    version: CAPABILITY_SNAPSHOT_VERSION,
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
  };
}

function limitsSnapshot(record: AcquisitionRecord | null): GpuLimitsSnapshot | null {
  if (!record || record.adapterLimits === null) return null;
  return {
    adapterLimits: { ...record.adapterLimits },
    requestedLimits: record.requestedLimits ? { ...record.requestedLimits } : null,
    grantedLimits: record.grantedLimits ? { ...record.grantedLimits } : null,
    unmetNeeds: record.unmetNeeds.map((u) => ({ ...u })),
    loweredRequests: record.loweredRequests.map((l) => ({ ...l })),
    limitMismatches: record.limitMismatches.map((m) => ({ ...m })),
  };
}

function gpuSnapshot(report: CapabilityReport | null, acquisition: AcquisitionRecord | null): GpuSnapshot {
  const webgpu = report?.webgpu;
  if (!webgpu) return { status: 'unknown' };
  if (webgpu.status !== 'available') return { status: webgpu.status };
  return {
    status: 'available',
    isFallbackAdapter: boolOrNull(webgpu.isFallbackAdapter),
    adapter: {
      vendor: stringOrNull(webgpu.adapter?.vendor),
      architecture: stringOrNull(webgpu.adapter?.architecture),
      description: stringOrNull(webgpu.adapter?.description),
    },
    adapterFeatures: stringList(webgpu.adapterFeatures).sort(),
    enabledFeatures: stringList(webgpu.enabledFeatures).sort(),
    limits: limitsSnapshot(acquisition),
  };
}

/** Normalises gathered values into a snapshot. Pure: reads nothing but its argument. */
export function buildCapabilitySnapshot(inputs: SnapshotInputs): CapabilitySnapshot {
  const report = inputs.report;
  const environment = report?.environment;
  return {
    version: CAPABILITY_SNAPSHOT_VERSION,
    environment: environment === 'worker' || environment === 'window' || environment === 'other' ? environment : null,
    deviceMemoryGiB: positiveNumber(inputs.deviceMemory),
    hardwareConcurrency: positiveInteger(inputs.hardwareConcurrency),
    maxTouchPoints: nonNegativeInteger(inputs.maxTouchPoints),
    offscreenCanvasAvailable: boolOrNull(report?.offscreenCanvas),
    crossOriginIsolated: boolOrNull(inputs.crossOriginIsolated),
    sharedArrayBufferAvailable: boolOrNull(inputs.sharedArrayBufferAvailable),
    opfsAvailable: boolOrNull(inputs.opfsAvailable),
    webLocksAvailable: boolOrNull(inputs.webLocksAvailable),
    storage: {
      quotaBytes: nonNegativeNumber(inputs.storageQuotaBytes),
      usageBytes: nonNegativeNumber(inputs.storageUsageBytes),
    },
    jsHeapLimitBytes: positiveNumber(inputs.jsHeapLimitBytes),
    gpu: gpuSnapshot(report, inputs.acquisition),
  };
}

// ---------------------------------------------------------------------------------------------
// Validation of a stored or posted snapshot
// ---------------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function isNullable<T>(value: unknown, check: (v: unknown) => v is T): value is T | null {
  return value === null || check(value);
}

const isFiniteNonNegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isFinitePositive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const isNonNegativeInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isString = (v: unknown): v is string => typeof v === 'string';
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

function isLimitSet(value: unknown): value is LimitSet {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([key, v]) => (LIMIT_NAMES as readonly string[]).includes(key) && isFiniteNonNegative(v)
  );
}

function isLimitsSnapshot(value: unknown): value is GpuLimitsSnapshot {
  if (!isRecord(value)) return false;
  const limitName = (v: unknown) => typeof v === 'string' && (LIMIT_NAMES as readonly string[]).includes(v);
  return (
    isNullable(value.adapterLimits, isLimitSet) &&
    isNullable(value.requestedLimits, isLimitSet) &&
    isNullable(value.grantedLimits, isLimitSet) &&
    Array.isArray(value.unmetNeeds) &&
    value.unmetNeeds.every(
      (u) =>
        isRecord(u) && limitName(u.name) && typeof u.needed === 'number' && isNullable(u.offered, isFiniteNonNegative)
    ) &&
    Array.isArray(value.loweredRequests) &&
    value.loweredRequests.every(
      (l) =>
        isRecord(l) &&
        limitName(l.name) &&
        isFiniteNonNegative(l.needed) &&
        isFiniteNonNegative(l.adapterLimit) &&
        isNullable(l.asked, isFiniteNonNegative) &&
        // The guarantee this record exists to show: nothing was asked above the adapter's limit.
        (l.asked === null || l.asked <= l.adapterLimit)
    ) &&
    Array.isArray(value.limitMismatches) &&
    value.limitMismatches.every(
      (m) =>
        isRecord(m) &&
        limitName(m.name) &&
        isFiniteNonNegative(m.requested) &&
        isNullable(m.granted, isFiniteNonNegative)
    )
  );
}

function isGpuSnapshot(value: unknown): value is GpuSnapshot {
  if (!isRecord(value)) return false;
  switch (value.status) {
    case 'unknown':
    case 'absent':
    case 'no-adapter':
    case 'device-failed':
      return true;
    case 'available': {
      const adapter = value.adapter;
      return (
        isNullable(value.isFallbackAdapter, isBool) &&
        isRecord(adapter) &&
        isNullable(adapter.vendor, isString) &&
        isNullable(adapter.architecture, isString) &&
        isNullable(adapter.description, isString) &&
        isStringArray(value.adapterFeatures) &&
        isStringArray(value.enabledFeatures) &&
        (value.limits === null || isLimitsSnapshot(value.limits))
      );
    }
    default:
      return false;
  }
}

/**
 * A snapshot received over `postMessage` or read from storage, or null when it is not one: wrong
 * version, wrong type anywhere, or an unknown GPU status. It is all or nothing, so a caller never
 * acts on half of a snapshot. Never throws.
 */
export function parseCapabilitySnapshot(value: unknown): CapabilitySnapshot | null {
  try {
    if (!isRecord(value) || value.version !== CAPABILITY_SNAPSHOT_VERSION) return null;
    const storage = value.storage;
    if (!isRecord(storage)) return null;
    const environment = value.environment;
    const ok =
      (environment === null || environment === 'worker' || environment === 'window' || environment === 'other') &&
      isNullable(value.deviceMemoryGiB, isFinitePositive) &&
      isNullable(value.hardwareConcurrency, isPositiveInt) &&
      isNullable(value.maxTouchPoints, isNonNegativeInt) &&
      isNullable(value.offscreenCanvasAvailable, isBool) &&
      isNullable(value.crossOriginIsolated, isBool) &&
      isNullable(value.sharedArrayBufferAvailable, isBool) &&
      isNullable(value.opfsAvailable, isBool) &&
      isNullable(value.webLocksAvailable, isBool) &&
      isNullable(storage.quotaBytes, isFiniteNonNegative) &&
      isNullable(storage.usageBytes, isFiniteNonNegative) &&
      isNullable(value.jsHeapLimitBytes, isFinitePositive) &&
      isGpuSnapshot(value.gpu);
    return ok ? (value as CapabilitySnapshot) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Feature lookups
// ---------------------------------------------------------------------------------------------

export type FeatureState = 'enabled' | 'offered-not-enabled' | 'absent' | 'unknown';

/**
 * Whether the adapter this snapshot describes offers `feature`, and whether the probe device was
 * created with it. `unknown` when there is no usable adapter to ask: callers must treat that like
 * `absent` and never assume a feature such as `shader-f16`.
 */
export function gpuFeature(snapshot: CapabilitySnapshot | null | undefined, feature: string): FeatureState {
  const gpu = snapshot?.gpu;
  if (!gpu || gpu.status !== 'available') return 'unknown';
  if (gpu.enabledFeatures.includes(feature)) return 'enabled';
  return gpu.adapterFeatures.includes(feature) ? 'offered-not-enabled' : 'absent';
}

// ---------------------------------------------------------------------------------------------
// The gatherer
// ---------------------------------------------------------------------------------------------

/** Raw values as read from the current scope. The gatherer validates them. */
export type SnapshotEnvironment = {
  probe: ProbeEnvironment;
  /** `navigator.deviceMemory`. */
  deviceMemory: unknown;
  /** `globalThis.crossOriginIsolated`. */
  crossOriginIsolated: unknown;
  /** `globalThis.SharedArrayBuffer`, the constructor. */
  sharedArrayBuffer: unknown;
  /** `navigator.storage`. */
  storage: unknown;
  /** `navigator.locks`. */
  locks: unknown;
  /** `performance.memory`, the Chromium-only object. Optional: an environment without it reads null. */
  performanceMemory?: unknown;
  /** `navigator.maxTouchPoints`. Optional: a worker, or an engine without it, reads null. */
  maxTouchPoints?: unknown;
};

export type TakeSnapshotOptions = {
  /** Limits to request on the acquisition device. Defaults to what the desktop tier's atlas needs. */
  needs?: LimitSet;
};

function get(target: unknown, key: string): unknown {
  try {
    return target !== null && target !== undefined ? (target as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

/** The one place that reads `navigator` and `globalThis` for the snapshot. Never throws. */
export function currentSnapshotEnvironment(): SnapshotEnvironment {
  const scope = globalThis as unknown;
  const nav = get(scope, 'navigator');
  let probe: ProbeEnvironment;
  try {
    probe = currentProbeEnvironment();
  } catch {
    probe = { environment: 'other', gpu: undefined, hardwareConcurrency: null, offscreenCanvas: false };
  }
  return {
    probe,
    deviceMemory: get(nav, 'deviceMemory'),
    crossOriginIsolated: get(scope, 'crossOriginIsolated'),
    sharedArrayBuffer: get(scope, 'SharedArrayBuffer'),
    storage: get(nav, 'storage'),
    locks: get(nav, 'locks'),
    performanceMemory: get(get(scope, 'performance'), 'memory'),
    maxTouchPoints: get(nav, 'maxTouchPoints'),
  };
}

/** `typeof value === 'function'` as a checked answer: true or false, null when the check itself threw. */
function isFunction(owner: unknown, key: string): boolean | null {
  try {
    if (owner === null || owner === undefined) return false;
    return typeof (owner as Record<string, unknown>)[key] === 'function';
  } catch {
    return null;
  }
}

async function estimateStorage(storage: unknown): Promise<{ quota: unknown; usage: unknown }> {
  try {
    if (!isFunction(storage, 'estimate')) return { quota: undefined, usage: undefined };
    const estimate = await (storage as { estimate(): Promise<unknown> }).estimate();
    return { quota: get(estimate, 'quota'), usage: get(estimate, 'usage') };
  } catch {
    return { quota: undefined, usage: undefined };
  }
}

/**
 * Gathers a snapshot from `env`. Resolves in every case; it never rejects and never throws.
 * Creates (and destroys) up to two GPU devices: the probe device `probeCapabilities` makes, and a
 * second one carrying `options.needs` as `requiredLimits`, so requested and granted limits can be
 * recorded. Each has its own fresh adapter.
 */
export async function takeCapabilitySnapshot(
  env: SnapshotEnvironment = currentSnapshotEnvironment(),
  options: TakeSnapshotOptions = {}
): Promise<CapabilitySnapshot> {
  try {
    let report: CapabilityReport | null = null;
    try {
      report = await probeCapabilities(env.probe);
    } catch {
      report = null;
    }

    let acquisition: AcquisitionRecord | null = null;
    if (report?.webgpu.status === 'available') {
      try {
        const acquired = await acquireDevice(env.probe.gpu, {
          needs: options.needs ?? pipelineNeedsForTier('desktop'),
        });
        acquisition = acquired.record;
        if (acquired.device) {
          // Deliberate teardown: this device exists only to read its limits.
          try {
            acquired.device.destroy();
          } catch {
            // Nothing to recover: the device was never given to anyone.
          }
        }
      } catch {
        acquisition = null;
      }
    }

    const { quota, usage } = await estimateStorage(env.storage);
    return buildCapabilitySnapshot({
      report,
      acquisition,
      deviceMemory: env.deviceMemory,
      hardwareConcurrency: env.probe.hardwareConcurrency,
      crossOriginIsolated: env.crossOriginIsolated,
      sharedArrayBufferAvailable: typeof env.sharedArrayBuffer === 'function',
      opfsAvailable: isFunction(env.storage, 'getDirectory'),
      webLocksAvailable: isFunction(env.locks, 'request'),
      storageQuotaBytes: quota,
      storageUsageBytes: usage,
      jsHeapLimitBytes: get(env.performanceMemory, 'jsHeapSizeLimit'),
      maxTouchPoints: env.maxTouchPoints,
    });
  } catch {
    return emptyCapabilitySnapshot();
  }
}
