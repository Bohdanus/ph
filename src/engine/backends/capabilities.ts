/**
 * Backend capability probe and execution-path choice (PH-07, PEWORK-86).
 *
 * The probe runs INSIDE the environment that would execute the work (the render worker), not on
 * the main thread, because WebGPU availability can differ between the two.
 *
 * What it records is deliberately narrow and named for what was checked:
 *  - `layoutValidates` for a storage-texture format/access pair means only that a compute
 *    bind-group layout naming it was created without a validation error. It is NOT proof that
 *    a pipeline using it runs or reads back correctly; PEWORK-212 owns that proof. A WGSL module
 *    can compile while its layout is rejected, so the layout is the earliest honest check.
 *  - `isFallbackAdapter` says the browser itself labels the adapter a software fallback. A false
 *    value does not prove hardware: some software adapters (SwiftShader) are not labelled.
 *  - Optional features are requested only when the adapter lists them, and only the requested
 *    ones are reported as enabled on the probe device.
 */
import type { RasterStorageFormat } from '../contracts/raster';

/** Storage formats whose storage-texture access is worth knowing for the planned shaders. */
export const PROBED_STORAGE_FORMATS = [
  'rgba8unorm',
  'rgba16float',
  'rgba32float',
  'r32float',
  'r32uint',
  'r16float',
  'rg16float',
  'r8unorm',
] as const;

export type ProbedStorageFormat = (typeof PROBED_STORAGE_FORMATS)[number];

/** Optional WebGPU features requested when offered, because they change storage-format rules. */
export const INTERESTING_FEATURES = [
  'texture-formats-tier1',
  'texture-formats-tier2',
  'shader-f16',
  'float32-filterable',
  'bgra8unorm-storage',
  'rg11b10ufloat-renderable',
] as const;

export type StorageAccessResult = { writeOnly: boolean; readWrite: boolean };

export type WebGpuReport =
  | { status: 'absent' }
  | { status: 'no-adapter' }
  | { status: 'device-failed'; message: string }
  | {
      status: 'available';
      isFallbackAdapter: boolean | null;
      adapter: { vendor: string; architecture: string; description: string };
      adapterFeatures: string[];
      enabledFeatures: string[];
      limits: {
        maxTextureDimension2D: number;
        maxStorageBufferBindingSize: number;
        maxBufferSize: number;
        maxComputeWorkgroupStorageSize: number;
        maxStorageTexturesPerShaderStage: number;
      };
      /** See the file comment: a layout check, not a working-pipeline check. */
      layoutValidates: Record<ProbedStorageFormat, StorageAccessResult>;
    };

export type CapabilityReport = {
  version: 1;
  /** Where the probe ran: `worker` when inside a dedicated worker scope. */
  environment: 'worker' | 'window' | 'other';
  hardwareConcurrency: number | null;
  offscreenCanvas: boolean;
  webgpu: WebGpuReport;
};

/** GPUShaderStage.COMPUTE; the global is absent outside WebGPU-capable scopes. */
const COMPUTE_STAGE = 0x4;

export type ProbeEnvironment = {
  environment: CapabilityReport['environment'];
  gpu: GPU | undefined;
  hardwareConcurrency: number | null;
  offscreenCanvas: boolean;
};

/** Reads the probe inputs from the current global scope. */
export function currentProbeEnvironment(): ProbeEnvironment {
  const g = globalThis as typeof globalThis & {
    WorkerGlobalScope?: unknown;
    DedicatedWorkerGlobalScope?: new () => unknown;
  };
  let environment: CapabilityReport['environment'] = 'other';
  if (typeof g.DedicatedWorkerGlobalScope === 'function' && globalThis instanceof g.DedicatedWorkerGlobalScope) {
    environment = 'worker';
  } else if (typeof window !== 'undefined' && globalThis === window) {
    environment = 'window';
  }
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  return {
    environment,
    gpu: nav && 'gpu' in nav ? (nav.gpu as GPU | undefined) : undefined,
    hardwareConcurrency: typeof nav?.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : null,
    offscreenCanvas: typeof (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas === 'function',
  };
}

async function layoutValidates(
  device: GPUDevice,
  format: ProbedStorageFormat,
  access: GPUStorageTextureAccess
): Promise<boolean> {
  device.pushErrorScope('validation');
  let threw = false;
  try {
    device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: COMPUTE_STAGE, storageTexture: { access, format, viewDimension: '2d' } }],
    });
  } catch {
    // An enum value the browser does not know throws instead of raising a validation error.
    threw = true;
  }
  const error = await device.popErrorScope();
  return !threw && error === null;
}

