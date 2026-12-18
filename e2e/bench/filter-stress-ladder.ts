/**
 * PEWORK-1029 (audit A10): the pure planner of the filter stress ladder. No browser, no clock, no I/O.
 *
 * THE LADDER. Square layers at 4, 8, 12, 16, 20, 24 and 25 MP (the whole-layer cap,
 * `MAX_RASTER_FILTER_PIXELS`), then sizes above the cap that only the runner called directly can reach,
 * plus strips whose long side is `MAX_TEXTURE_SIZE - 1`, `MAX_TEXTURE_SIZE` and `MAX_TEXTURE_SIZE + 1`
 * (wide and tall). A square case's side is `floor(sqrt(MP * 1e6))`, so it never exceeds the stated pixels.
 *
 * THE SEARCH. `createLadderState` / `nextCase` / `recordOutcome` walk the squares upward. The aim is the
 * largest size that completes, and the first size that does not, WITHOUT wedging the machine:
 *   - `completed`: the next larger size is tried.
 *   - `refused`: a typed refusal is the contract working (no GPU memory, over the texture limit). The climb
 *     stops there; a larger size would only be refused again. A refusal alone starts no bisection (refusals
 *     are graceful); one met while bisecting after a failure lowers the upper bound of that bisection.
 *   - a FAILURE (`crashed`, `context-lost`, `timeout`, `over-ceiling`, `error`): the planner STEPS BACK and
 *     bisects between the largest completed size and the failed one, never trying a size at or above any
 *     failed size again, until the gap is under `resolutionPixels` or `maxFailures` failures were seen. Each
 *     failure is something the harness had to survive (a dead renderer, a lost context), so they are capped.
 *   - TERMINATION: every step narrows the interval (largest completed, smallest refused or failed), the
 *     smallest refusal and the smallest failure are both kept, and the planner stops after `maxSteps`
 *     outcomes (`ladderStepCap`: the climb plus twice the bisection depth, log2 of the range over the
 *     resolution, plus slack), whatever the outcomes. `stepCapReached` says the cap, not the search, ended it.
 * The strips are independent cases with an EXPECTATION: a side above `MAX_TEXTURE_SIZE` must be refused,
 * the others must complete (`judgeStripCase`).
 *
 * `caseWallCapMs` is the per-case wall-clock cap the bench enforces; a case that reaches it is `timeout`.
 * Every input is validated; a bad one yields `{ ok: false, reason }`, never a throw. Outputs are frozen.
 */

export const DEFAULT_LADDER_MEGAPIXELS: readonly number[] = Object.freeze([4, 8, 12, 16, 20, 24, 25]);
/** Sizes above the 25 MP cap, reachable only by calling the runner directly (the bench's kernel phase). */
export const DEFAULT_ABOVE_CAP_MEGAPIXELS: readonly number[] = Object.freeze([32, 40, 48, 64]);
/** The short side of a strip case: small, so the strip tests the side limit, not the pixel count. */
export const STRIP_SHORT_SIDE = 256;
export const MAX_LADDER_MEGAPIXELS = 1024;
export const MAX_LADDER_STEPS = 64;
export const MAX_BELIEVED_TEXTURE_SIZE = 65_536;

export type StressShape = 'square' | 'wide' | 'tall';
export type StressCase = Readonly<{
  label: string;
  width: number;
  height: number;
  pixels: number;
  shape: StressShape;
  /** For strips: what the contract requires. Squares are probes and have none. */
  expect: 'complete' | 'refuse' | null;
}>;

export type StressOutcome = 'completed' | 'refused' | 'crashed' | 'context-lost' | 'timeout' | 'over-ceiling' | 'error';
export const STRESS_OUTCOMES: readonly StressOutcome[] = Object.freeze([
  'completed',
  'refused',
  'crashed',
  'context-lost',
  'timeout',
  'over-ceiling',
  'error',
]);
export const isFailure = (outcome: StressOutcome): boolean => outcome !== 'completed' && outcome !== 'refused';

