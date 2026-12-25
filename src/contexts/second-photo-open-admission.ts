/**
 * Runtime gate for the second-photo picker. The ordinary open path stays untouched. This gate stays closed until
 * a reviewed static-PNG decode profile is installed and the shared export/open ledger is active.
 */
import {
  qualifyDecodePlan,
  type QualificationRuntime,
  type ReviewedQualification,
} from '../engine/memory/decode-profile-qualification.ts';
import type { DecodePlan, DecodeProfile } from '../engine/memory/decode-peak-plan.ts';
import { admitPngHeader } from '../engine/memory/png-open-preflight.ts';
import { admitPngOpen, type OpenGrant, type OpenRefusal } from '../engine/memory/open-admission.ts';
import { PNG_HEADER_BYTES } from '../engine/memory/png-open-preflight.ts';
import {
  LedgerError,
  checkedAdd,
  checkedMul,
  type WorkspaceMemoryLedger,
} from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { getWorkspaceLedger, openRefusalMessage } from './open-admission-gate.ts';
import {
  observeOutgoingPhoto,
  type OutgoingCharge,
  type OutgoingPhoto,
  type OutgoingRefusal,
} from './outgoing-photo-admission.ts';

/** These phases make a decoder-only receipt insufficient to turn on a real editor route. */
const REQUIRED_ROUTE_PHASES = ['surface-stage', 'document-publication', 'retained-workspace'] as const;
const secondPhotoOpenEnabled = () => import.meta.env.VITE_ENABLE_SECOND_PHOTO_OPEN === 'true';
/** The document canvas, the tool and rectangle overlays, and the marching ants. */
const STAGED_CANVASES = 4;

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
  reason: 'unqualified' | OpenRefusal['reason'] | OutgoingRefusal['reason'];
  message: string;
}>;

/**
 * What an admission that was given the outgoing photo holds for it. Its document's disposal returns the photo's part.
 * The caller owns the rest: `rollback` when the second photo was not added, `releaseWorkspace` when the workspace goes.
 */
export type OutgoingPhotoHold = Readonly<{
  bytes: OutgoingCharge['bytes'];
  /** Returns both parts. Answers false and returns nothing while the second photo's decode or scratch is unsettled. */
  rollback: () => boolean;
  releaseWorkspace: () => void;
}>;

export type SecondPhotoGrant = OpenGrant &
  Readonly<{
    outgoing?: OutgoingPhotoHold;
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

function outgoingRefusal({ reason, detail }: OutgoingRefusal, fileName: string): SecondPhotoAdmissionRefusal {
  const cause = {
    'outgoing-unknown': `the memory used by the current photo cannot be counted (${detail})`,
    'outgoing-changed': 'the current photo changed while the new one was being checked; try again',
    'over-budget': 'there is not enough memory to keep the current photo open beside it',
    'size-mismatch': 'the memory used by the current photo is already recorded at another size',
  }[reason];
  return { ok: false, reason, message: `Cannot open "${fileName}": ${cause}.` };
}

/**
 * Whether the surface stage, and so the charge, holds the decoded raster plus the four canvases staged for it. Their
 * axes are rounded one by one, as `prepareDocumentSurfaces` does; a quarter turn gives the same product.
 */
function coversStagedSurfaces(plan: DecodePlan, width: number, height: number, ratio: number): boolean {
  try {
    const canvas = checkedMul(checkedMul(Math.round(width * ratio), Math.round(height * ratio)), 4);
    const needed = checkedAdd(plan.finalBytes, checkedMul(canvas, STAGED_CANVASES));
    const stages = plan.phases.filter((phase) => phase.phase === 'surface-stage').map((phase) => phase.bytes);
    const charged = plan.finalBytes + plan.peakExtraBytes;
    return stages.length > 0 && [charged, ...stages].every((bytes) => Number.isSafeInteger(bytes) && bytes >= needed);
  } catch (error) {
    if (error instanceof LedgerError) return false;
    throw error;
  }
}

/** The hold that goes with a grant, its photo part already tied to the document it was counted from. */
function holdFor(grant: OpenGrant, charge: OutgoingCharge, photo: OutgoingPhoto): OutgoingPhotoHold {
  const { sources, documentId, generation } = photo;
  sources.registry.attachDocumentRelease(documentId, charge.releasePhoto, generation);
  return Object.freeze({
    bytes: charge.bytes,
    rollback: () => {
      const { state } = grant.pending;
      if (state === 'pending' || state === 'cancelled' || grant.scratch?.held) return false;
      charge.releasePhoto();
      charge.releaseWorkspace();
      return true;
    },
    releaseWorkspace: charge.releaseWorkspace,
  });
}

/**
 * Read the bounded PNG header, bind a plan to the exact encoded size/runtime, then reserve synchronously before any
 * full-file preflight or decode. Static-only is enforced by the existing importer before it calls the browser decoder;
 * animated PNGs are rejected while the reservation is still held and never enter decode.
 *
 * With `outgoing`, the open photo is counted before the header read, then recounted, charged and followed by the
 * reservation in one synchronous block. Any refusal leaves the ledger as it was.
 */
export async function reserveSecondPhotoOpen(file: File, outgoing?: OutgoingPhoto): Promise<SecondPhotoAdmission> {
  const evidence = installedEvidence;
  const ledger: WorkspaceMemoryLedger | null = getWorkspaceLedger();
  if (!secondPhotoOpenEnabled() || !evidence || !ledger) {
    return unqualified(
      'Second-photo opening is unavailable until a reviewed decoder profile and shared memory ledger are active.'
    );
  }

  const counted = outgoing && observeOutgoingPhoto(outgoing);
  if (counted && !counted.ok) return outgoingRefusal(counted, file.name);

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

  if (!coversStagedSurfaces(qualified.plan, headerResult.width, headerResult.height, observed.devicePixelRatio)) {
    return unqualified(
      'Second-photo opening is disabled because the profile does not cover the four canvases staged at this size.'
    );
  }

  // Nothing below yields, so no other open can take the room between the charge and the reservation.
  const charge = counted?.charge(ledger);
  if (charge && !charge.ok) return outgoingRefusal(charge, file.name);
  const giveBack = () => {
    charge?.releasePhoto();
    charge?.releaseWorkspace();
  };

  // Scratch, not peak headroom: adopting the bitmap does not show that the decoder has let go of its buffers.
  let result: ReturnType<typeof admitPngOpen>;
  try {
    result = admitPngOpen(header, ledger, { scratchBytes: qualified.plan.peakExtraBytes });
  } catch (error) {
    giveBack();
    throw error;
  }
  if (result.ok) {
    return {
      ...result,
      ...(charge && outgoing ? { outgoing: holdFor(result, charge, outgoing) } : {}),
      isCurrent: () =>
        secondPhotoOpenEnabled() &&
        evidence === installedEvidence &&
        ledger === getWorkspaceLedger() &&
        sameObservation(observed, observe()),
      qualifiesDecoded: (width, height) => qualify(width, height).kind === 'qualified',
    };
  }
  giveBack();
  return { ...result, message: openRefusalMessage(result, file.name) };
}
