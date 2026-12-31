/**
 * PEWORK-290: refuse a raster export that cannot fit, BEFORE any canvas is allocated.
 *
 * WHAT IS GATED. The raster export path (`renderExportCanvas` then `saveImageToDisk`) builds the whole
 * document as one canvas, not strips: `drawLayersToCanvasAttempt` creates a staging canvas of the document
 * size (layer-renderer.ts) while the target canvas of the same size exists, so two RGBA8 canvases coexist
 * during composition, and the encoders then hold more (getImageData copies for TIFF/BMP/GIF/AVIF/ICO; the
 * browser's own encoder buffers for PNG/JPEG/WebP). The strip planner of `export-memory-budget.ts`
 * (PEWORK-210) models a strip-based exporter that does not exist yet, so it does not apply here; this
 * module uses the same checked arithmetic (`rgba8Bytes`, `checkedMul`, `checkedAdd`) on whole-canvas bytes.
 * The PSD path is not gated (it rasterizes layer by layer through its own canvases).
 *
 *   peak = width * height * 4 * (canvasCopies + encoderCopies) + fixedOverheadBytes
 *
 * THE FIGURE IS A FLOOR, NOT A GUARANTEE. The browser may hold more (compressed output, GPU copies,
 * deflate state), and a refusal here does not prove the export would have failed. PEWORK-210 step B is the
 * measurement; nothing here claims out-of-memory safety, and the user-facing text says "estimate".
 *
 * DISABLED BY DEFAULT. The budget and the copy counts are the owner's decision (the card records the
 * request). Until a policy is injected with {@link setExportMemoryPolicy}, `withExportMemory` runs the work
 * unchanged, so shipping this changes nothing in production.
 *
 * PEDEC-27 (owner-approved policy, recorded 12 Dec 2026): export is admitted by the SAME workspace ledger as
 * decoding and other jobs (no export budget of its own), BEFORE anything allocates (the durable composition
 * included), and the reservation is held until the encode and download have actually finished. A refusal is typed,
 * readable, changes nothing and never silently lowers resolution, quality or format. No byte limit, copy count or
 * browser limit is chosen here: they are fields of an injected, measured, reviewed profile, and a policy that is not
 * marked `qualified` is inactive, unless it declares itself the development preview's estimate (`estimatedPreview`).
 *
 * COVERAGE: the raster formats the profile names are admitted as a whole. PSD rasterizes through its own canvases and
 * is NOT admitted as a whole ({@link exportMemoryCoverage} says so), and neither is a raster format the profile omits;
 * for those, a DURABLE export still admits the composition's own copies (`compositorCopies`) before it allocates.
 * Format keys are the Save dialog's MIME values; the encoder's aliases (`jpg`, `tif`) resolve to them.
 * KNOWN CONSERVATISM: when a durable composition fails and the export falls back to the legacy path, the compositor
 * copies stay held until the export ends (a false refusal is possible, a leak is not).
 *
 * ORDER OF REFUSALS: an invalid size, then a browser canvas dimension or area limit (a typed refusal of its
 * own, so the user never meets a raw browser exception for an oversized canvas), then the memory budget.
 * The ledger is only asked after the cheap checks pass, and a refusal never changes it.
 */
import { IMAGE_FORMATS, resolveImageFormat } from '../constants/imageFormats.ts';
import {
  LedgerError,
  checkedAdd,
  checkedMul,
  rgba8Bytes,
  type Reservation,
  type TryReserveResult,
  type WorkspaceMemoryLedger,
} from '../engine/memory/architecture-workspace-memory-ledger.ts';

export type ExportFormatCopies = Readonly<{
  /** Document-sized RGBA8 canvases alive at once while composing: the target plus the staging canvas is 2 today. */
  canvasCopies: number;
  /** Further document-sized copies the encoder makes. 0 or more. */
  encoderCopies: number;
}>;

