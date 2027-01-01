import {
  admitFilterStack,
  gateFilterDialogRun,
  getFilterBudgetProfile,
  type FilterDialogGateCode,
  type FilterGpuLiveState,
} from '../filters/filter-admission.ts';
import type { RasterMaskSize } from '../filters/filter-memory-plan.ts';
import type { FilterParams, RegisteredFilterType } from '../filters/filter-registry.ts';
import type { FilterStack } from '../filters/filter-stack.ts';
import type { GpuLifecycleSnapshot } from '../filters/gpu-runner-lifecycle.ts';
import { getWebGL2FilterRunner } from '../filters/webgl2-filter-runner.ts';
import {
  rasterCommandBudgetRefusal,
  rasterCommandFailure,
  type RasterCommandRefusal,
} from './raster-command-refusal.ts';

/**
 * PEWORK-1033 (FLT-WIRE1): the live filter runs (a dialog's preview and OK, the Filter Gallery's preview and
 * Apply) ask the admission gate (`filters/filter-admission.ts`, PEWORK-1028) before anything is allocated, and
 * a refusal becomes a `RasterCommandRefusal` the user reads. Only these two hooks call it: replay (the `filter`
 * processor, history) never does, so admission can never refuse an undo or a redo (`filter-run-admission.test.ts`
 * scans for that).
 *
 * The memory and time budgets are inactive until a qualified profile is injected (`filter-budget-startup.ts`);
 * `needs-gpu` and the texture limit are checked with or without one.
 */

/** A live run: a preview, or the commit of OK / Apply. Replay is not one, and has no entry here. */
export type LiveFilterRunPurpose = 'preview' | 'commit';

/** The GPU as the gate reads it: `available` when a runner is in hand, else the lifecycle's state. */
export function filterLiveGpuState(
  gpuAvailable: boolean,
  snapshot: Pick<GpuLifecycleSnapshot, 'state'> | null | undefined
): FilterGpuLiveState {
  if (gpuAvailable) return 'available';
  const state = snapshot?.state;
  // A lifecycle that says `available` while no runner can be had is a runner that is not there.
  return state === undefined || state === 'available' ? 'unavailable' : state;
}

/**
 * The refusal for a gate answer, named for `label`. The budget and GPU codes keep the gate's sentence (it states
 * the estimate and the limit); a request the gate cannot read is a bug of ours, not the user's, so it reads as the
 * command's own failure for that purpose and is logged. The gate's closing "Your image is unchanged." reads as
 * every other raster-command refusal does, "Nothing was changed." (the gate module is PEWORK-1028's).
 */
export function filterAdmissionRefusal(
  code: FilterDialogGateCode,
  message: string,
  purpose: LiveFilterRunPurpose,
  label: string
): RasterCommandRefusal {
  const sentence = message.replace(/Your image is unchanged\.$/, 'Nothing was changed.');
  switch (code) {
    case 'needs-gpu':
      return Object.freeze({ code, message: sentence });
    case 'over-memory-budget':
    case 'over-time-budget':
    case 'over-replay-freeze-ceiling':
      return rasterCommandBudgetRefusal(code, label, sentence);
    case 'invalid-request':
      console.error(`${label}: the filter admission gate could not read the run: ${message}`);
      return rasterCommandFailure('filter', purpose === 'commit' ? 'commit-refused' : 'preview-failed', label);
  }
}

export type FilterDialogAdmissionInput = Readonly<{
  type: RegisteredFilterType;
  params: FilterParams;
  width: number;
  height: number;
  hasSelection: boolean;
  /** The selection's packed raster mask, where it has one. */
  rasterMask?: RasterMaskSize;
  purpose: LiveFilterRunPurpose;
  gpuState: FilterGpuLiveState;
  /** `MAX_TEXTURE_SIZE`, or null when unknown (never 0: the gate refuses that as a bad request). */
  maxTextureSize: number | null;
}>;

/**
 * Why a filter dialog's run must not start, or null when it may: `gateFilterDialogRun` with the replay freeze
 * guard left at its default, `'off'` (it is enforced only together with the checkpoint integration).
 */
export function filterDialogAdmissionRefusal(
  input: FilterDialogAdmissionInput,
  label: string
): RasterCommandRefusal | null {
  const gate = gateFilterDialogRun({
    type: input.type,
    params: input.params,
    width: input.width,
    height: input.height,
    hasSelection: input.hasSelection,
    rasterMask: input.rasterMask,
    purpose: input.purpose,
    gpuState: input.gpuState,
    maxTextureSize: input.maxTextureSize,
  });
  return gate.ok ? null : filterAdmissionRefusal(gate.code, gate.message, input.purpose, label);
}

export type FilterGalleryAdmissionInput = Readonly<{
  stack: FilterStack;
  width: number;
  height: number;
  hasSelection: boolean;
  /** The selection's packed raster mask, where it has one. */
  rasterMask?: RasterMaskSize;
  purpose: LiveFilterRunPurpose;
  gpuState: FilterGpuLiveState;
  maxTextureSize: number | null;
}>;

/** Why the Filter Gallery's run of `stack` must not start, or null: `admitFilterStack` (no freeze guard). */
export function filterGalleryAdmissionRefusal(
  input: FilterGalleryAdmissionInput,
  label: string
): RasterCommandRefusal | null {
  const admission = admitFilterStack({
    stack: input.stack,
    width: input.width,
    height: input.height,
    hasSelection: input.hasSelection,
    rasterMask: input.rasterMask,
    profile: getFilterBudgetProfile(),
    live: { gpuState: input.gpuState, maxTextureSize: input.maxTextureSize },
    purpose: input.purpose,
  });
  return admission.ok ? null : filterAdmissionRefusal(admission.reason, admission.message, input.purpose, label);
}

/** A runner probe that never throws: whether the WebGL2 path can run now. */
export const runnerGpuAvailable = (): boolean => {
  try {
    return getWebGL2FilterRunner() !== null;
  } catch {
    return false;
  }
};

/** The runner's texture limit per side, or null with no usable runner. */
export const runnerGpuMaxSide = (): number | null => {
  try {
    return getWebGL2FilterRunner()?.maxTextureSize ?? null;
  } catch {
    return null;
  }
};
