/**
 * PEWORK-299 (ARCH-12-M-I1b input): a pure planner that turns a caller-supplied, MEASURED decode profile plus
 * header-declared dimensions into the two numbers `WorkspaceMemoryLedger.reserve(finalBytes, peakExtraBytes)` takes.
 *
 * WHAT IT IS. Arithmetic over an explicit table. A profile lists the byte terms a decode holds (the encoded copy, the
 * decoder's scratch, the browser's bitmap, a staging copy, the retained raster) and WHICH ordered phases each term is
 * live in. The planner sums every phase with checked arithmetic, takes the largest phase as the peak, and reports
 *
 *   finalBytes     = what stays after the decode (the retained terms, one charge per explicit identity)
 *   peakExtraBytes = peak - final            (the transient bytes that overlap the retained ones; never negative,
 *                                             because the last phase holds every retained term)
 *
 * so `reserve(finalBytes, peakExtraBytes)` holds `peak` bytes for the whole decode, the overlap included.
 *
 * WHAT IT IS NOT. It measures nothing. Every multiplier is the caller's; there is no default and no platform
 * constant in this file. A plan is "what the supplied profile says", never "what the browser will do": whether the
 * profile is true is the measurement ticket's (see CONSUMER INTERFACE). It reads no file, parses no header (PEWORK-284 /
 * 289 own `preflightPngHeader`; its width and height are the input here), decodes nothing, changes no ledger API and
 * is imported by nothing, so it activates nothing and a revert is the deletion of two files.
 *
 * OUTCOMES. A refusal, never a throw, for any request or profile value (untyped input included), and never a
 * zero for anything that is not a complete plan:
 *   planned           a plan with its per-phase breakdown
 *   unqualified       the profile is not marked measured, or has no measurement reference: UNKNOWN COST, not free
 *   unsupported       the profile is for another format than the request (a PNG request, a JPEG profile)
 *   animated          the request is animated (or its animation is unknown) and the profile does not qualify animation
 *   invalid-input     a dimension or the encoded size is not a usable integer, or the raster size overflows
 *   invalid-profile   the profile is malformed (a missing array, a term kind other than retained or transient, a
 *                     null or empty identity) or contradicts itself (a bad phase, a negative multiplier, retained
 *                     terms that charge less than the RGBA8 floor, one identity with two sizes), or the arithmetic
 *                     overflows (reported here even when a huge request field is the cause)
 *
 * IDENTITY. Two terms with the same `identity` that are live in the SAME phase are one backing and are charged once
 * in that phase (they must then be the same size, or the profile is invalid). Different identities, or no identity,
 * are separate memory and are summed. Nothing is merged by guesswork.
 *
 * FLOOR. The retained terms must charge at least `width * height * 4` bytes (the RGBA8 raster the document will hold,
 * from the ledger's own `rgba8Bytes`). A profile that retains less is refused as invalid rather than believed.
 *
 * CONSUMER INTERFACE (for ARCH-12-M-I1b). The opener calls `planDecodePeak(request, profile)`; on `planned` it calls
 * `ledger.tryReserve(plan.finalBytes, plan.peakExtraBytes)` and on a refusal of the plan it does not decode. A
 * cancelled reservation keeps its bytes (including the headroom) until `drain`, which is the ledger's contract and
 * is demonstrated in `__tests__/decode-peak-plan.test.ts`. MEASUREMENT REQUIREMENTS the profile must come from: for each supported
 * format and decoder path, on the target browsers and with a real browser (not this module): the peak resident bytes
 * over a decode sweep of sizes, separated into encoded copy, decoder scratch, bitmap, staging and retained, with
 * the phase each is live in, the multipliers fitted as integers per pixel / per encoded byte / fixed with an upper
 * bound and the run ids recorded in `measurementRef`. An estimate here is a reservation figure, not a safety claim.
 */

import {
  LedgerError,
  checkedAdd,
  checkedBytes,
  checkedMul,
  describeValue,
  rgba8Bytes,
} from './architecture-workspace-memory-ledger.ts';

/** One byte term: `perPixel * width * height + perEncodedByte * encodedBytes + fixed`, all caller-measured integers. */
export type DecodeTerm = Readonly<{
  name: string;
  /** `retained` terms stay after the decode; `transient` terms are given back when it ends. */
  kind: 'retained' | 'transient';
  perPixel: number;
  perEncodedByte: number;
  fixed: number;
  /** Zero-based indexes into `phases`, inclusive: the phases this term is live in. A retained term must reach the last. */
  fromPhase: number;
  toPhase: number;
  /** Terms with the same identity live in the same phase are one backing, charged once. Absent = its own memory. */
  identity?: string;
}>;

