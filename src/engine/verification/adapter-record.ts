/**
 * What adapter a harness run had, and whether that is acceptable (PEWORK-213).
 *
 * The record is derived from a capability snapshot (`src/engine/capability`), the one place that
 * probes the adapter, so there is no second probe here. The software/hardware class comes from
 * `summarizeAdapter` in the f16 fidelity probe, the repository's existing classification:
 * `software` when the browser labels the adapter a fallback (`isFallbackAdapter`) or its vendor,
 * architecture or description names a CPU rasterizer (SwiftShader, llvmpipe, lavapipe, softpipe,
 * WARP, Microsoft Basic Render). `hardware` therefore means "not labelled software and not named
 * like one", which is the strongest claim a page can make: the browser exposes no PCI id or driver
 * path, so a software adapter with an unrecognised name would be recorded as hardware.
 *
 * `judgeAdapter` is the smoke test's decision. A run that asked for a GPU must not pass because
 * WebGL2 happened to work: with no WebGPU adapter a strict run FAILS, and a run that asked for the
 * `software` profile but got another adapter FAILS too, because every number it would record would
 * carry the wrong label. The `webgl2` profile inverts the first rule: it asks for NO adapter, so
 * `no-adapter` (or `absent`) passes and any adapter fails, for the same reason (the run's label would
 * say WebGL2-only while WebGPU ran). Any other way of having no adapter (`device-failed`, `unknown`,
 * `no-snapshot`) fails too: it does not show WebGPU is off, only that the probe did not finish.
 */
import { summarizeAdapter } from '../backends/webgpu/f16-fidelity-probe.ts';
import type { CapabilitySnapshot } from '../capability/snapshot.ts';
import { profileRequiresNoAdapter, type GpuProfile } from './launch-profile.ts';

export type AdapterKind = 'software' | 'hardware';

/** Why the record says `kind`. */
export type AdapterKindBasis = 'fallback-flag' | 'software-name' | 'not-labelled-software';

export type AdapterRecord =
  | {
      status: 'available';
      kind: AdapterKind;
      kindBasis: AdapterKindBasis;
      isFallbackAdapter: boolean | null;
      vendor: string;
      architecture: string;
      description: string;
      /** `adapter.features`, sorted. */
      features: string[];
      /** Whether the adapter offers `shader-f16`. The CI software adapter does not, so f16 shaders cannot run there. */
      shaderF16: boolean;
      maxTextureDimension2D: number | null;
      maxComputeWorkgroupStorageSize: number | null;
    }
  | {
      status: 'none';
      /** The snapshot's GPU status: `absent`, `no-adapter`, `device-failed`, `unknown`, or `no-snapshot`. */
      reason: string;
    };

/** Describes the adapter a snapshot recorded. Total: a missing or malformed snapshot is `status: 'none'`. */
export function describeAdapter(snapshot: CapabilitySnapshot | null | undefined): AdapterRecord {
  const gpu = snapshot?.gpu;
  if (!gpu) return { status: 'none', reason: 'no-snapshot' };
  if (gpu.status !== 'available') return { status: 'none', reason: gpu.status };
  const summary = summarizeAdapter({
    vendor: gpu.adapter.vendor ?? '',
    architecture: gpu.adapter.architecture ?? '',
    description: gpu.adapter.description ?? '',
    isFallbackAdapter: gpu.isFallbackAdapter ?? undefined,
  });
  const basis: AdapterKindBasis =
    gpu.isFallbackAdapter === true
      ? 'fallback-flag'
      : summary.kind === 'software'
        ? 'software-name'
        : 'not-labelled-software';
  const limits = gpu.limits?.adapterLimits ?? null;
  return {
    status: 'available',
    kind: summary.kind,
    kindBasis: basis,
    isFallbackAdapter: gpu.isFallbackAdapter,
    vendor: summary.vendor,
    architecture: summary.architecture,
    description: summary.description,
    features: [...gpu.adapterFeatures].sort(),
    shaderF16: gpu.adapterFeatures.includes('shader-f16'),
    maxTextureDimension2D: limits?.maxTextureDimension2D ?? null,
    maxComputeWorkgroupStorageSize: limits?.maxComputeWorkgroupStorageSize ?? null,
  };
}

export type AdapterPolicy = {
  /** The launch profile the run was started with. */
  profile: GpuProfile;
  /** True when no adapter must fail the run (the harness configuration); false in the shared configuration. */
  strict: boolean;
};

export type AdapterVerdict =
  | { verdict: 'pass'; detail: string }
  | { verdict: 'fail'; detail: string }
  /** Only the non-strict policy skips; the reason is recorded with the skip. */
  | { verdict: 'skip'; detail: string };

/** The reasons that show WebGPU is OFF (as opposed to a probe that failed): the API is missing or answered no adapter. */
const WEBGPU_OFF_REASONS: readonly string[] = ['absent', 'no-adapter'];

/** The smoke test's decision about an adapter record under a policy. */
export function judgeAdapter(adapter: AdapterRecord, policy: AdapterPolicy): AdapterVerdict {
  if (profileRequiresNoAdapter(policy.profile)) {
    if (adapter.status === 'none') {
      return WEBGPU_OFF_REASONS.includes(adapter.reason)
        ? {
            verdict: 'pass',
            detail: `no WebGPU adapter (${adapter.reason}), as the ${policy.profile} profile requires`,
          }
        : {
            verdict: 'fail',
            detail: `profile ${policy.profile} needs proof that WebGPU is off, and the probe said ${adapter.reason}, which is a failed probe, not an absent adapter`,
          };
    }
    return {
      verdict: 'fail',
      detail: `profile ${policy.profile} was requested but a WebGPU adapter exists (${adapter.vendor || 'unknown vendor'} / ${adapter.architecture || 'unknown architecture'}, ${adapter.kind}): the launch flags did not take effect, so the run would not be WebGL2-only`,
    };
  }
  if (adapter.status === 'none') {
    const detail = `no usable WebGPU adapter (${adapter.reason})`;
    return policy.strict
      ? { verdict: 'fail', detail: `${detail}: a run without a GPU adapter cannot pass, WebGL2 working does not count` }
      : { verdict: 'skip', detail };
  }
  const named = `${adapter.vendor || 'unknown vendor'} / ${adapter.architecture || 'unknown architecture'} (${adapter.kind})`;
  if (policy.profile === 'software' && adapter.kind !== 'software') {
    return {
      verdict: 'fail',
      detail: `profile software was requested but the adapter is ${named}: the launch flags did not take effect, so the numbers would be mislabelled`,
    };
  }
  return { verdict: 'pass', detail: named };
}
