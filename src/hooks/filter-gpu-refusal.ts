import { FilterGpuUnavailableError } from '../filters/webgl2-filter-runner.ts';
import type { GpuFailureReason, GpuLifecycleSnapshot } from '../filters/gpu-runner-lifecycle.ts';
import type { RasterCommandRefusal } from './raster-command-refusal.ts';

/**
 * The `needs-gpu` refusals of the filters with a GPU form (PEWORK-1027, audit A1/A2). Those filters
 * run on the GPU only; there is no CPU tier at any layer size (the former 65,536-pixel CPU gate,
 * `FILTER_DIALOG_CPU_MAX_PIXELS`, is gone). Every `GpuFailureReason` maps to the one code `needs-gpu`
 * with a sentence the user reads; the filters that run in slices (Median, Surface Blur, Dust and
 * Scratches) have no GPU form and are never refused here.
 */

const sides = (width: number | undefined, height: number | undefined) =>
  [width, height].map((side) => (side === undefined ? '?' : side.toLocaleString())).join(' x ');

export type FilterGpuRefusalDetail = Readonly<{
  /** The GPU state is `blocked`: nothing will change until the page is reloaded. */
  blocked?: boolean;
  width?: number;
  height?: number;
  gpuMaxSide?: number | null;
}>;

/** The refusal for `reason`, named for `label`. */
export function filterGpuRefusal(
  reason: GpuFailureReason,
  label: string,
  { blocked = false, width, height, gpuMaxSide }: FilterGpuRefusalDetail = {}
): RasterCommandRefusal {
  const message = (() => {
    // Blocked for a reason other than no WebGL2 or losses: the GPU is there, and could not be set up.
    if (blocked && reason !== 'no-webgl2' && reason !== 'context-lost') {
      return `${label} needs the GPU, and the GPU could not be set up for filters in this session. Reload the page to try again. Nothing was changed.`;
    }
    switch (reason) {
      case 'no-webgl2':
        return `${label} needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.`;
      case 'context-lost':
        return blocked
          ? `${label} needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.`
          : `${label} needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed.`;
      case 'out-of-memory':
        return `${label} needs more GPU memory than is free for a layer this size. Try a smaller layer or close other tabs. Nothing was changed.`;
      case 'texture-limit':
        return `${label} cannot run on this GPU for a layer ${sides(width, height)} pixels: a side is over its texture limit${
          gpuMaxSide === undefined || gpuMaxSide === null ? '' : ` of ${gpuMaxSide.toLocaleString()} pixels`
        }. Nothing was changed.`;
      case 'compile':
        return `${label} could not prepare its GPU program on this device. Nothing was changed.`;
      case 'gl-error':
        return `${label} failed on the GPU. Nothing was changed.`;
    }
  })();
  return Object.freeze({ code: 'needs-gpu', message });
}

/** The refusal for a thrown error, when it is a GPU refusal; null for any other error. */
export function filterGpuRefusalForError(error: unknown, label: string): RasterCommandRefusal | null {
  return error instanceof FilterGpuUnavailableError ? filterGpuRefusal(error.reason, label) : null;
}

export type FilterDialogGpuInput = Readonly<{
  gpuAvailable: boolean;
  /** The lifecycle, for the reason when the GPU is not available. Absent: `no-webgl2`. */
  gpuState?: Pick<GpuLifecycleSnapshot, 'state' | 'reason'> | null;
  width?: number;
  height?: number;
  /** The longest side the GPU takes, or null when unknown. */
  gpuMaxSide?: number | null;
}>;

/**
 * Why a GPU-form filter's dialog cannot run on this layer, before anything runs: no usable GPU, at
 * any size, or a side over the texture limit. Null when it can run.
 */
export function filterDialogGpuRefusal(
  { gpuAvailable, gpuState, width, height, gpuMaxSide }: FilterDialogGpuInput,
  label: string
): RasterCommandRefusal | null {
  if (!gpuAvailable) {
    // No runner. Blocked: the reason it was blocked for. Lost or being restored (whatever failed on
    // the way): the GPU is gone for now and may come back. Otherwise no context could be had at all.
    if (gpuState?.state === 'blocked')
      return filterGpuRefusal(gpuState.reason ?? 'no-webgl2', label, { blocked: true });
    const gone = gpuState?.state === 'lost' || gpuState?.state === 'restoring';
    return filterGpuRefusal(gone ? 'context-lost' : 'no-webgl2', label);
  }
  const limit = gpuMaxSide ?? null;
  const over = limit !== null && ((width !== undefined && width > limit) || (height !== undefined && height > limit));
  return over ? filterGpuRefusal('texture-limit', label, { width, height, gpuMaxSide: limit }) : null;
}

/**
 * The reason a menu item of a GPU-form filter is disabled, or null while it may be offered: only a
 * `blocked` GPU disables it ahead of time. `unknown`, `lost` and `restoring` may still give a GPU, so
 * the dialog asks again when it opens.
 */
export function filterMenuGpuRefusal(
  gpuState: Pick<GpuLifecycleSnapshot, 'state' | 'reason'>,
  label: string
): RasterCommandRefusal | null {
  return gpuState.state === 'blocked'
    ? filterGpuRefusal(gpuState.reason ?? 'no-webgl2', label, { blocked: true })
    : null;
}