export type ExportMemoryPolicy = Readonly<{
  /** One ledger shared by every export (and whatever else reserves against it), so concurrent exports add up. */
  ledger: WorkspaceMemoryLedger;
  /** Default copies, used for a format the `formats` table does not name (and for every format when it is absent). */
  canvasCopies: number;
  encoderCopies: number;
  /**
   * Measured copies per output format. When present, ONLY the named formats are gated: a raster format missing
   * here is unqualified, runs ungated and is reported by {@link exportMemoryCoverage} (it is not refused).
   */
  formats?: Readonly<Record<string, ExportFormatCopies>>;
  /** Document-sized copies the durable composition holds (CPU and GPU combined) beside the export, 0 or more. */
  compositorCopies?: number;
  /** Bytes the caller has measured for everything else (ICC profile, deflate state). Default 0. */
  fixedOverheadBytes?: number;
  /** The browser's largest canvas side, in pixels. Omit to skip the check. */
  maxCanvasDimension?: number;
  /** The browser's largest canvas area, in pixels. Omit to skip the check. */
  maxCanvasPixels?: number;
  /** Set only for a profile built from reviewed real-browser measurement. */
  qualified?: boolean;
  /**
   * Fixed estimates taken on an explicit development opt-in (PEWORK-2045): the gate runs, and nothing is reported as
   * measured. Never together with `qualified`. A policy with neither is inactive.
   */
  estimatedPreview?: boolean;
}>;

/** What one export asks for besides its size. */
export type ExportAdmissionOptions = Readonly<{
  /** The output format as the Save dialog sends it (`image/png`, `image/jpeg`, `psd`, ...). Absent means the policy defaults. */
  format?: string;
  /** Whether the durable composition runs (its compositor copies are added). */
  durable?: boolean;
  /**
   * Reserve only the durable composition's copies, for an export this gate does not admit as a whole (PSD, a raster
   * format the profile does not name): the composition still allocates before that format's own path runs.
   */
  composeOnly?: boolean;
}>;

/** Formats this gate does not admit, because their path allocates through other code. */
export const UNGATED_FORMATS: readonly string[] = Object.freeze(['psd']);

/** The raster formats the Save dialog can send (their MIME values), the only valid keys of `policy.formats`. */
const RASTER_FORMATS: readonly string[] = IMAGE_FORMATS.map((f) => f.value);

/**
 * The key a format is gated under: the dialog's MIME value, with the encoder's own aliases (`jpg`, `tif`, `image/jpg`)
 * resolved the way `saveImageToDisk` resolves them, so an alias cannot slip past a table keyed by the canonical name.
 */
function canonicalFormat(format: string): string {
  return format.trim().toLowerCase() === 'psd' ? 'psd' : resolveImageFormat(format).value;
}

export type ExportMemoryRefusalReason =
  'invalid-size' | 'canvas-dimension' | 'canvas-area' | 'overflow' | 'over-budget';

/** Why an export was refused. The message is written for the person who pressed Save. */
export class ExportMemoryRefusal extends Error {
  readonly reason: ExportMemoryRefusalReason;
  readonly needed?: number;
  readonly available?: number;

  constructor(
    reason: ExportMemoryRefusalReason,
    message: string,
    detail: Readonly<{ needed?: number; available?: number }> = {}
  ) {
    super(message);
    this.name = 'ExportMemoryRefusal';
    this.reason = reason;
    if (detail.needed !== undefined) this.needed = detail.needed;
    if (detail.available !== undefined) this.available = detail.available;
  }
}

const isCount = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

/** Throws a TypeError for a policy that could not produce a meaningful figure. */
function assertPolicy(policy: ExportMemoryPolicy): void {
  if (typeof policy !== 'object' || policy === null || typeof policy.ledger?.tryReserve !== 'function') {
    throw new TypeError('export memory policy needs a WorkspaceMemoryLedger');
  }
  if (!isCount(policy.canvasCopies, 1)) throw new TypeError('canvasCopies must be an integer of at least 1');
  if (!isCount(policy.encoderCopies, 0)) throw new TypeError('encoderCopies must be an integer of at least 0');
  if (policy.compositorCopies !== undefined && !isCount(policy.compositorCopies, 0)) {
    throw new TypeError('compositorCopies must be an integer of at least 0');
  }
  for (const key of ['qualified', 'estimatedPreview'] as const) {
    if (policy[key] !== undefined && typeof policy[key] !== 'boolean') throw new TypeError(`${key} must be a boolean`);
  }
  if (policy.qualified && policy.estimatedPreview)
    throw new TypeError('an estimated preview is not a qualified profile');
  if (policy.formats !== undefined) {
    for (const [name, copies] of Object.entries(policy.formats)) {
      if (UNGATED_FORMATS.includes(name))
        throw new TypeError(`${name} cannot be listed: it is not admitted by this gate`);
      if (!RASTER_FORMATS.includes(name)) {
        throw new TypeError(`formats.${name} is not a format the Save dialog sends (${RASTER_FORMATS.join(', ')})`);
      }
      if (!isCount(copies?.canvasCopies, 1) || !isCount(copies?.encoderCopies, 0)) {
        throw new TypeError(`formats.${name} needs canvasCopies >= 1 and encoderCopies >= 0`);
      }
    }
  }
  if (policy.fixedOverheadBytes !== undefined && !isCount(policy.fixedOverheadBytes, 0)) {
    throw new TypeError('fixedOverheadBytes must be a non-negative safe integer');
  }
  for (const key of ['maxCanvasDimension', 'maxCanvasPixels'] as const) {
    if (policy[key] !== undefined && !isCount(policy[key], 1)) throw new TypeError(`${key} must be a positive integer`);
  }
}