type Result<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason: string }>;
const fail = (reason: string): Readonly<{ ok: false; reason: string }> => Object.freeze({ ok: false, reason });

function megapixelList(values: unknown, name: string): Result<readonly number[]> {
  if (!Array.isArray(values)) return fail(`${name} is not an array`);
  if (values.length > MAX_LADDER_STEPS) return fail(`${name} has more than ${MAX_LADDER_STEPS} steps`);
  const out: number[] = [];
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_LADDER_MEGAPIXELS)
      return fail(`${name} holds ${String(value)}, not a megapixel count in (0, ${MAX_LADDER_MEGAPIXELS}]`);
    out.push(value);
  }
  return { ok: true, value: out };
}

const square = (megapixels: number): StressCase => {
  const side = Math.floor(Math.sqrt(megapixels * 1_000_000));
  return Object.freeze({
    label: `${megapixels}MP`,
    width: side,
    height: side,
    pixels: side * side,
    shape: 'square',
    expect: null,
  });
};

const strip = (shape: 'wide' | 'tall', long: number, maxTextureSize: number): StressCase => {
  const delta = long - maxTextureSize;
  const tag = delta === 0 ? 'max' : delta > 0 ? `max+${delta}` : `max${delta}`;
  return Object.freeze({
    label: `${shape}-${tag}`,
    width: shape === 'wide' ? long : STRIP_SHORT_SIDE,
    height: shape === 'wide' ? STRIP_SHORT_SIDE : long,
    pixels: long * STRIP_SHORT_SIDE,
    shape,
    expect: long > maxTextureSize ? 'refuse' : 'complete',
  });
};

export type LadderPlan = Readonly<{ squares: readonly StressCase[]; strips: readonly StressCase[] }>;

/**
 * The cases of one run. `megapixels` and `aboveCap` are merged, de-duplicated by resulting side and sorted
 * ascending; `maxMegapixels` (optional) drops larger squares. Strips need `maxTextureSize`.
 */
export function buildLadder(options: {
  maxTextureSize: unknown;
  megapixels?: unknown;
  aboveCap?: unknown;
  maxMegapixels?: unknown;
}): Result<LadderPlan> {
  const max = options?.maxTextureSize;
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 2 || max > MAX_BELIEVED_TEXTURE_SIZE)
    return fail(`maxTextureSize ${String(max)} is not an integer in [2, ${MAX_BELIEVED_TEXTURE_SIZE}]`);
  const base = megapixelList(options.megapixels ?? DEFAULT_LADDER_MEGAPIXELS, 'megapixels');
  if (!base.ok) return base;
  const above = megapixelList(options.aboveCap ?? DEFAULT_ABOVE_CAP_MEGAPIXELS, 'aboveCap');
  if (!above.ok) return above;
  const limit = options.maxMegapixels;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0))
    return fail(`maxMegapixels ${String(limit)} is not a positive number`);
  const bySide = new Map<number, StressCase>();
  for (const mp of [...base.value, ...above.value]) {
    if (limit !== undefined && mp > (limit as number)) continue;
    const c = square(mp);
    if (c.width < 1) continue;
    if (!bySide.has(c.width)) bySide.set(c.width, c);
  }
  const squares = [...bySide.values()].sort((a, b) => a.pixels - b.pixels);
  const strips = (['wide', 'tall'] as const).flatMap((shape) =>
    [max - 1, max, max + 1].map((long) => strip(shape, long, max))
  );
  return { ok: true, value: Object.freeze({ squares: Object.freeze(squares), strips: Object.freeze(strips) }) };
}

// --------------------------------------------------------------------------------------------------
// The search.

export type LadderState = Readonly<{
  squares: readonly StressCase[];
  /** Index of the next ladder step to climb to; `squares.length` when the climb is over. */
  climbIndex: number;
  largestCompleted: StressCase | null;
  firstFailed: StressCase | null;
  firstRefused: StressCase | null;
  failures: number;
  /** A bisection probe waiting for its outcome, if any. */
  pending: StressCase | null;
  done: boolean;
  resolutionPixels: number;
  maxFailures: number;
  /** The hard bound on outcomes recorded (`ladderStepCap`); the search is over when it is reached. */
  maxSteps: number;
  stepCapReached: boolean;
  history: readonly Readonly<{ case: StressCase; outcome: StressOutcome }>[];
}>;

