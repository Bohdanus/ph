/**
 * Loss and error telemetry for the GPU path (PEWORK-211).
 *
 * What it separates:
 *  - `device.destroy()` resolves `device.lost` with reason "destroyed". That is a teardown the app
 *    asked for. A driver reset or GPU-process crash reports "unknown". `classifyDeviceLost` maps the
 *    first to `deliberate: true` and everything else to `deliberate: false`, and `isCrash` is true
 *    only for the second. A deliberate teardown is still reported (so a leak of devices is visible)
 *    but is never counted as a crash.
 *
 * What it never sends. Events carry enumerations and the coarse tier (`desktop` or `mobile`), nothing
 * else: no adapter vendor, architecture or description, no exact memory, no quota in bytes, and none
 * of the free-form `message` strings that `GPUDeviceLostInfo` and `GPUError` carry, because driver
 * text can name the hardware. Unknown loss reasons are reported as `other`, not echoed.
 *
 * What it does not do. It observes: it never calls `preventDefault` on a context-lost event and
 * never destroys or recreates anything. A sink that throws is ignored; telemetry cannot break the
 * app. WebGPU has no canvas "context lost" event: a lost device is its signal, so a WebGPU canvas
 * is covered by `watchDevice`. `watchCanvas` covers the WebGL and 2D contexts.
 */
import type { StorageWatermarks, QuotaLevel } from './tiers.ts';
import { quotaLevel } from './tiers.ts';
import type { TierName } from './tier-table.ts';

export const TELEMETRY_SCHEMA_VERSION = 1 as const;

export type DeviceLostReason = 'destroyed' | 'unknown' | 'other';
export type GpuErrorKind = 'validation' | 'out-of-memory' | 'internal' | 'other';
export type CanvasSurface = 'webgl' | 'canvas2d';

type Common = { schema: typeof TELEMETRY_SCHEMA_VERSION; tier: TierName | null };

export type TelemetryEvent =
  | (Common & { type: 'uncaptured-error'; errorKind: GpuErrorKind })
  | (Common & { type: 'device-lost'; reason: DeviceLostReason; deliberate: boolean })
  | (Common & { type: 'context-lost'; surface: CanvasSurface })
  | (Common & { type: 'quota-watermark'; level: Exclude<QuotaLevel, 'unknown'> })
  | (Common & { type: 'tier-change'; from: TierName | null; source: 'auto' | 'override' });

export type TelemetryEventType = TelemetryEvent['type'];

export type TelemetrySink = (event: TelemetryEvent) => void;

/** Reads `reason` only. The message is deliberately ignored. */
export function classifyDeviceLost(info: unknown): { reason: DeviceLostReason; deliberate: boolean } {
  let raw: unknown;
  try {
    raw = info !== null && typeof info === 'object' ? (info as { reason?: unknown }).reason : undefined;
  } catch {
    raw = undefined;
  }
  const reason: DeviceLostReason = raw === 'destroyed' ? 'destroyed' : raw === 'unknown' ? 'unknown' : 'other';
  return { reason, deliberate: reason === 'destroyed' };
}

/** `validation`, `out-of-memory` or `internal` from a `GPUError`'s class name; anything else is `other`. */
export function classifyGpuError(error: unknown): GpuErrorKind {
  let name: unknown;
  try {
    name = error !== null && typeof error === 'object' ? (error as object).constructor?.name : undefined;
  } catch {
    name = undefined;
  }
  switch (name) {
    case 'GPUValidationError':
      return 'validation';
    case 'GPUOutOfMemoryError':
      return 'out-of-memory';
    case 'GPUInternalError':
      return 'internal';
    default:
      return 'other';
  }
}

/** A crash is a device loss nobody asked for, or a lost canvas context. Errors and teardowns are not. */
export function isCrash(event: TelemetryEvent): boolean {
  if (event.type === 'device-lost') return !event.deliberate;
  return event.type === 'context-lost';
}

/** The parts of a `GPUDevice` the telemetry touches. */
export type DeviceLike = {
  lost: Promise<unknown>;
  addEventListener?: (type: 'uncapturederror', listener: (event: unknown) => void) => void;
  removeEventListener?: (type: 'uncapturederror', listener: (event: unknown) => void) => void;
  onuncapturederror?: ((event: unknown) => void) | null;
};