/** A validated, frozen copy, so a later edit of the caller's object or its `formats` table cannot change a grant. */
function capturePolicy(policy: ExportMemoryPolicy): ExportMemoryPolicy {
  if (typeof policy !== 'object' || policy === null) assertPolicy(policy);
  const copy: ExportMemoryPolicy = Object.freeze({
    ...policy,
    ...(policy.formats && {
      formats: Object.freeze(
        Object.fromEntries(Object.entries(policy.formats).map(([name, copies]) => [name, Object.freeze({ ...copies })]))
      ),
    }),
  });
  assertPolicy(copy);
  return copy;
}

const MIB = 1024 * 1024;
/**
 * The two figures of a refusal are rounded in opposite directions on purpose: what is needed up, what is available down.
 * Rounding both up let `needed > available` print as "needs an estimated 2 MiB and 2 MiB is available". With this
 * pair a refusal always shows a larger need than availability, because ceil(n) > floor(a) whenever n > a.
 */
const mibUp = (bytes: number): string => `${Math.ceil(bytes / MIB).toLocaleString('en-US')} MiB`;
const mibDown = (bytes: number): string => `${Math.floor(bytes / MIB).toLocaleString('en-US')} MiB`;

function refuseSize(width: number, height: number): never {
  throw new ExportMemoryRefusal(
    'invalid-size',
    `The export size ${String(width)} x ${String(height)} is not a valid image size.`
  );
}

/**
 * Whether the gate runs: for a reviewed, measured profile, or for the development preview's estimates. Anything else
 * (including no policy) leaves export ungated.
 */
export function isExportMemoryGateActive(policy: ExportMemoryPolicy | null | undefined): policy is ExportMemoryPolicy {
  return policy != null && (policy.qualified === true || policy.estimatedPreview === true);
}

/** True when this gate admits `format` under `policy` (PSD never; a raster format the `formats` table omits, no). */
export function isFormatGated(policy: ExportMemoryPolicy, format: string | undefined): boolean {
  if (format === undefined) return true;
  const key = canonicalFormat(format);
  if (UNGATED_FORMATS.includes(key)) return false;
  if (policy.formats === undefined) return true;
  return Object.hasOwn(policy.formats, key);
}

/** What the active profile covers, so nobody has to read the code to know (and nothing is claimed that is not). */
export function exportMemoryCoverage(policy: ExportMemoryPolicy | null | undefined): Readonly<{
  active: boolean;
  /** Present when the figures are the preview's estimates, not a measured profile. */
  estimated?: true;
  gated: readonly string[];
  ungated: readonly string[];
}> {
  if (!isExportMemoryGateActive(policy)) return { active: false, gated: [], ungated: [] };
  return {
    active: true,
    ...(policy.estimatedPreview && { estimated: true as const }),
    gated: policy.formats ? Object.keys(policy.formats).sort() : ['all raster formats (policy defaults)'],
    ungated: [...RASTER_FORMATS, ...UNGATED_FORMATS].filter((format) => !isFormatGated(policy, format)),
  };
}

