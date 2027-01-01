/**
 * Runtime gate for the second-photo picker. The ordinary open path stays untouched. This gate stays closed until
 * a reviewed static-PNG decode profile is installed and the shared export/open ledger is active. A development
 * build can also take a test-only profile, so that browser tests drive the real route (`installTestOnlySecondPhotoProfile`);
 * a production build refuses one.
 *
 * THE CALLER'S ORDER, for a grant made with `outgoing` (A is the open photo, B the one being added):
 *
 *  1. `grant = await reserveSecondPhotoOpen(file, outgoing)`. A refusal or a throw holds nothing.
 *  2. Decode, `adopt` the bitmap through the ticket, stage the canvases, publish B.
 *  3. As soon as B is the live document, `grant.outgoing.commit(B's document id)`, also on the paths where publication
 *     reported an error but B is live. From then on `rollback` answers false; it also does before `commit`, once B's bitmap is
 *     adopted and a document other than A is on screen.
 *  4. At the point where the scratch is really gone (decode settled, and every staged or replaced canvas freed:
 *     `stagedSurfaces.whenSettled`), `grant.outgoing.drain()`. It charges the canvases now on screen and only then
 *     returns the scratch. `grant.scratch.drained()` does the same, and throws `DisplayNotChargedError` where `drain`
 *     answers a refusal. A canvas that could not be freed means neither is called: the scratch stays charged.
 *
 * IF B IS NOT PUBLISHED. Dispose B's document if it was adopted, settle the ticket (`fail`, or `decodeSettled` after a
 * cancel), then at the drain point `grant.outgoing.drain()` and after it, in the same callback,
 * `grant.outgoing.rollback()`. Before the drain `rollback` answers false and releases nothing, so a call placed only in
 * a `catch` strands A's charge. It also answers false while the ticket is pending or cancelled (a bitmap that would not
 * close): A and the reservation then stay charged.
 *
 * IF `drain` REFUSES after publication (only then does it refuse), the scratch stays charged and stands for the
 * canvases. It can be called again once memory has been returned. With canvases of the size the header gave, at the
 * reviewed display ratio, it fits: the scratch covers the four of them and `drain` hands its room over when there is no
 * other.
 *
 * AFTERWARDS. Switching between A and B, or closing either, needs no call: the display entry stays at the larger of the
 * two and shrinks when a parked photo's document is disposed. Closing the larger photo while it is on screen leaves the
 * entry high (the canvases have not resized yet): call `rechargeWorkspaceDisplay` once the neighbour is painted. NOT
 * COVERED until that call: a new
 * display ratio (a parked photo keeps the size seen at the old one), a photo that grows (crop, image or canvas size),
 * and a larger photo put on screen later by any other route. Call `releaseWorkspaceCharge` when the workspace goes (both
 * in workspace-memory-charge.ts).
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
import { reserveForHolderWithScratch, type ScratchHold } from '../engine/memory/workspace-holder-lease.ts';
import { isAutosaveRunning } from './autosave-activity.ts';
import { DISPLAY_CANVAS_COUNT } from './display-canvases.ts';
import {
  PREVIEW_MAX_ENCODED_BYTES,
  PREVIEW_SIZE_LIMIT,
  isMultiPhotoPreview,
  isPreviewSize,
} from './multi-photo-preview.ts';
import { getWorkspaceLedger, openRefusalMessage } from './open-admission-gate.ts';
import {
  observeOutgoingPhoto,
  type OutgoingCharge,
  type OutgoingPhoto,
  type OutgoingRefusal,
} from './outgoing-photo-admission.ts';
import type { DisplayChargeRefusal, DisplayChargeResult, RoomLender } from './workspace-memory-charge.ts';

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
  reason: 'unqualified' | OpenRefusal['reason'] | OutgoingRefusal['reason'];
  message: string;
}>;

/**
 * What an admission that was given the outgoing photo holds for it, and the calls its caller owes (see the order above).
 * The outgoing document's disposal returns the photo's part by itself.
 */