/**
 * The hard bound on the number of cases one series may run: the climb (`squares.length`), plus twice the
 * bisection depth (`ceil(log2(largest square / resolution))`, each probe halves the open interval; twice for
 * the floor-of-sqrt rounding), plus 2. Always finite and small (a 1024 MP ladder at 1 MP resolution: 30-ish).
 */
export function ladderStepCap(squares: readonly StressCase[], resolutionPixels: number): number {
  const top = squares.length > 0 ? squares[squares.length - 1]!.pixels : 1;
  const depth = Math.ceil(Math.log2(Math.max(2, top / Math.max(1, resolutionPixels))));
  return squares.length + 2 * depth + 2;
}

export function createLadderState(
  squares: readonly StressCase[],
  options: { resolutionPixels?: unknown; maxFailures?: unknown } = {}
): Result<LadderState> {
  if (!Array.isArray(squares) || squares.length === 0) return fail('the ladder has no squares');
  for (let i = 1; i < squares.length; i += 1)
    if (!(squares[i]!.pixels > squares[i - 1]!.pixels)) return fail('the ladder is not strictly ascending');
  const resolution = options.resolutionPixels ?? 1_000_000;
  const maxFailures = options.maxFailures ?? 3;
  if (typeof resolution !== 'number' || !Number.isSafeInteger(resolution) || resolution < 1)
    return fail('resolutionPixels is not a positive integer');
  if (typeof maxFailures !== 'number' || !Number.isSafeInteger(maxFailures) || maxFailures < 1 || maxFailures > 16)
    return fail('maxFailures is not an integer in [1, 16]');
  return {
    ok: true,
    value: Object.freeze({
      squares: Object.freeze([...squares]),
      climbIndex: 0,
      largestCompleted: null,
      firstFailed: null,
      firstRefused: null,
      failures: 0,
      pending: null,
      done: false,
      resolutionPixels: resolution,
      maxFailures,
      maxSteps: ladderStepCap(squares, resolution),
      stepCapReached: false,
      history: Object.freeze([]),
    }),
  };
}

/** The square halfway (in pixels) between two cases, or null when the gap is under the resolution. */
export function bisect(low: StressCase | null, high: StressCase, resolutionPixels: number): StressCase | null {
  const lowPixels = low?.pixels ?? 0;
  if (high.pixels - lowPixels <= resolutionPixels) return null;
  const side = Math.floor(Math.sqrt((lowPixels + high.pixels) / 2));
  const pixels = side * side;
  if (pixels <= lowPixels || pixels >= high.pixels) return null;
  return Object.freeze({
    label: `${(pixels / 1_000_000).toFixed(2)}MP-bisect`,
    width: side,
    height: side,
    pixels,
    shape: 'square',
    expect: null,
  });
}

/** The next case to run, or null when the search is over. Pure. */
export function nextCase(state: LadderState): StressCase | null {
  if (state.done || state.history.length >= state.maxSteps) return null;
  if (state.pending) return state.pending;
  if (state.firstFailed) return null; // a bisection step that produced no probe ends the search
  return state.squares[state.climbIndex] ?? null;
}

/**
 * Records the outcome of `nextCase(state)` and returns the new state. Refuses (returns `ok: false`) an
 * outcome for a case that is not the one `nextCase` gave, and an outcome that is not a `StressOutcome`.
 */