/** The estimated peak of exporting a `width x height` document under `policy`. Throws {@link ExportMemoryRefusal}. */
export function estimateExportPeakBytes(
  width: number,
  height: number,
  policy: ExportMemoryPolicy,
  options: ExportAdmissionOptions = {}
): number {
  assertPolicy(policy);
  if (!isCount(width, 1) || !isCount(height, 1)) refuseSize(width, height);
  const key = options.format !== undefined ? canonicalFormat(options.format) : undefined;
  const named =
    key !== undefined && policy.formats && Object.hasOwn(policy.formats, key) ? policy.formats[key] : undefined;
  const canvasCopies = named?.canvasCopies ?? policy.canvasCopies;
  const encoderCopies = named?.encoderCopies ?? policy.encoderCopies;
  try {
    const canvasBytes = rgba8Bytes(width, height);
    if (options.composeOnly) return checkedMul(canvasBytes, policy.compositorCopies ?? 0);
    let copies = checkedAdd(canvasCopies, encoderCopies);
    if (options.durable) copies = checkedAdd(copies, policy.compositorCopies ?? 0);
    return checkedAdd(checkedMul(canvasBytes, copies), policy.fixedOverheadBytes ?? 0);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    throw new ExportMemoryRefusal(
      'overflow',
      `This image (${width} x ${height}) is too large to export: its size cannot be represented.`
    );
  }
}

export type ExportMemoryLease = Readonly<{
  /** The bytes held now (it grows with {@link ExportMemoryLease.ensure}). */
  readonly bytes: number;
  /**
   * Make sure the lease covers a `width x height` export too, reserving only the difference. Throws
   * {@link ExportMemoryRefusal} (and holds exactly what it held before) when that does not fit.
   * A cancelled or released lease cannot admit further work, even at its existing size.
   */
  ensure(width: number, height: number, options?: ExportAdmissionOptions): void;
  /** Stop wanting the result but keep the bytes: an encode that is already running still holds the memory. */
  cancel(): void;
  /** Give the bytes back (after a cancel this is the drain). Retry after a settlement error to finish. */
  release(): void;
}>;

/**
 * `bytes` is what the ledger was just asked for and `held` what this export already holds (0 for its first
 * reservation). `needed` and `available` are always about the WHOLE export: the full peak, and what it could hold in all
 * (its own bytes plus what is free), so a refused growth and a refused first reservation report the same thing.
 */
function refusalFor(
  result: Extract<TryReserveResult, { ok: false }>,
  width: number,
  height: number,
  bytes: number,
  held: number
): ExportMemoryRefusal {
  const needed = held + (result.needed ?? bytes);
  const available = held + (result.available ?? 0);
  const text =
    result.code === 'metadata-limit'
      ? `Too much is being held in memory to export this image (${width} x ${height}) right now. Close other photos, then try again. Your image, history and export settings are unchanged.`
      : result.code === 'over-budget'
        ? `This image (${width} x ${height}) is too large to export on this device: saving needs an estimated ${mibUp(needed)} of memory and ${mibDown(available)} is available. This is an estimate and the real need can be higher. Close other photos or reduce the export size, then try again. Your image, history and export settings are unchanged.`
        : `This image (${width} x ${height}) cannot be exported: its memory need cannot be computed.`;
  return new ExportMemoryRefusal(
    result.code === 'over-budget' || result.code === 'metadata-limit'
      ? 'over-budget'
      : result.code === 'invalid-size'
        ? 'invalid-size'
        : 'overflow',
    text,
    result.code === 'over-budget' ? { needed, ...(result.available !== undefined ? { available } : {}) } : {}
  );
}

function checkCanvasLimits(policy: ExportMemoryPolicy, width: number, height: number): void {
  const { maxCanvasDimension, maxCanvasPixels } = policy;
  if (maxCanvasDimension !== undefined && (width > maxCanvasDimension || height > maxCanvasDimension)) {
    throw new ExportMemoryRefusal(
      'canvas-dimension',
      `This image (${width} x ${height}) is wider or taller than this browser can export (${maxCanvasDimension} pixels on a side).`
    );
  }
  // The product may exceed 2^53 here (the byte estimate has not run yet). That is still judged correctly: a
  // product above 2^53 rounds to a double of at least 2^53, which is above any limit (a safe integer).
  if (maxCanvasPixels !== undefined && width * height > maxCanvasPixels) {
    throw new ExportMemoryRefusal(
      'canvas-area',
      `This image (${width} x ${height}) has more pixels than this browser can export (${maxCanvasPixels.toLocaleString('en-US')}).`
    );
  }
}

/**
 * Reserve the peak for one export, or throw {@link ExportMemoryRefusal}. Nothing is allocated and, on refusal,
 * the ledger is exactly as it was.
 */