export type OutgoingPhotoHold = Readonly<{
  bytes: OutgoingCharge['bytes'];
  /**
   * The second photo is published as `secondDocumentId`; a commit that comes after a switch away from it still names it.
   * Answers false, and changes nothing, before its bitmap is adopted, after a rollback, or for the outgoing photo's id.
   */
  commit: (secondDocumentId: string) => boolean;
  /** Charges the canvases on screen, then returns the scratch. Idempotent once the scratch is back. */
  drain: () => DisplayChargeResult;
  /**
   * The second photo was not published: returns both parts, once. Answers false and returns nothing after `commit`, or
   * while the second photo's decode or scratch is unsettled.
   */
  rollback: () => boolean;
}>;

/** `grant.scratch.drained()` could not charge the canvases on screen. The scratch is still charged. */
export class DisplayNotChargedError extends Error {
  readonly reason: DisplayChargeRefusal['reason'];
  constructor({ reason, detail }: DisplayChargeRefusal) {
    super(`the display canvases are not charged (${reason}: ${detail}), so the scratch was not returned`);
    this.name = 'DisplayNotChargedError';
    this.reason = reason;
  }
}

export type SecondPhotoGrant = OpenGrant &
  Readonly<{
    outgoing?: OutgoingPhotoHold;
    isCurrent: () => boolean;
    /** Whether the reviewed envelope also covers these decoded axes, which an orientation can turn from the header's. */
    qualifiesDecoded: (width: number, height: number) => boolean;
  }>;

export type SecondPhotoAdmission = SecondPhotoGrant | SecondPhotoAdmissionRefusal;

/**
 * The browser harness's stand-in for reviewed evidence (PEWORK-1432). It measures and qualifies nothing: it only states
 * which small PNGs the harness will open. The charge is the gate's own arithmetic on the shared ledger.
 */
export type TestOnlySecondPhotoProfile = Readonly<{
  kind: 'test-only';
  maxWidth: number;
  maxHeight: number;
  maxEncodedBytes: number;
}>;

/** The largest axis and file a test-only profile may state: far below any size whose memory would need a measurement. */
export const TEST_ONLY_MAX_AXIS = 512;
export const TEST_ONLY_MAX_ENCODED_BYTES = 1024 * 1024;

let installedEvidence: SecondPhotoDecodeEvidence | null = null;
let installedObserver: SecondPhotoRuntimeObserver | null = null;
let installedTestProfile: TestOnlySecondPhotoProfile | null = null;

const isWithin = (value: unknown, limit: number) =>
  Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= limit;

/** `import.meta.env.DEV` is a build constant: in a production build this is `null` whatever was installed or set. */
const testProfile = (): TestOnlySecondPhotoProfile | null => (import.meta.env.DEV ? installedTestProfile : null);

/**
 * Installs, or with `null` removes, the test-only profile. Answers whether one is now installed: false in a production
 * build, and for a profile that states no bounds or bounds above the limits here. While one is installed the route counts
 * as enabled, so a test needs no feature flag; reviewed evidence, with the flag on, still takes precedence.
 */
export function installTestOnlySecondPhotoProfile(profile: TestOnlySecondPhotoProfile | null): boolean {
  installedTestProfile =
    import.meta.env.DEV &&
    profile?.kind === 'test-only' &&
    isWithin(profile.maxWidth, TEST_ONLY_MAX_AXIS) &&
    isWithin(profile.maxHeight, TEST_ONLY_MAX_AXIS) &&
    isWithin(profile.maxEncodedBytes, TEST_ONLY_MAX_ENCODED_BYTES)
      ? Object.freeze({ ...profile })
      : null;
  return installedTestProfile !== null;
}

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

type Observation = Readonly<{ runtime: QualificationRuntime | null; devicePixelRatio: number }>;

/** The live display alone, or null when its ratio is unknown. A test-only profile binds no runtime. */
function observeDisplay(): Observation | null {
  // Not `currentDevicePixelRatio`, which answers 1 for a ratio it cannot read.
  const { devicePixelRatio } = window;
  return Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? { runtime: null, devicePixelRatio } : null;
}

/** The live runtime and display, or null when either is unknown. */
function observe(): Observation | null {
  const display = observeDisplay();
  if (!display) return null;
  const { devicePixelRatio } = display;
  try {
    const runtime = installedObserver?.();
    return runtime ? { runtime: { ...runtime }, devicePixelRatio } : null;
  } catch {
    return null;
  }
}

