/**
 * Runtime gate for the second-photo picker. The ordinary open path stays untouched. This gate stays closed until
 * a reviewed static-PNG decode profile is installed and the shared export/open ledger is active.
 */
import {
  qualifyDecodePlan,
  type QualificationRuntime,
  type ReviewedQualification,
} from '../engine/memory/decode-profile-qualification.ts';
import type { DecodeProfile } from '../engine/memory/decode-peak-plan.ts';
import { admitPngHeader } from '../engine/memory/png-open-preflight.ts';
import { admitPngOpen, type OpenGrant, type OpenRefusal } from '../engine/memory/open-admission.ts';
import { PNG_HEADER_BYTES } from '../engine/memory/png-open-preflight.ts';
import type { WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { getWorkspaceLedger, openRefusalMessage } from './open-admission-gate.ts';

/** These phases make a decoder-only receipt insufficient to turn on a real editor route. */
const REQUIRED_ROUTE_PHASES = ['surface-stage', 'document-publication', 'retained-workspace'] as const;
const secondPhotoOpenEnabled = () => import.meta.env.VITE_ENABLE_SECOND_PHOTO_OPEN === 'true';

/**
 * A decode profile with the display ratio it was measured at: display canvases grow with its square, so no other ratio
 * is covered. The ratio is part of the profile so that `profileDigest` covers it. Receipts do not record it.
 */
export type SecondPhotoDecodeProfile = DecodeProfile & Readonly<{ devicePixelRatio: number }>;

export type SecondPhotoDecodeEvidence = Readonly<{
  profile: SecondPhotoDecodeProfile;
  qualification: ReviewedQualification;
  receipts: readonly unknown[];
}>;

/** Reads this process's runtime when called. Null when it cannot be identified; never the reviewed record's own words. */
export type SecondPhotoRuntimeObserver = () => QualificationRuntime | null;

export type SecondPhotoAdmissionRefusal = Readonly<{
  ok: false;
  reason: 'unqualified' | OpenRefusal['reason'];
  message: string;
}>;

export type SecondPhotoGrant = OpenGrant &
  Readonly<{
    isCurrent: () => boolean;
    /** Whether the reviewed envelope also covers these decoded axes, which an orientation can turn from the header's. */
    qualifiesDecoded: (width: number, height: number) => boolean;
  }>;

export type SecondPhotoAdmission = SecondPhotoGrant | SecondPhotoAdmissionRefusal;

let installedEvidence: SecondPhotoDecodeEvidence | null = null;
let installedObserver: SecondPhotoRuntimeObserver | null = null;

/**
 * Install only after a reviewer has bound a static-PNG profile to its receipts and exact runtime. No application
 * startup currently installs evidence, so the route is default-off. The setter is intentionally narrow and does not
 * mark an arbitrary profile qualified; every request is checked again by `qualifyDecodePlan`.
 *
 * Without `observeRuntime` every open is refused. The app has no such observer: nothing in it knows its own build id or
 * graphics backend, so the route cannot be qualified until one exists.
 */
export function installSecondPhotoDecodeEvidence(
  evidence: SecondPhotoDecodeEvidence | null,
  observeRuntime: SecondPhotoRuntimeObserver | null = null
): void {
  installedEvidence = evidence;
  installedObserver = observeRuntime;
}

type Observation = Readonly<{ runtime: QualificationRuntime; devicePixelRatio: number }>;

/** The live runtime and display, or null when either is unknown. */
function observe(): Observation | null {
  // Not `currentDevicePixelRatio`, which answers 1 for a ratio it cannot read.
  const { devicePixelRatio } = window;
  if (!Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) return null;
  try {
    const runtime = installedObserver?.();
    return runtime ? { runtime: { ...runtime }, devicePixelRatio } : null;
  } catch {
    return null;
  }
}

function sameObservation(a: Observation | null, b: Observation | null): boolean {
  if (!a || !b || a.devicePixelRatio !== b.devicePixelRatio) return false;
  const keys = new Set([...Object.keys(a.runtime), ...Object.keys(b.runtime)]) as Set<keyof QualificationRuntime>;
  return [...keys].every((key) => a.runtime[key] === b.runtime[key]);
}

/** Whether the operator explicitly enabled the pilot, independent of runtime qualification. */
export function isSecondPhotoOpenFeatureEnabled(): boolean {
  return secondPhotoOpenEnabled();
}

export function hasSecondPhotoOpenAdmission(): boolean {
  return isSecondPhotoOpenFeatureEnabled() && installedEvidence !== null && getWorkspaceLedger() !== null;
}

function unqualified(message: string): SecondPhotoAdmissionRefusal {
  return { ok: false, reason: 'unqualified', message };
}

/**
 * Read the bounded PNG header, bind a plan to the exact encoded size/runtime, then reserve synchronously before any
 * full-file preflight or decode. Static-only is enforced by the existing importer before it calls the browser decoder;
 * animated PNGs are rejected while the reservation is still held and never enter decode.
 */
export async function reserveSecondPhotoOpen(file: File): Promise<SecondPhotoAdmission> {
  const evidence = installedEvidence;
  const ledger: WorkspaceMemoryLedger | null = getWorkspaceLedger();
  if (!secondPhotoOpenEnabled() || !evidence || !ledger) {
    return unqualified(
      'Second-photo opening is unavailable until a reviewed decoder profile and shared memory ledger are active.'
    );
  }

  const observed = observe();
  let header: Uint8Array;
  try {
    header = new Uint8Array(await file.slice(0, PNG_HEADER_BYTES).arrayBuffer());
  } catch {
    return unqualified(`Cannot inspect "${file.name}" before decoding it. Try selecting the file again.`);
  }
  if (evidence !== installedEvidence || ledger !== getWorkspaceLedger()) {
    return unqualified('The decoder profile or memory ledger changed while the file was being checked. Try again.');
  }

  const headerResult = admitPngHeader(header);
  if (!headerResult.ok) {
    const refusal = admitPngOpen(header, ledger);
    if (refusal.ok) {
      refusal.pending.fail();
      return unqualified('The PNG header validators disagreed, so the file was not admitted.');
    }
    return { ...refusal, message: openRefusalMessage(refusal, file.name) };
  }

  if (!observed || !sameObservation(observed, observe())) {
    return unqualified(
      'Second-photo opening is disabled because the browser runtime is unknown or changed while the file was being checked.'
    );
  }
  if (observed.devicePixelRatio !== evidence.profile.devicePixelRatio) {
    return unqualified(
      'Second-photo opening is disabled because the profile was not reviewed at this display pixel ratio.'
    );
  }

  const qualify = (width: number, height: number) =>
    qualifyDecodePlan({
      request: {
        format: 'png',
        width,
        height,
        encodedBytes: file.size,
        // The loader performs bounded static/APNG validation after this reservation and before decoder entry.
        animated: false,
      },
      profile: evidence.profile,
      qualification: evidence.qualification,
      receipts: evidence.receipts,
      observedRuntime: observed.runtime,
    });
  const qualified = qualify(headerResult.width, headerResult.height);
  if (qualified.kind !== 'qualified') {
    return unqualified(`Second-photo opening is disabled: ${qualified.kind}: ${qualified.detail}`);
  }
  if (!evidence.qualification.claimsUpperBound) {
    return unqualified(
      'Second-photo opening is disabled because the reviewed profile does not claim a browser peak upper bound.'
    );
  }
  if (REQUIRED_ROUTE_PHASES.some((phase) => !evidence.qualification.requiredPhases.includes(phase))) {
    return unqualified(
      'Second-photo opening is disabled because the profile does not cover editor surface staging, document publication, and retained workspace phases.'
    );
  }
  if (qualified.plan.finalBytes !== qualified.plan.rgba8FloorBytes) {
    return unqualified(
      'Second-photo opening is disabled because the current ticket can retain only the decoded RGBA8 bitmap charge.'
    );
  }

  // Scratch, not peak headroom: adopting the bitmap does not show that the decoder has let go of its buffers.
  const result = admitPngOpen(header, ledger, { scratchBytes: qualified.plan.peakExtraBytes });
  if (result.ok) {
    return {
      ...result,
      isCurrent: () =>
        secondPhotoOpenEnabled() &&
        evidence === installedEvidence &&
        ledger === getWorkspaceLedger() &&
        sameObservation(observed, observe()),
      qualifiesDecoded: (width, height) => qualify(width, height).kind === 'qualified',
    };
  }
  return { ...result, message: openRefusalMessage(result, file.name) };
}