export function reserveExportMemory(
  requestedPolicy: ExportMemoryPolicy,
  width: number,
  height: number,
  options: ExportAdmissionOptions = {}
): ExportMemoryLease {
  const policy = capturePolicy(requestedPolicy);
  // A finite size beyond the browser's canvas limit is that refusal, not "not a valid size" (ceil can make one).
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    checkCanvasLimits(policy, width, height);
  }
  if (!isCount(width, 1) || !isCount(height, 1)) refuseSize(width, height);
  const reservations: Reservation[] = [];
  let held = 0;
  let cancelled = false;
  let released = false;
  const take = (bytes: number, w: number, h: number) => {
    const result = policy.ledger.tryReserve(0, bytes);
    if (!result.ok) throw refusalFor(result, w, h, bytes, held);
    reservations.push(result.reservation);
    held += bytes;
  };
  take(estimateExportPeakBytes(width, height, policy, options), width, height);
  return {
    get bytes() {
      // Report the still-open reservations, including a partially settled release.
      return reservations.reduce(
        (total, reservation) =>
          total +
          (reservation.state === 'pending' || reservation.state === 'cancelled'
            ? reservation.finalBytes + reservation.peakExtraBytes
            : 0),
        0
      );
    },
    ensure(w, h, o = options) {
      if (released) throw new Error('the export memory lease was already released');
      if (cancelled) throw new Error('the export memory lease was cancelled');
      if (!isCount(w, 1) || !isCount(h, 1)) refuseSize(w, h);
      checkCanvasLimits(policy, w, h);
      const wanted = estimateExportPeakBytes(w, h, policy, { ...options, ...o });
      if (wanted > held) take(wanted - held, w, h);
    },
    cancel() {
      if (released) return;
      cancelled = true;
      let failed = false;
      let firstError: unknown;
      for (const reservation of reservations) {
        try {
          if (reservation.state === 'pending') reservation.cancel();
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
        }
      }
      if (failed) throw firstError;
    },
    release() {
      released = true;
      // The export allocated nothing the ledger keeps, so every reservation is given back whole: a failed
      // one directly, a cancelled one by draining it (the encode has stopped by the time this runs).
      let failed = false;
      let firstError: unknown;
      for (const reservation of reservations) {
        try {
          if (reservation.state === 'cancelled') reservation.drain();
          else if (reservation.state === 'pending') reservation.fail();
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
        }
      }
      if (failed) throw firstError;
    },
  };
}

/**
 * Run `work` holding the reservation for a `size` export, releasing it on every exit (success, a throw, a
 * rejected promise). With no active policy the work just runs: the gate is off. A refusal rejects before `work`
 * is called.
 */
export async function withExportMemory<T>(
  policy: ExportMemoryPolicy | null | undefined,
  size: Readonly<{ width: number; height: number }>,
  work: () => Promise<T> | T,
  options: ExportAdmissionOptions = {}
): Promise<T> {
  if (!isExportMemoryGateActive(policy)) return await work();
  const gated = isFormatGated(policy, options.format);
  if (!gated && !(options.durable && (policy.compositorCopies ?? 0) > 0)) return await work();
  const lease = reserveExportMemory(
    policy,
    size.width,
    size.height,
    gated ? options : { ...options, composeOnly: true }
  );
  try {
    return await work();
  } finally {
    lease.release();
  }
}

let activePolicy: ExportMemoryPolicy | null = null;

/** The injected policy, or `null` (the default: the gate is off). */
export function getExportMemoryPolicy(): ExportMemoryPolicy | null {
  return activePolicy;
}

/**
 * Inject (or, with `null`, remove) the policy; a frozen copy is stored. A policy that cannot give a meaningful figure is
 * refused. So is any change while the active ledger still has a charge (retained, pending, or cancelled but not drained):
 * a second authority would grant bytes the first one is still holding (PEWORK-1416). Drain it, then install.
 */
export function setExportMemoryPolicy(policy: ExportMemoryPolicy | null): void {
  const next = policy === null ? null : capturePolicy(policy);
  if (activePolicy) {
    const { liveAllocations, openReservations } = activePolicy.ledger.snapshot();
    if (liveAllocations > 0 || openReservations > 0) {
      throw new Error(
        `the workspace memory policy is still in use (${liveAllocations} live allocations, ${openReservations} open reservations)`
      );
    }
  }
  activePolicy = next;
}