function sameObservation(a: Observation | null, b: Observation | null): boolean {
  if (!a || !b || a.devicePixelRatio !== b.devicePixelRatio) return false;
  const keys = new Set([...Object.keys(a.runtime ?? {}), ...Object.keys(b.runtime ?? {})]) as Set<
    keyof QualificationRuntime
  >;
  return [...keys].every((key) => a.runtime?.[key] === b.runtime?.[key]);
}

/** Whether the operator explicitly enabled the pilot, independent of runtime qualification. */
export function isSecondPhotoOpenFeatureEnabled(): boolean {
  return secondPhotoOpenEnabled() || isMultiPhotoPreview() || testProfile() !== null;
}

export function hasSecondPhotoOpenAdmission(): boolean {
  const installed =
    (secondPhotoOpenEnabled() && installedEvidence !== null) || isMultiPhotoPreview() || testProfile() !== null;
  return installed && getWorkspaceLedger() !== null;
}

function unqualified(message: string): SecondPhotoAdmissionRefusal {
  return { ok: false, reason: 'unqualified', message };
}

/** An autosave's buffers cannot be counted while it runs. It ends by itself, so the remedy is only to ask again. */
export const savingRecoveryMessage = (attempted: string) =>
  `Cannot ${attempted} yet: a recovery copy is being saved. Try again in a moment.`;

function outgoingRefusal({ reason, detail }: OutgoingRefusal, attempted: string): SecondPhotoAdmissionRefusal {
  if (reason === 'outgoing-unknown' && detail === 'pending-work: autosave') {
    return { ok: false, reason, message: savingRecoveryMessage(attempted) };
  }
  const cause = {
    'outgoing-unknown': `the memory used by the current photo cannot be counted (${detail})`,
    'outgoing-changed': 'the current photo changed while the new one was being checked; try again',
    'over-budget': 'there is not enough memory to keep the current photo open beside it',
    'size-mismatch': 'the memory used by the current photo is already recorded at another size',
  }[reason];
  const remedy = reason === 'outgoing-unknown' ? uncountedRemedy(detail) : '';
  return { ok: false, reason, message: `Cannot ${attempted}: ${cause}.${remedy}` };
}

const NEW_IMAGE = 'create a new image';

/** What File > New beside a photo would be refused for before its dialog's answer is taken, or null. */
export const newPhotoSubmitRefusal = () => (isAutosaveRunning() ? savingRecoveryMessage(NEW_IMAGE) : null);

/** What the person can do about a state of the current photo that the count does not take, for those they can leave. */
function uncountedRemedy(detail: string): string {
  if (detail.startsWith('unsupported-tool:')) return ' Select the Move tool and try again.';
  if (detail.startsWith('selection:')) return ' Clear the selection and try again.';
  return '';
}

/**
 * Whether the surface stage, and so the charge, holds the decoded raster plus the four canvases staged for it. Their
 * axes are rounded one by one, as `prepareDocumentSurfaces` does; a quarter turn gives the same product.
 */
function coversStagedSurfaces(plan: DecodePlan, width: number, height: number, ratio: number): boolean {
  try {
    const canvas = checkedMul(checkedMul(Math.round(width * ratio), Math.round(height * ratio)), 4);
    const needed = checkedAdd(plan.finalBytes, checkedMul(canvas, DISPLAY_CANVAS_COUNT));
    const stages = plan.phases.filter((phase) => phase.phase === 'surface-stage').map((phase) => phase.bytes);
    const charged = plan.finalBytes + plan.peakExtraBytes;
    return stages.length > 0 && [charged, ...stages].every((bytes) => Number.isSafeInteger(bytes) && bytes >= needed);
  } catch (error) {
    if (error instanceof LedgerError) return false;
    throw error;
  }
}

/**
 * The grant with the outgoing photo's hold, its photo part tied to the document it was counted from, and its scratch
 * guarded so that it cannot come back while the canvases it covers are uncharged.
 */