export function recordOutcome(state: LadderState, ran: StressCase, outcome: unknown): Result<LadderState> {
  const expected = nextCase(state);
  if (expected === null) return fail('the search is over; nothing was pending');
  if (ran !== expected && (ran?.width !== expected.width || ran?.height !== expected.height))
    return fail(`outcome for ${String(ran?.label)} but the pending case is ${expected.label}`);
  if (typeof outcome !== 'string' || !(STRESS_OUTCOMES as readonly string[]).includes(outcome))
    return fail(`unknown outcome ${String(outcome)}`);
  const result = outcome as StressOutcome;
  const history = Object.freeze([...state.history, Object.freeze({ case: expected, outcome: result })]);
  const bisecting = state.pending !== null;
  let next: Omit<LadderState, 'history'> = { ...state, pending: null };

  if (result === 'completed') {
    next = { ...next, largestCompleted: expected, climbIndex: bisecting ? next.climbIndex : next.climbIndex + 1 };
  } else if (result === 'refused') {
    next = {
      ...next,
      // Keep the SMALLEST refusal: it is the tightest upper bound (keeping the first one re-probed forever).
      firstRefused:
        state.firstRefused === null || expected.pixels < state.firstRefused.pixels ? expected : state.firstRefused,
      // A refused probe is an upper bound like a failure for the search, but not a failure to count.
      climbIndex: state.squares.length,
    };
    if (!bisecting) next = { ...next, done: true };
  } else {
    const failures = state.failures + 1;
    const firstFailed =
      state.firstFailed === null || expected.pixels < state.firstFailed.pixels ? expected : state.firstFailed;
    next = { ...next, failures, firstFailed, climbIndex: state.squares.length };
    if (failures >= state.maxFailures) next = { ...next, done: true };
  }

  if (!next.done && next.firstFailed !== null) {
    // Step back: probe between the largest completed size and the smallest size that did not complete (a
    // refusal met while bisecting is an upper bound too).
    const upper =
      next.firstRefused !== null && next.firstRefused.pixels < next.firstFailed.pixels
        ? next.firstRefused
        : next.firstFailed;
    const probe = bisect(next.largestCompleted, upper, next.resolutionPixels);
    if (probe === null) next = { ...next, done: true };
    else next = { ...next, pending: probe };
  } else if (!next.done && next.climbIndex >= next.squares.length) {
    next = { ...next, done: true };
  }
  if (!next.done && history.length >= next.maxSteps)
    next = { ...next, done: true, pending: null, stepCapReached: true };
  return { ok: true, value: Object.freeze({ ...next, history }) };
}

/** Whether a strip case met its expectation: a side over the limit must be refused, the others must complete. */
export function judgeStripCase(c: StressCase, outcome: StressOutcome): 'met' | 'missed' {
  if (c.expect === 'refuse') return outcome === 'refused' ? 'met' : 'missed';
  if (c.expect === 'complete') return outcome === 'completed' ? 'met' : 'missed';
  return 'missed';
}

/**
 * The wall-clock cap of one case: `baseMs + msPerMegapixel * MP`, clamped to `[baseMs, maxMs]`. A GPU run at
 * 25 MP takes well under a second (ADR 0005), so the defaults (30 s + 6 s/MP, at most 10 min) only cut a case
 * that hangs: a driver stall or a renderer that stopped answering. Any non-finite or negative input gives the
 * default maximum, 10 minutes.
 */
export function caseWallCapMs(
  pixels: number,
  options: { baseMs?: number; msPerMegapixel?: number; maxMs?: number } = {}
): number {
  const baseMs = options.baseMs ?? 30_000;
  const perMp = options.msPerMegapixel ?? 6_000;
  const maxMs = options.maxMs ?? 600_000;
  const finite = [pixels, baseMs, perMp, maxMs].every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (!finite || maxMs < baseMs) return 600_000;
  return Math.min(maxMs, Math.max(baseMs, Math.ceil(baseMs + (perMp * pixels) / 1_000_000)));
}

/** The `reason` tokens of PEWORK-1027's `FilterGpuUnavailableError` (branch task/flt-gpu-only-1027). */
export const GPU_FAILURE_REASONS = Object.freeze([
  'no-webgl2',
  'context-lost',
  'out-of-memory',
  'texture-limit',
  'compile',
  'gl-error',
] as const);
export type GpuFailureReason = (typeof GPU_FAILURE_REASONS)[number];