/** Probes WebGPU in the given environment. Never throws; failures become report statuses. */
export async function probeCapabilities(env: ProbeEnvironment = currentProbeEnvironment()): Promise<CapabilityReport> {
  const base = {
    version: 1 as const,
    environment: env.environment,
    hardwareConcurrency: env.hardwareConcurrency,
    offscreenCanvas: env.offscreenCanvas,
  };
  if (!env.gpu) return { ...base, webgpu: { status: 'absent' } };
  let adapter: GPUAdapter | null;
  try {
    adapter = await env.gpu.requestAdapter();
  } catch {
    adapter = null;
  }
  if (!adapter) return { ...base, webgpu: { status: 'no-adapter' } };

  const adapterFeatures = [...adapter.features].map(String).sort();
  const wanted = INTERESTING_FEATURES.filter((f) => adapter.features.has(f));
  let device: GPUDevice;
  try {
    device = await adapter.requestDevice({ requiredFeatures: wanted as unknown as GPUFeatureName[] });
  } catch (error) {
    return {
      ...base,
      webgpu: { status: 'device-failed', message: error instanceof Error ? error.message : String(error) },
    };
  }
  try {
    const info = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
    const isFallback =
      (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter ??
      (info as (GPUAdapterInfo & { isFallbackAdapter?: boolean }) | undefined)?.isFallbackAdapter;
    const results = {} as Record<ProbedStorageFormat, StorageAccessResult>;
    for (const format of PROBED_STORAGE_FORMATS) {
      results[format] = {
        writeOnly: await layoutValidates(device, format, 'write-only'),
        readWrite: await layoutValidates(device, format, 'read-write'),
      };
    }
    return {
      ...base,
      webgpu: {
        status: 'available',
        isFallbackAdapter: typeof isFallback === 'boolean' ? isFallback : null,
        adapter: {
          vendor: info?.vendor ?? '',
          architecture: info?.architecture ?? '',
          description: info?.description ?? '',
        },
        adapterFeatures,
        enabledFeatures: [...device.features].map(String).sort(),
        limits: {
          maxTextureDimension2D: device.limits.maxTextureDimension2D,
          maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
          maxBufferSize: device.limits.maxBufferSize,
          maxComputeWorkgroupStorageSize: device.limits.maxComputeWorkgroupStorageSize,
          maxStorageTexturesPerShaderStage: device.limits.maxStorageTexturesPerShaderStage,
        },
        layoutValidates: results,
      },
    };
  } finally {
    device.destroy();
  }
}

/** Shape check for a report received over postMessage. Throws on anything malformed. */
export function parseCapabilityReport(value: unknown): CapabilityReport {
  const r = value as Partial<CapabilityReport> | null;
  if (r === null || typeof r !== 'object' || r.version !== 1) throw new Error('capability report must be version 1');
  if (r.environment !== 'worker' && r.environment !== 'window' && r.environment !== 'other') {
    throw new Error('capability report has an unknown environment');
  }
  const status = (r.webgpu as { status?: unknown } | undefined)?.status;
  if (status !== 'absent' && status !== 'no-adapter' && status !== 'device-failed' && status !== 'available') {
    throw new Error('capability report has an unknown webgpu status');
  }
  if (status === 'available') {
    const w = r.webgpu as Partial<Extract<WebGpuReport, { status: 'available' }>>;
    const isObject = (v: unknown) => v !== null && typeof v === 'object';
    if (!isObject(w.adapter) || !isObject(w.limits) || !isObject(w.layoutValidates)) {
      throw new Error('available webgpu report is missing adapter, limits or layoutValidates');
    }
    if (!Array.isArray(w.adapterFeatures) || !Array.isArray(w.enabledFeatures)) {
      throw new Error('available webgpu report is missing its feature lists');
    }
    for (const format of PROBED_STORAGE_FORMATS) {
      const entry = (w.layoutValidates as Record<string, unknown>)[format] as Partial<StorageAccessResult> | undefined;
      if (typeof entry?.writeOnly !== 'boolean' || typeof entry?.readWrite !== 'boolean') {
        throw new Error(`available webgpu report has no layout result for ${format}`);
      }
    }
  }
  return r as CapabilityReport;
}

export type ExecutionPath = { path: 'worker-cpu'; reason: string } | { path: 'refuse'; reason: string };

/**
 * Chooses how the prototype runs a tile operation (`execute`) on a document stored as `format`.
 * Composites choose their own path inside the worker (render-worker-core.ts): the GPU when the
 * worker scope has a device, else the CPU reference.
 *
 * Tile operations only execute on the worker CPU. A GPU is recorded, never required, so GPU
 * absence or a missing optional format cannot change the result. The CPU path uses float32,
 * which holds every supported storage format exactly, so no format is narrowed to 8 bits.
 * Without a working worker there is no path: the caller must leave the document untouched
 * (there is deliberately no main-thread fallback in this prototype).
 */
export function chooseExecutionPath(input: {
  workerReady: boolean;
  report: CapabilityReport | null;
  format: RasterStorageFormat;
}): ExecutionPath {
  if (!input.workerReady) return { path: 'refuse', reason: 'render worker is not available' };
  const gpu = input.report?.webgpu.status ?? 'unprobed';
  return {
    path: 'worker-cpu',
    reason: `float32 CPU path preserves ${input.format}; WebGPU ${gpu} is recorded but not used by tile operations`,
  };
}