/** The parts of a canvas (or an `OffscreenCanvas`) the telemetry touches. */
export type CanvasLike = {
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
};

export type TelemetryOptions = {
  /** The coarse tier currently in use, attached to every event. */
  tier?: () => TierName | null;
};

export type Telemetry = {
  /** Reports `device.lost` and uncaptured errors for `device`. Returns a function that stops reporting. */
  watchDevice(device: DeviceLike): () => void;
  /** Reports a lost WebGL or 2D context on `canvas`. Returns a function that stops reporting. */
  watchCanvas(canvas: CanvasLike, surface: CanvasSurface): () => void;
  /** Reports a change of level against `watermarks`, once per change. Unreadable usage is ignored. */
  reportQuota(usageBytes: unknown, watermarks: StorageWatermarks): void;
  /** Reports the first tier, and every later change of tier. */
  reportTier(choice: { tier: TierName; source: 'auto' | 'override' }): void;
};

export function createTelemetry(sink: TelemetrySink, options: TelemetryOptions = {}): Telemetry {
  let lastQuotaLevel: Exclude<QuotaLevel, 'unknown'> = 'ok';
  let lastTier: TierName | null = null;

  function currentTier(): TierName | null {
    try {
      return options.tier?.() ?? null;
    } catch {
      return null;
    }
  }

  function emit(event: DistributiveOmit<TelemetryEvent, keyof Common>, tier: TierName | null = currentTier()): void {
    try {
      sink({ schema: TELEMETRY_SCHEMA_VERSION, tier, ...event } as TelemetryEvent);
    } catch {
      // A sink failure must never reach the code that was being observed.
    }
  }

  return {
    watchDevice(device) {
      let active = true;
      const onError = (event: unknown) => {
        if (!active) return;
        let error: unknown;
        try {
          error = event !== null && typeof event === 'object' ? (event as { error?: unknown }).error : undefined;
        } catch {
          error = undefined;
        }
        emit({ type: 'uncaptured-error', errorKind: classifyGpuError(error) });
      };
      let attached: 'listener' | 'property' | 'none' = 'none';
      let previousHandler: DeviceLike['onuncapturederror'];
      try {
        if (typeof device.addEventListener === 'function') {
          device.addEventListener('uncapturederror', onError);
          attached = 'listener';
        } else {
          previousHandler = device.onuncapturederror;
          device.onuncapturederror = onError;
          attached = 'property';
        }
      } catch {
        attached = 'none';
      }
      try {
        Promise.resolve(device.lost).then(
          (info) => {
            if (!active) return;
            emit({ type: 'device-lost', ...classifyDeviceLost(info) });
          },
          () => {
            // `device.lost` never rejects in a conforming browser; a rejection is not a loss report.
          }
        );
      } catch {
        // An unreadable `lost` is not observable.
      }
      return () => {
        active = false;
        try {
          if (attached === 'listener') device.removeEventListener?.('uncapturederror', onError);
          else if (attached === 'property' && device.onuncapturederror === onError) {
            device.onuncapturederror = previousHandler ?? null;
          }
        } catch {
          // Detaching is best effort.
        }
      };
    },

    watchCanvas(canvas, surface) {
      let active = true;
      const type = surface === 'webgl' ? 'webglcontextlost' : 'contextlost';
      const onLost = () => {
        if (active) emit({ type: 'context-lost', surface });
      };
      try {
        canvas.addEventListener(type, onLost);
      } catch {
        active = false;
      }
      return () => {
        active = false;
        try {
          canvas.removeEventListener?.(type, onLost);
        } catch {
          // Detaching is best effort.
        }
      };
    },

    reportQuota(usageBytes, watermarks) {
      const level = quotaLevel(usageBytes, watermarks);
      if (level === 'unknown' || level === lastQuotaLevel) return;
      lastQuotaLevel = level;
      emit({ type: 'quota-watermark', level });
    },

    reportTier(choice) {
      if (lastTier === choice.tier) return;
      const from = lastTier;
      lastTier = choice.tier;
      // The event carries the tier being changed TO, whatever the supplier says at this instant.
      emit({ type: 'tier-change', from, source: choice.source }, choice.tier);
    },
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