/** A thrown error as the page serialises it: `name`, the typed `reason` when there is one, and `message`. */
export type StressErrorInput = string | Readonly<{ name?: unknown; reason?: unknown; message?: unknown }>;

/**
 * The GPU failure reason an error stands for, or null. The typed `reason` property (1027) first; then the
 * runner's message texts, both versions (main's `FilterShaderError` and 1027's), so a reworded message on one
 * side still classifies through the other. Matching is on fixed phrases from `src/filters/webgl2-filter-runner.ts`:
 *   texture-limit  "A WxH raster exceeds this GPU's texture size (N)", "The raster exceeds this GPU's texture size"
 *   context-lost   "The WebGL2 context is lost", "The WebGL2 context was lost during the run", CONTEXT_LOST_WEBGL
 *   out-of-memory  "The GPU ran out of memory during the run", "WebGL error 0x505 while filtering" (GL_OUT_OF_MEMORY)
 *   gl-error       "WebGL error 0x... while filtering", "Framebuffer incomplete (0x...)", "Could not create a
 *                  texture" / "framebuffer" / "vertex array", "A WebGL error stopped the run"
 *   compile        "The X shader did not compile", "The X program did not link", "Could not create the X
 *                  shader" / "program", "A filter program did not compile"
 *   no-webgl2      "WebGL2 is not available"
 */