function withOutgoing(
  grant: OpenGrant,
  charge: OutgoingCharge,
  { sources, documentId, generation }: OutgoingPhoto,
  ledger: WorkspaceMemoryLedger
): OpenGrant & Readonly<{ outgoing: OutgoingPhotoHold }> {
  const raw = grant.scratch!;
  const detachPhoto = sources.registry.attachDocumentRelease(documentId, charge.releasePhoto, generation);
  let current: Pick<ScratchHold, 'drained'> = raw;
  const lender: RoomLender = {
    lend: () => current.drained(),
    takeBack: () => {
      const again = ledger.tryReserve(0, raw.bytes);
      if (!again.ok) throw new Error(`the scratch could not be reserved again: ${again.message}`);
      const { reservation } = again;
      current = {
        drained() {
          if (reservation.state === 'pending') reservation.fail();
        },
      };
    },
  };
  let outcome: 'open' | 'committed' | 'rolled-back' = 'open';
  // Only a `drain` that charged the canvases sets this: room that was lent and not taken back does not count.
  let returned = false;
  // B is in the workspace: committed, or plainly so, its bitmap adopted and another document than A on screen.
  const published = () =>
    outcome === 'committed' ||
    (grant.pending.state === 'materialized' && sources.store.getCurrentState().documentId !== documentId);
  const drain = (): DisplayChargeResult => {
    if (returned) return { ok: true };
    const charged = charge.chargeDisplay(lender);
    // With nothing published, `rollback` is about to return A's whole charge, whatever is on screen now, so a refusal
    // here must not strand it.
    if (!charged.ok && published()) return charged;
    current.drained();
    returned = true;
    return { ok: true };
  };
  const scratch: ScratchHold = Object.freeze({
    bytes: raw.bytes,
    get held() {
      return !returned;
    },
    drained() {
      const result = drain();
      if (!result.ok) throw new DisplayNotChargedError(result);
    },
  });
  const outgoing: OutgoingPhotoHold = Object.freeze({
    bytes: charge.bytes,
    commit: (secondDocumentId) => {
      if (outcome === 'open' && grant.pending.state === 'materialized' && secondDocumentId !== documentId) {
        // Recorded first: a release that throws inside the commit must not leave the hold open to a rollback.
        outcome = 'committed';
        charge.commit(secondDocumentId);
      }
      return outcome === 'committed';
    },
    drain,
    rollback: () => {
      if (outcome === 'rolled-back') return true;
      if (published()) return false;
      const { state } = grant.pending;
      if (state === 'pending' || state === 'cancelled' || !returned) return false;
      outcome = 'rolled-back';
      charge.rollback();
      // Nothing is left for the outgoing photo's disposal to return.
      detachPhoto();
      return true;
    },
  });
  return { ...grant, scratch, outgoing };
}

/** Runs every step of giving back a grant that will not be returned; the error that stopped it stays the one reported. */
function abandonQuietly(steps: readonly (() => void)[]) {
  for (const step of steps) {
    try {
      step();
    } catch (fault) {
      console.error('Second-photo admission cleanup failed; what was not released stays charged', fault);
    }
  }
}

/** What one installed source of admission answers for one file: the scratch to hold, or why it does not cover it. */
type Judgement = SecondPhotoAdmissionRefusal | Readonly<{ ok: true; scratchBytes: number; covers: Covers }>;
type Covers = (width: number, height: number) => boolean;

type AdmissionSource = Readonly<{
  observe: () => Observation | null;
  /** Whether the profile this request started with is still the installed one. */
  isInstalled: () => boolean;
  judge: (
    observed: Observation,
    header: Readonly<{ width: number; height: number }>,
    encodedBytes: number
  ) => Judgement;
}>;

function reviewedSource(evidence: SecondPhotoDecodeEvidence): AdmissionSource {
  return {
    observe,
    isInstalled: () => evidence === installedEvidence,
    judge(observed, header, encodedBytes) {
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
            encodedBytes,
            // The loader performs bounded static/APNG validation after this reservation and before decoder entry.
            animated: false,
          },
          profile: evidence.profile,
          qualification: evidence.qualification,
          receipts: evidence.receipts,
          observedRuntime: observed.runtime!,
        });
      const qualified = qualify(header.width, header.height);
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
      if (!coversStagedSurfaces(qualified.plan, header.width, header.height, observed.devicePixelRatio)) {
        return unqualified(
          'Second-photo opening is disabled because the profile does not cover the four canvases staged at this size.'
        );
      }
      return {
        ok: true,
        scratchBytes: qualified.plan.peakExtraBytes,
        covers: (width, height) => qualify(width, height).kind === 'qualified',
      };
    },
  };
}