export type DecodeProfile = Readonly<{
  /** The format the profile was measured for ('png', 'jpeg', ...): compared to the request, never inferred. */
  format: string;
  /** Only `measured` is plannable. Anything else is an unknown cost. */
  qualification: 'measured' | 'unqualified';
  /** Where the numbers came from (a run id, a report). Required for `measured`. */
  measurementRef: string;
  /** Whether the profile covers animated input. Absent or false: an animated request is refused. */
  qualifiesAnimated?: boolean;
  /** Ordered phase names, e.g. ['read', 'decode', 'stage', 'adopt']. */
  phases: readonly string[];
  terms: readonly DecodeTerm[];
}>;

export type DecodeRequest = Readonly<{
  format: string;
  width: number;
  height: number;
  /** The size of the encoded file, in bytes. */
  encodedBytes: number;
  /** `true`, `false`, or `'unknown'` (the header could not say). Only `false` is allowed without a qualifying profile. */
  animated: boolean | 'unknown';
}>;

export type PhaseCost = Readonly<{ phase: string; bytes: number }>;

export type DecodePlan = Readonly<{
  kind: 'planned';
  /** `reserve`'s first argument. */
  finalBytes: number;
  /** `reserve`'s second argument. `finalBytes + peakExtraBytes === peakBytes`. */
  peakExtraBytes: number;
  /** The largest phase total: what the decode holds at its worst under this profile. */
  peakBytes: number;
  /** The RGBA8 floor of the request, for the consumer's reconciliation after the decode. */
  rgba8FloorBytes: number;
  /** Every phase's checked total, in order. */
  phases: readonly PhaseCost[];
}>;

export type DecodePlanRefusal = Readonly<{
  kind: 'unqualified' | 'unsupported' | 'animated' | 'invalid-input' | 'invalid-profile';
  detail: string;
}>;

export type DecodePlanOutcome = DecodePlan | DecodePlanRefusal;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isName = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Own enumerable keys that are array indexes, counted without visiting the holes of a sparse list. */
const elementCount = (list: readonly unknown[]): number => {
  let count = 0;
  for (const key of Object.keys(list)) {
    if (/^(?:0|[1-9]\d*)$/.test(key) && Number(key) < list.length) count += 1;
  }
  return count;
};

/**
 * A list with an element at every index. `Array.prototype.every` and `.map` skip holes, so a sparse list would pass
 * an element check and still read `undefined` at a hole; counting the elements first costs time in the number of
 * elements, not in `length`, so a huge sparse list is refused before anything is allocated for it.
 */
const isDenseNameList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length >= 1 && elementCount(value) === value.length && value.every(isName);

const refuse = (kind: DecodePlanRefusal['kind'], detail: string): DecodePlanRefusal => ({ kind, detail });

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A term's bytes for this request: three checked products and two checked sums. */
const termBytes = (term: DecodeTerm, pixels: number, encodedBytes: number): number =>
  checkedAdd(checkedAdd(checkedMul(term.perPixel, pixels), checkedMul(term.perEncodedByte, encodedBytes)), term.fixed);

/**
 * Plan one decode. Pure and deterministic; the same request and profile always give the same outcome.
 * Checks run in a fixed order so a refusal names the first thing wrong: format, qualification, animation, input,
 * profile shape, then the arithmetic.
 */
export function planDecodePeak(request: DecodeRequest, profile: DecodeProfile): DecodePlanOutcome {
  // Untyped input can carry a throwing accessor anywhere in the request or profile: the contract is a refusal, never a
  // throw, so a read that throws is an invalid profile, not an exception for the caller.
  try {
    return planDecodePeakChecked(request, profile);
  } catch {
    return refuse('invalid-profile', 'the request or profile could not be read');
  }
}