export function stressErrorReason(input: StressErrorInput): GpuFailureReason | null {
  const record = typeof input === 'object' && input !== null ? input : null;
  const reason = record?.reason;
  if (typeof reason === 'string' && (GPU_FAILURE_REASONS as readonly string[]).includes(reason))
    return reason as GpuFailureReason;
  const raw = record ? record.message : input;
  const text = typeof raw === 'string' ? raw.slice(0, 4096) : '';
  // The bench's own record format, `Name[reason]: message`: the typed reason, kept through the text.
  const tagged = /^[A-Za-z]*\[([a-z0-9-]+)\]:/.exec(text)?.[1];
  if (tagged !== undefined && (GPU_FAILURE_REASONS as readonly string[]).includes(tagged))
    return tagged as GpuFailureReason;
  if (/exceeds this GPU's texture size|MAX_TEXTURE_SIZE/i.test(text)) return 'texture-limit';
  if (/webgl2? context (is|was) lost|context.{0,24}lost|CONTEXT_LOST/i.test(text)) return 'context-lost';
  if (/ran out of memory|out.?of.?memory|webgl error 0x505\b/i.test(text)) return 'out-of-memory';
  if (/did not compile|did not link|could not create the .+ (shader|program)/i.test(text)) return 'compile';
  if (
    /webgl error 0x[0-9a-f]+|framebuffer incomplete|could not create a (texture|framebuffer|vertex array)|a webgl error stopped the run/i.test(
      text
    )
  )
    return 'gl-error';
  if (/webgl2 is not available|no webgl2/i.test(text)) return 'no-webgl2';
  return null;
}

/**
 * The outcome a thrown error in a case means:
 *   - a crashed or closed page (Playwright's texts, `TargetClosedError`) is `crashed`;
 *   - a lost context is `context-lost`;
 *   - a typed GPU refusal (`texture-limit`, `out-of-memory`, `gl-error`, `no-webgl2`) is `refused`: the runner
 *     stopped cleanly and said why (the record keeps the reason, so `receiptOutcome` can tell out-of-memory);
 *   - a shader that does not compile, and anything unexplained, is `error` (a defect, not a limit).
 */
export function classifyStressError(input: unknown): StressOutcome {
  const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : null;
  const message = record ? record.message : input;
  const text = typeof message === 'string' ? message.slice(0, 4096) : '';
  const name = typeof record?.name === 'string' ? record.name : '';
  if (
    name === 'TargetClosedError' ||
    /target crashed|page crashed|crash(ed)?\b.*renderer|target (page, context or browser )?(has been )?closed/i.test(
      text
    )
  )
    return 'crashed';
  const reason = stressErrorReason(
    record
      ? { name: record.name, reason: record.reason, message: record.message }
      : typeof input === 'string'
        ? input
        : ''
  );
  if (reason === 'context-lost') return 'context-lost';
  if (reason === 'compile' || reason === null) return 'error';
  return 'refused';
}

// --------------------------------------------------------------------------------------------------
// The bench's environment knobs, read once at startup. A bad value is a typed refusal, never NaN.

export type StressEnv = Readonly<{ radii: readonly number[]; maxMegapixels: number; rssCeilingMiB: number }>;
/** `GAUSSIAN_MAX_RADIUS` (src/filters/gaussian.ts): a larger radius is a RangeError, not a stress result. */
export const MAX_STRESS_RADIUS = 64;
export const MAX_STRESS_RADII = 16;
export const MIN_RSS_CEILING_MIB = 512;
/**
 * The largest `PH_STRESS_MAX_MP`: the top of `DEFAULT_ABOVE_CAP_MEGAPIXELS`. The ladder's above-cap steps are
 * that fixed list, so a larger maximum would change nothing; it is refused instead of silently ignored.
 */
export const MAX_STRESS_MEGAPIXELS = DEFAULT_ABOVE_CAP_MEGAPIXELS[DEFAULT_ABOVE_CAP_MEGAPIXELS.length - 1]!;

/**
 * `PH_STRESS_RADII` (comma list, default `10,64`; each an integer in [1, 64], at most 16, no repeats: the ladder
 * record keys a series by an integer radius), `PH_STRESS_MAX_MP` (default 64; an integer in [25, 64]) and `PH_STRESS_RSS_CEILING_MIB` (default 75 % of
 * `totalMemMiB`; an integer in [512, totalMemMiB]). An empty value is the default. Never throws.
 */
export function readStressEnv(
  env: Readonly<Record<string, string | undefined>>,
  totalMemMiB: number
): Result<StressEnv> {
  if (!Number.isFinite(totalMemMiB) || totalMemMiB < MIN_RSS_CEILING_MIB) return fail('the machine memory is unknown');
  const text = (name: string) => {
    const value = env[name];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const number = (raw: string) => (/^[0-9]+(?:\.[0-9]+)?$/.test(raw) ? Number(raw) : Number.NaN);

  const radiiText = text('PH_STRESS_RADII');
  const radii = radiiText === null ? [10, 64] : radiiText.split(',').map((part) => number(part.trim()));
  if (radii.length > MAX_STRESS_RADII) return fail(`PH_STRESS_RADII lists more than ${MAX_STRESS_RADII} radii`);
  if (!radii.every((r) => Number.isSafeInteger(r) && r >= 1 && r <= MAX_STRESS_RADIUS))
    return fail(`PH_STRESS_RADII must be integers in [1, ${MAX_STRESS_RADIUS}], comma-separated`);
  if (new Set(radii).size !== radii.length) return fail('PH_STRESS_RADII repeats a radius');

  const maxText = text('PH_STRESS_MAX_MP');
  const maxMegapixels = maxText === null ? 64 : number(maxText);
  if (!Number.isSafeInteger(maxMegapixels) || maxMegapixels < 25 || maxMegapixels > MAX_STRESS_MEGAPIXELS)
    return fail(`PH_STRESS_MAX_MP must be an integer in [25, ${MAX_STRESS_MEGAPIXELS}]`);

  const ceilingText = text('PH_STRESS_RSS_CEILING_MIB');
  const total = Math.floor(totalMemMiB);
  const rssCeilingMiB = ceilingText === null ? Math.floor(total * 0.75) : number(ceilingText);
  if (!Number.isSafeInteger(rssCeilingMiB) || rssCeilingMiB < MIN_RSS_CEILING_MIB || rssCeilingMiB > total)
    return fail(`PH_STRESS_RSS_CEILING_MIB must be an integer in [${MIN_RSS_CEILING_MIB}, ${total}]`);

  return { ok: true, value: Object.freeze({ radii: Object.freeze(radii), maxMegapixels, rssCeilingMiB }) };
}