function testOnlySource(profile: TestOnlySecondPhotoProfile): AdmissionSource {
  return {
    observe: observeDisplay,
    isInstalled: () => profile === testProfile(),
    judge({ devicePixelRatio }, header, encodedBytes) {
      const covers = (width: number, height: number) => width <= profile.maxWidth && height <= profile.maxHeight;
      if (!covers(header.width, header.height) || encodedBytes > profile.maxEncodedBytes) {
        return unqualified('Second-photo opening is disabled: the test-only profile does not cover this file.');
      }
      return { ok: true, scratchBytes: stagedCanvasBytes(header, devicePixelRatio), covers };
    },
  };
}

/** The four canvases staged for a photo, their axes rounded one by one as `coversStagedSurfaces` counts them. */
function stagedCanvasBytes({ width, height }: Readonly<{ width: number; height: number }>, ratio: number): number {
  const canvas = checkedMul(checkedMul(Math.round(width * ratio), Math.round(height * ratio)), 4);
  return checkedMul(canvas, DISPLAY_CANVAS_COUNT);
}

/** The opt-in preview (PEWORK-2045). Like the test-only source it measures nothing; unlike it, it takes real photos. */
function previewSource(): AdmissionSource {
  return {
    observe: observeDisplay,
    isInstalled: isMultiPhotoPreview,
    judge({ devicePixelRatio }, header, encodedBytes) {
      if (!isPreviewSize(header.width, header.height) || encodedBytes > PREVIEW_MAX_ENCODED_BYTES) {
        return unqualified(
          `The multi-photo preview opens PNG files up to ${PREVIEW_SIZE_LIMIT}, and ${PREVIEW_MAX_ENCODED_BYTES / (1024 * 1024)} MB, beside another photo.`
        );
      }
      // Held beside the retained bitmap: the staged canvases, and what the decoder may not have let go of by then,
      // the decoded image's raster and the file's own bytes.
      const raster = checkedMul(checkedMul(header.width, header.height), 4);
      const staged = stagedCanvasBytes(header, devicePixelRatio);
      return { ok: true, scratchBytes: checkedAdd(checkedAdd(staged, raster), encodedBytes), covers: isPreviewSize };
    },
  };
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
  const evidence = secondPhotoOpenEnabled() ? installedEvidence : null;
  const harness = testProfile();
  // The build constant again, here: it lets a production build drop the test-only source rather than just never reach it.
  const source = evidence
    ? reviewedSource(evidence)
    : isMultiPhotoPreview()
      ? previewSource()
      : import.meta.env.DEV && harness
        ? testOnlySource(harness)
        : null;
  const ledger: WorkspaceMemoryLedger | null = getWorkspaceLedger();
  if (!source || !ledger) {
    return unqualified(
      'Second-photo opening is unavailable until a reviewed decoder profile and shared memory ledger are active.'
    );
  }

  const counted = outgoing && observeOutgoingPhoto(outgoing);
  if (counted && !counted.ok) return outgoingRefusal(counted, `open "${file.name}"`);

  const observed = source.observe();
  let header: Uint8Array;
  try {
    header = new Uint8Array(await file.slice(0, PNG_HEADER_BYTES).arrayBuffer());
  } catch {
    return unqualified(`Cannot inspect "${file.name}" before decoding it. Try selecting the file again.`);
  }
  if (!source.isInstalled() || ledger !== getWorkspaceLedger()) {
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

  if (!observed || !sameObservation(observed, source.observe())) {
    return unqualified(
      'Second-photo opening is disabled because the browser runtime is unknown or changed while the file was being checked.'
    );
  }
  const judged = source.judge(observed, headerResult, file.size);
  if (!judged.ok) return judged;

  // Nothing below yields, so no other open can take the room between the charge and the reservation.
  const charge = counted?.charge(ledger);
  if (charge && !charge.ok) return outgoingRefusal(charge, `open "${file.name}"`);
  const giveBack = () => void charge?.abort();

  // Scratch, not peak headroom: adopting the bitmap does not show that the decoder has let go of its buffers.
  let result: ReturnType<typeof admitPngOpen>;
  try {
    result = admitPngOpen(header, ledger, { scratchBytes: judged.scratchBytes });
  } catch (error) {
    giveBack();
    throw error;
  }
  if (result.ok) {
    let granted: OpenGrant & Readonly<{ outgoing?: OutgoingPhotoHold }> = result;
    if (charge && outgoing) {
      try {
        granted = withOutgoing(result, charge, outgoing, ledger);
      } catch (error) {
        const { pending, scratch } = result;
        abandonQuietly([() => pending.fail(), () => scratch?.drained(), giveBack]);
        throw error;
      }
    }
    return {
      ...granted,
      isCurrent: () =>
        (evidence ? secondPhotoOpenEnabled() : true) &&
        source.isInstalled() &&
        ledger === getWorkspaceLedger() &&
        sameObservation(observed, source.observe()),
      qualifiesDecoded: judged.covers,
    };
  }
  giveBack();
  return { ...result, message: openRefusalMessage(result, file.name) };
}

/**
 * File > New beside the open photo (PEWORK-1774). Nothing is read or decoded, so no decode profile has a say: the raster
 * is exactly the document's, and it is reserved, with the canvases staged for it, in the same synchronous block that
 * charges the outgoing photo. It needs the same route and ledger as adding a file. Any refusal leaves the ledger as it was.
 */
export function reserveBlankPhoto(
  { width, height }: Readonly<{ width: number; height: number }>,
  outgoing: OutgoingPhoto
): SecondPhotoAdmission {
  const ledger: WorkspaceMemoryLedger | null = getWorkspaceLedger();
  const observed = observeDisplay();
  if (!hasSecondPhotoOpenAdmission() || !ledger || !observed) {
    return unqualified(
      'A new image cannot open beside this one until the shared memory ledger and the multi-photo route are active.'
    );
  }

  if (isMultiPhotoPreview() && !isPreviewSize(width, height)) {
    return unqualified(`The multi-photo preview creates images up to ${PREVIEW_SIZE_LIMIT} beside another photo.`);
  }

  const counted = observeOutgoingPhoto(outgoing);
  if (!counted.ok) return outgoingRefusal(counted, NEW_IMAGE);

  const { devicePixelRatio } = observed;
  const rasterBytes = checkedMul(checkedMul(width, height), 4);
  const canvasBytes = checkedMul(
    checkedMul(Math.round(width * devicePixelRatio), Math.round(height * devicePixelRatio)),
    4
  );

  // Nothing below yields, so no other open can take the room between the charge and the reservation.
  const charge = counted.charge(ledger);
  if (!charge.ok) return outgoingRefusal(charge, NEW_IMAGE);

  let reserved: ReturnType<typeof reserveForHolderWithScratch>;
  try {
    // Moving the drawn pixels to a bitmap can leave the canvas a new backing of one raster until it is reset, which is
    // before the display canvases are staged: the room held beside the raster covers whichever is larger.
    const scratchBytes = Math.max(rasterBytes, checkedMul(canvasBytes, DISPLAY_CANVAS_COUNT));
    reserved = reserveForHolderWithScratch(ledger, rasterBytes, scratchBytes);
  } catch (error) {
    void charge.abort();
    throw error;
  }
  if (!reserved.ok) {
    void charge.abort();
    return {
      ok: false,
      reason: 'over-budget',
      message: `Cannot ${NEW_IMAGE}: there is not enough memory to keep the current photo open beside it.`,
    };
  }

  const { pending, scratch } = reserved;
  const grant: OpenGrant = {
    ok: true,
    width,
    height,
    finalBytes: pending.finalBytes,
    peakExtraBytes: pending.peakExtraBytes,
    pending,
    scratch,
  };
  let granted: ReturnType<typeof withOutgoing>;
  try {
    granted = withOutgoing(grant, charge, outgoing, ledger);
  } catch (error) {
    abandonQuietly([() => pending.fail(), () => scratch.drained(), () => void charge.abort()]);
    throw error;
  }
  return {
    ...granted,
    isCurrent: () =>
      hasSecondPhotoOpenAdmission() && ledger === getWorkspaceLedger() && sameObservation(observed, observeDisplay()),
    qualifiesDecoded: () => false,
  };
}