function planDecodePeakChecked(request: DecodeRequest, profile: DecodeProfile): DecodePlanOutcome {
  // Untyped callers (JSON, a measurement file) get a refusal, never a TypeError.
  if (!isObject(request)) return refuse('invalid-input', 'the request must be an object');
  if (!isObject(profile)) return refuse('invalid-profile', 'the profile must be an object');
  if (!isName(request.format)) return refuse('invalid-input', 'the request format must be a non-empty string');
  if (!isName(profile.format)) return refuse('invalid-profile', 'the profile format must be a non-empty string');
  if (request.format !== profile.format) {
    return refuse('unsupported', `request format ${request.format} is not the profile's ${profile.format}`);
  }
  if (
    profile.qualification !== 'measured' ||
    typeof profile.measurementRef !== 'string' ||
    profile.measurementRef.trim() === ''
  ) {
    return refuse('unqualified', 'the profile is not a measured one with a measurement reference: the cost is unknown');
  }
  if (request.animated !== true && request.animated !== false && request.animated !== 'unknown') {
    return refuse('invalid-input', 'animated must be true, false or "unknown"');
  }
  if (request.animated !== false && profile.qualifiesAnimated !== true) {
    return refuse('animated', `animated is ${String(request.animated)} and the profile does not qualify animation`);
  }

  let floor: number;
  let pixels: number;
  try {
    floor = rgba8Bytes(request.width, request.height);
    pixels = checkedMul(request.width, request.height);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return refuse('invalid-input', error.message);
  }
  if (!isCount(request.encodedBytes)) {
    return refuse(
      'invalid-input',
      `encodedBytes must be a non-negative safe integer, got ${describeValue(request.encodedBytes)}`
    );
  }

  if (!isDenseNameList(profile.phases)) {
    return refuse('invalid-profile', 'phases must be a non-empty array of non-empty names, with no holes');
  }
  if (!Array.isArray(profile.terms) || profile.terms.length < 1) {
    return refuse('invalid-profile', 'a profile needs at least one term');
  }
  const phaseCount = profile.phases.length;
  for (const term of profile.terms as readonly unknown[]) {
    if (!isObject(term) || !isName(term.name)) {
      return refuse('invalid-profile', 'every term must be an object with a non-empty name');
    }
    if (term.kind !== 'retained' && term.kind !== 'transient') {
      return refuse('invalid-profile', `term ${term.name}: kind must be 'retained' or 'transient'`);
    }
    // An absent identity is its own memory. A null or empty one is a malformed profile, not "none": it must not be
    // read as one shared backing.
    if (term.identity !== undefined && !isName(term.identity)) {
      return refuse('invalid-profile', `term ${term.name}: identity must be a non-empty string or absent`);
    }
  }

  try {
    // Per-phase live bytes, with one charge per identity in a phase.
    const perPhase: number[] = new Array<number>(phaseCount).fill(0);
    const seen: Map<string, number>[] = Array.from({ length: phaseCount }, () => new Map<string, number>());
    let retained = 0;
    const retainedSeen = new Map<string, number>();

    for (const term of profile.terms) {
      for (const [label, value] of [
        ['perPixel', term.perPixel],
        ['perEncodedByte', term.perEncodedByte],
        ['fixed', term.fixed],
      ] as const) {
        if (!isCount(value)) {
          return refuse('invalid-profile', `term ${term.name}: ${label} must be a non-negative safe integer`);
        }
      }
      if (
        !Number.isInteger(term.fromPhase) ||
        !Number.isInteger(term.toPhase) ||
        term.fromPhase < 0 ||
        term.toPhase < term.fromPhase ||
        term.toPhase >= phaseCount
      ) {
        return refuse(
          'invalid-profile',
          `term ${term.name}: phases ${describeValue(term.fromPhase)}..${describeValue(term.toPhase)} are not within 0..${phaseCount - 1}`
        );
      }
      if (term.kind === 'retained' && term.toPhase !== phaseCount - 1) {
        return refuse('invalid-profile', `retained term ${term.name} must stay live through the last phase`);
      }
      const bytes = termBytes(term, pixels, request.encodedBytes);
      for (let phase = term.fromPhase; phase <= term.toPhase; phase += 1) {
        if (term.identity !== undefined) {
          const earlier = seen[phase]!.get(term.identity);
          if (earlier !== undefined) {
            if (earlier !== bytes) {
              return refuse(
                'invalid-profile',
                `identity ${term.identity} is charged as ${earlier} and ${bytes} bytes in phase ${phase}`
              );
            }
            continue; // the same backing, already charged in this phase
          }
          seen[phase]!.set(term.identity, bytes);
        }
        perPhase[phase] = checkedAdd(perPhase[phase]!, bytes);
      }
      if (term.kind === 'retained') {
        if (term.identity !== undefined) {
          // A size mismatch cannot reach here: a retained term is live in the last phase, where the per-phase
          // identity check above has already refused it.
          if (retainedSeen.has(term.identity)) continue;
          retainedSeen.set(term.identity, bytes);
        }
        retained = checkedAdd(retained, bytes);
      }
    }

    if (retained < floor) {
      return refuse('invalid-profile', `retained terms charge ${retained} bytes, below the RGBA8 floor ${floor}`);
    }
    const peak = perPhase.reduce((largest, bytes) => (bytes > largest ? bytes : largest), 0);
    // The last phase holds every retained term, so peak >= retained; a negative extra would be a defect here.
    const peakExtra = peak - retained;
    if (peakExtra < 0) return refuse('invalid-profile', 'the retained terms exceed every phase total');
    checkedBytes(peak, 'peak');
    return {
      kind: 'planned',
      finalBytes: retained,
      peakExtraBytes: peakExtra,
      peakBytes: peak,
      rgba8FloorBytes: floor,
      phases: perPhase.map((bytes, index) => ({ phase: profile.phases[index]!, bytes })),
    };
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return refuse('invalid-profile', error.message);
  }
}
