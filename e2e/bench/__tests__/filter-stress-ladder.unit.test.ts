import { describe, expect, it } from 'vitest';

import {
  bisect,
  buildLadder,
  caseWallCapMs,
  classifyStressError,
  createLadderState,
  isFailure,
  judgeStripCase,
  ladderStepCap,
  readStressEnv,
  nextCase,
  recordOutcome,
  stressErrorReason,
  type LadderState,
  type StressCase,
  type StressOutcome,
} from '../filter-stress-ladder';

const ladder = (options: Parameters<typeof buildLadder>[0] = { maxTextureSize: 16384 }) => {
  const built = buildLadder(options);
  if (!built.ok) throw new Error(built.reason);
  return built.value;
};

/** Runs the search against an oracle `outcomeAt(pixels)` and returns the cases it ran, in order. */
function search(squares: readonly StressCase[], outcomeAt: (pixels: number) => StressOutcome, options = {}) {
  const start = createLadderState(squares, options);
  if (!start.ok) throw new Error(start.reason);
  let state: LadderState = start.value;
  const ran: Array<[number, StressOutcome]> = [];
  for (let c = nextCase(state); c !== null; c = nextCase(state)) {
    const outcome = outcomeAt(c.pixels);
    ran.push([c.pixels, outcome]);
    const next = recordOutcome(state, c, outcome);
    if (!next.ok) throw new Error(next.reason);
    state = next.value;
    if (ran.length > 200) throw new Error('the search did not end');
  }
  return { ran, state };
}

describe('buildLadder', () => {
  it('gives the 4..25 MP squares, then the above-cap ones, with sides floor(sqrt(MP * 1e6))', () => {
    const { squares } = ladder();
    // Hand-computed: floor(sqrt(4e6)) = 2000, sqrt(8e6) = 2828.4, sqrt(12e6) = 3464.1, sqrt(16e6) = 4000,
    // sqrt(20e6) = 4472.1, sqrt(24e6) = 4898.97, sqrt(25e6) = 5000, sqrt(32e6) = 5656.85, sqrt(40e6) = 6324.55,
    // sqrt(48e6) = 6928.2, sqrt(64e6) = 8000.
    expect(squares.map((c) => c.width)).toEqual([2000, 2828, 3464, 4000, 4472, 4898, 5000, 5656, 6324, 6928, 8000]);
    expect(squares.every((c) => c.width === c.height && c.pixels === c.width * c.width && c.expect === null)).toBe(
      true
    );
    expect(squares.map((c) => c.label).slice(0, 7)).toEqual(['4MP', '8MP', '12MP', '16MP', '20MP', '24MP', '25MP']);
  });

  it('gives wide and tall strips at MAX_TEXTURE_SIZE - 1, = and + 1, and only the +1 ones must be refused', () => {
    const { strips } = ladder({ maxTextureSize: 16384 });
    expect(strips.map((c) => [c.label, c.width, c.height, c.expect])).toEqual([
      ['wide-max-1', 16383, 256, 'complete'],
      ['wide-max', 16384, 256, 'complete'],
      ['wide-max+1', 16385, 256, 'refuse'],
      ['tall-max-1', 256, 16383, 'complete'],
      ['tall-max', 256, 16384, 'complete'],
      ['tall-max+1', 256, 16385, 'refuse'],
    ]);
  });

  it('drops squares above maxMegapixels and merges duplicates', () => {
    const { squares } = ladder({ maxTextureSize: 8192, megapixels: [4, 4, 25], aboveCap: [25, 32], maxMegapixels: 30 });
    expect(squares.map((c) => c.label)).toEqual(['4MP', '25MP']);
  });

  it.each([
    [{ maxTextureSize: 0 }, /maxTextureSize/],
    [{ maxTextureSize: 1.5 }, /maxTextureSize/],
    [{ maxTextureSize: 65_537 }, /maxTextureSize/],
    [{ maxTextureSize: '16384' }, /maxTextureSize/],
    [{ maxTextureSize: 16384, megapixels: 'x' }, /not an array/],
    [{ maxTextureSize: 16384, megapixels: [0] }, /not a megapixel count/],
    [{ maxTextureSize: 16384, megapixels: [Number.NaN] }, /not a megapixel count/],
    [{ maxTextureSize: 16384, aboveCap: [2048] }, /not a megapixel count/],
    [{ maxTextureSize: 16384, megapixels: new Array(65).fill(4) }, /more than 64/],
    [{ maxTextureSize: 16384, maxMegapixels: -1 }, /maxMegapixels/],
  ])('refuses %j', (options, reason) => {
    const built = buildLadder(options as never);
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.reason).toMatch(reason);
  });

  it('never throws on a hostile options object', () => {
    expect(buildLadder(null as never).ok).toBe(false);
  });
});

describe('the search', () => {
  const squares = () => ladder().squares;

  it('climbs the whole ladder when everything completes', () => {
    const { ran, state } = search(squares(), () => 'completed');
    expect(ran.map(([p]) => p)).toEqual(squares().map((c) => c.pixels));
    expect(state).toMatchObject({ done: true, firstFailed: null, failures: 0 });
    expect(state.largestCompleted?.label).toBe('64MP');
  });

  it('stops at the first refusal without bisecting, and records it', () => {
    const { ran, state } = search(squares(), (pixels) => (pixels > 25_000_000 ? 'refused' : 'completed'));
    expect(ran.at(-1)).toEqual([5656 * 5656, 'refused']);
    expect(ran).toHaveLength(8);
    expect(state.firstRefused?.label).toBe('32MP');
    expect(state.largestCompleted?.label).toBe('25MP');
    expect(state.failures).toBe(0);
  });

  it('steps back after a crash and bisects to within the resolution, never retrying at or above a failed size', () => {
    const limit = 30_000_000; // the oracle machine crashes above 30 MP
    const { ran, state } = search(squares(), (pixels) => (pixels > limit ? 'crashed' : 'completed'), {
      resolutionPixels: 500_000,
      maxFailures: 8,
    });
    // Climb to 25 MP, crash at 32 MP (5656^2), then bisect by hand: 5338^2 = 28,494,244 (ok), 5499^2 = 30,239,001
    // (crash), 5419^2 = 29,365,561 (ok), 5459^2 = 29,800,681 (ok); the gap is then 438,320 <= 500,000.
    const crashAt = 5656 * 5656;
    expect(ran.slice(-5)).toEqual([
      [crashAt, 'crashed'],
      [28_494_244, 'completed'],
      [30_239_001, 'crashed'],
      [29_365_561, 'completed'],
      [29_800_681, 'completed'],
    ]);
    const afterCrash = ran.slice(ran.findIndex(([p]) => p === crashAt) + 1);
    let lowestFailed = crashAt;
    for (const [pixels, outcome] of afterCrash) {
      expect(pixels).toBeLessThan(lowestFailed);
      if (outcome !== 'completed') lowestFailed = pixels;
    }
    expect(state.done).toBe(true);
    expect(state.largestCompleted!.pixels).toBeLessThanOrEqual(limit);
    expect(state.firstFailed!.pixels).toBeGreaterThan(limit);
    expect(state.firstFailed!.pixels - state.largestCompleted!.pixels).toBeLessThanOrEqual(500_000);
  });

  it('bisects from zero when the first step already fails', () => {
    const { ran } = search(squares(), () => 'context-lost', { maxFailures: 2 });
    // 4 MP fails, then floor(sqrt(2e6)) = 1414 -> 1,999,396 px fails too, and two failures end the search.
    expect(ran).toEqual([
      [4_000_000, 'context-lost'],
      [1414 * 1414, 'context-lost'],
    ]);
  });

  it('caps the number of failures it will survive', () => {
    const { ran, state } = search(squares(), (pixels) => (pixels > 10_000_000 ? 'timeout' : 'completed'), {
      resolutionPixels: 1,
      maxFailures: 3,
    });
    expect(ran.filter(([, o]) => o !== 'completed')).toHaveLength(3);
    expect(state.failures).toBe(3);
  });

  it('treats a refusal met while bisecting as the new upper bound', () => {
    const { state } = search(squares(), (pixels) =>
      pixels > 32_000_000 ? 'crashed' : pixels > 28_000_000 ? 'refused' : 'completed'
    );
    expect(state.firstRefused!.pixels).toBeGreaterThan(28_000_000);
    expect(state.largestCompleted!.pixels).toBeLessThanOrEqual(28_000_000);
  });

  it('refuses an outcome for a case that was not pending, or an unknown outcome', () => {
    const start = createLadderState(squares());
    if (!start.ok) throw new Error(start.reason);
    const wrong = squares()[3]!;
    expect(recordOutcome(start.value, wrong, 'completed')).toMatchObject({ ok: false });
    expect(recordOutcome(start.value, null as never, 'completed')).toMatchObject({ ok: false });
    expect(recordOutcome(start.value, squares()[0]!, 'fine')).toMatchObject({
      ok: false,
      reason: 'unknown outcome fine',
    });
  });

  it('refuses a ladder that is empty or not ascending, and bad options', () => {
    expect(createLadderState([]).ok).toBe(false);
    expect(createLadderState([...squares()].reverse()).ok).toBe(false);
    expect(createLadderState(squares(), { maxFailures: 0 }).ok).toBe(false);
    expect(createLadderState(squares(), { maxFailures: 17 }).ok).toBe(false);
    expect(createLadderState(squares(), { resolutionPixels: 0.5 }).ok).toBe(false);
  });

  it('keeps every state frozen', () => {
    const start = createLadderState(squares());
    if (!start.ok) throw new Error(start.reason);
    const next = recordOutcome(start.value, squares()[0]!, 'completed');
    expect(Object.isFrozen(start.value)).toBe(true);
    expect(next.ok && Object.isFrozen(next.value)).toBe(true);
  });
});

describe('bisect', () => {
  const sq = (side: number): StressCase => ({
    label: 'x',
    width: side,
    height: side,
    pixels: side * side,
    shape: 'square',
    expect: null,
  });

  it('is the square of half the pixel sum, strictly between the bounds', () => {
    // (4e6 + 16e6) / 2 = 10e6 -> floor(sqrt) = 3162 -> 9,998,244 px.
    expect(bisect(sq(2000), sq(4000), 1)).toMatchObject({ width: 3162, pixels: 9_998_244, shape: 'square' });
  });

  it('is null when the gap is within the resolution', () => {
    expect(bisect(sq(2000), sq(2001), 4001)).toBeNull();
    expect(bisect(sq(2000), sq(2001), 4000)).toBeNull(); // no square strictly between 2000^2 and 2001^2
  });
});

describe('judgeStripCase, caseWallCapMs, classifyStressError', () => {
  const strip = (required: StressCase['expect']): StressCase => ({
    label: 's',
    width: 1,
    height: 1,
    pixels: 1,
    shape: 'wide',
    expect: required,
  });

  it('a side over the limit must be refused; the others must complete', () => {
    expect(judgeStripCase(strip('refuse'), 'refused')).toBe('met');
    expect(judgeStripCase(strip('refuse'), 'completed')).toBe('missed');
    expect(judgeStripCase(strip('refuse'), 'crashed')).toBe('missed');
    expect(judgeStripCase(strip('complete'), 'completed')).toBe('met');
    expect(judgeStripCase(strip('complete'), 'refused')).toBe('missed');
    expect(judgeStripCase(strip(null), 'completed')).toBe('missed');
  });

  it('caps a case at 30 s + 6 s per MP, at most 10 min', () => {
    expect(caseWallCapMs(0)).toBe(30_000);
    expect(caseWallCapMs(25_000_000)).toBe(180_000);
    expect(caseWallCapMs(1_000_000_000)).toBe(600_000);
    expect(caseWallCapMs(1_500_000, { baseMs: 1000, msPerMegapixel: 1000, maxMs: 5000 })).toBe(2500);
    for (const bad of [Number.NaN, -1, Infinity]) expect(caseWallCapMs(bad)).toBe(600_000);
    expect(caseWallCapMs(1, { baseMs: 10, maxMs: 5 })).toBe(600_000);
  });

  it.each([
    ['page.evaluate: Target crashed', 'crashed'],
    ['Page crashed', 'crashed'],
    ['Target page, context or browser has been closed', 'crashed'],
    ['gl error CONTEXT_LOST_WEBGL', 'context-lost'],
    ['TypeError: x is undefined', 'error'],
    [42, 'error'],
  ])('%s -> %s', (message, outcome) => {
    expect(classifyStressError(message)).toBe(outcome);
  });

  // The EXACT texts of src/filters/webgl2-filter-runner.ts on main (FilterShaderError, message only).
  it.each([
    ["A 16385×256 raster exceeds this GPU's texture size (16384)", 'refused', 'texture-limit'],
    ['The WebGL2 context is lost', 'context-lost', 'context-lost'],
    ['The WebGL2 context was lost during the run', 'context-lost', 'context-lost'],
    ['WebGL error 0x505 while filtering', 'refused', 'out-of-memory'],
    ['WebGL error 0x502 while filtering', 'refused', 'gl-error'],
    ['Framebuffer incomplete (0x8cd6)', 'refused', 'gl-error'],
    ['Could not create a texture', 'refused', 'gl-error'],
    ['Could not create a framebuffer', 'refused', 'gl-error'],
    ['The gaussian.horizontal shader did not compile: ERROR: 0:1', 'error', 'compile'],
    ['The invert program did not link: x', 'error', 'compile'],
  ] as const)('main runner: %s -> %s (%s)', (message, outcome, reason) => {
    expect(classifyStressError(message)).toBe(outcome);
    expect(classifyStressError({ name: 'Error', message })).toBe(outcome);
    expect(stressErrorReason(message)).toBe(reason);
  });

  // PEWORK-1027 (task/flt-gpu-only-1027): FilterGpuUnavailableError with a typed `reason` and its messages.
  it.each([
    ['no-webgl2', 'WebGL2 is not available', 'refused'],
    ['context-lost', 'The WebGL2 context was lost during the run', 'context-lost'],
    ['out-of-memory', 'The GPU ran out of memory during the run', 'refused'],
    ['texture-limit', "The raster exceeds this GPU's texture size", 'refused'],
    ['texture-limit', "A 16385×256 raster exceeds this GPU's texture size (16384)", 'refused'],
    ['compile', 'A filter program did not compile', 'error'],
    ['gl-error', 'A WebGL error stopped the run', 'refused'],
    ['gl-error', 'WebGL error 0x502 while filtering', 'refused'],
  ] as const)('1027 runner: reason %s (%s) -> %s', (reason, message, outcome) => {
    const error = { name: 'FilterGpuUnavailableError', reason, message };
    expect(classifyStressError(error)).toBe(outcome);
    expect(stressErrorReason(error)).toBe(reason);
    // The message alone (the reason lost in serialisation) still classifies the same way.
    expect(stressErrorReason(message)).toBe(reason);
    // The reason alone (a reworded message) still classifies the same way.
    expect(classifyStressError({ ...error, message: 'reworded in review' })).toBe(outcome);
  });

  it('reads the typed reason before the message, and ignores an unknown reason', () => {
    expect(stressErrorReason({ reason: 'out-of-memory', message: 'The WebGL2 context is lost' })).toBe('out-of-memory');
    expect(stressErrorReason({ reason: 'bogus', message: 'The WebGL2 context is lost' })).toBe('context-lost');
    expect(classifyStressError({ name: 'TargetClosedError', message: 'x' })).toBe('crashed');
    expect(classifyStressError(null)).toBe('error');
    // The record's `Name[reason]: message` text keeps the typed reason.
    expect(stressErrorReason('FilterGpuUnavailableError[gl-error]: The WebGL2 context is lost')).toBe('gl-error');
    expect(stressErrorReason('Error[bogus]: WebGL error 0x505 while filtering')).toBe('out-of-memory');
  });
});

describe('termination', () => {
  it('ends after two refusals in a row while bisecting (the smaller refusal is the bound)', () => {
    // 25 MP completes, 32 MP crashes, everything strictly between 25 and 32 MP is refused.
    const { ran, state } = search(ladder().squares, (px) =>
      px <= 25_000_000 ? 'completed' : px >= 31_990_336 ? 'crashed' : 'refused'
    );
    const bisects = ran.slice(8);
    expect(bisects.map(([, o]) => o).every((o) => o === 'refused')).toBe(true);
    expect(bisects.length).toBeGreaterThanOrEqual(2);
    // Each refusal is smaller than the one before: the bound tightens, nothing is re-probed.
    for (let i = 1; i < bisects.length; i += 1) expect(bisects[i]![0]).toBeLessThan(bisects[i - 1]![0]);
    expect(new Set(ran.map(([px]) => px)).size).toBe(ran.length);
    expect(state.firstRefused?.pixels).toBe(bisects[bisects.length - 1]![0]);
    expect(state.done).toBe(true);
    expect(state.stepCapReached).toBe(false);
  });

  it('always ends within ladderStepCap, whatever the outcomes (seeded random oracles)', () => {
    const outcomes: StressOutcome[] = [
      'completed',
      'refused',
      'crashed',
      'context-lost',
      'timeout',
      'over-ceiling',
      'error',
    ];
    let seed = 1029;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const squares = ladder().squares;
    for (const resolutionPixels of [1, 1_000, 1_000_000]) {
      const cap = ladderStepCap(squares, resolutionPixels);
      for (let trial = 0; trial < 500; trial += 1) {
        const { ran, state } = search(squares, () => outcomes[Math.floor(random() * outcomes.length)]!, {
          resolutionPixels,
          maxFailures: 16,
        });
        expect(ran.length).toBeLessThanOrEqual(cap);
        expect(state.done || nextCase(state) === null).toBe(true);
      }
    }
  });

  it('stops at the cap even against an adversarial oracle that never lets the gap close', () => {
    const squares = ladder().squares;
    const start = createLadderState(squares, { resolutionPixels: 1, maxFailures: 16 });
    if (!start.ok) throw new Error(start.reason);
    // Hand-built state: always a refusal while bisecting keeps the search alive as long as the planner allows.
    let state = start.value;
    let count = 0;
    for (let c = nextCase(state); c !== null; c = nextCase(state)) {
      const next = recordOutcome(
        state,
        c,
        count < squares.length ? 'completed' : count === squares.length ? 'crashed' : 'refused'
      );
      if (!next.ok) throw new Error(next.reason);
      state = next.value;
      count += 1;
    }
    expect(count).toBeLessThanOrEqual(ladderStepCap(squares, 1));
    expect(ladderStepCap(squares, 1)).toBe(11 + 2 * 26 + 2);
  });

  it('marks a search that the cap ended', () => {
    const squares = ladder().squares;
    const start = createLadderState(squares);
    if (!start.ok) throw new Error(start.reason);
    const capped = recordOutcome({ ...start.value, maxSteps: 1 }, squares[0]!, 'completed');
    expect(capped.ok && capped.value.stepCapReached && capped.value.done).toBe(true);
    expect(capped.ok && nextCase(capped.value)).toBe(null);
    // nextCase itself honours the cap, even for a state that is not marked done.
    expect(nextCase({ ...start.value, maxSteps: 0 })).toBe(null);
    expect(nextCase(start.value)).toBe(squares[0]);
  });
});

describe('isFailure', () => {
  it('counts crashes, lost contexts, timeouts, RSS breaches and errors, never a completion or a refusal', () => {
    const outcomes: StressOutcome[] = [
      'completed',
      'refused',
      'crashed',
      'context-lost',
      'timeout',
      'over-ceiling',
      'error',
    ];
    expect(outcomes.filter(isFailure)).toEqual(['crashed', 'context-lost', 'timeout', 'over-ceiling', 'error']);
  });
});

describe('readStressEnv', () => {
  const MEM = 16_384;
  it('gives the defaults for absent or empty values', () => {
    expect(readStressEnv({}, MEM)).toEqual({
      ok: true,
      value: { radii: [10, 64], maxMegapixels: 64, rssCeilingMiB: 12_288 },
    });
    expect(readStressEnv({ PH_STRESS_RADII: ' ', PH_STRESS_MAX_MP: '' }, MEM).ok).toBe(true);
  });

  it('reads valid values', () => {
    expect(
      readStressEnv({ PH_STRESS_RADII: '1, 2,16', PH_STRESS_MAX_MP: '40', PH_STRESS_RSS_CEILING_MIB: '8000' }, MEM)
    ).toEqual({ ok: true, value: { radii: [1, 2, 16], maxMegapixels: 40, rssCeilingMiB: 8000 } });
    expect(readStressEnv({ PH_STRESS_MAX_MP: '64', PH_STRESS_RADII: '64' }, MEM).ok).toBe(true);
  });

  it.each([
    [{ PH_STRESS_RSS_CEILING_MIB: 'abc' }, 'PH_STRESS_RSS_CEILING_MIB must be an integer in [512, 16384]'],
    [{ PH_STRESS_RSS_CEILING_MIB: '100' }, 'PH_STRESS_RSS_CEILING_MIB'],
    [{ PH_STRESS_RSS_CEILING_MIB: '99999' }, 'PH_STRESS_RSS_CEILING_MIB'],
    [{ PH_STRESS_RSS_CEILING_MIB: '1e4' }, 'PH_STRESS_RSS_CEILING_MIB'],
    [{ PH_STRESS_RSS_CEILING_MIB: '-1' }, 'PH_STRESS_RSS_CEILING_MIB'],
    [{ PH_STRESS_MAX_MP: 'Infinity' }, 'PH_STRESS_MAX_MP must be an integer in [25, 64]'],
    [{ PH_STRESS_MAX_MP: '65' }, 'PH_STRESS_MAX_MP must be an integer in [25, 64]'],
    [{ PH_STRESS_RADII: '10.5' }, 'PH_STRESS_RADII must be integers in [1, 64]'],
    [{ PH_STRESS_RADII: '0.1' }, 'PH_STRESS_RADII must be integers'],
    [{ PH_STRESS_MAX_MP: '24' }, 'PH_STRESS_MAX_MP'],
    [{ PH_STRESS_MAX_MP: '32.5' }, 'PH_STRESS_MAX_MP'],
    [{ PH_STRESS_RADII: '10,abc' }, 'PH_STRESS_RADII must be integers in [1, 64]'],
    [{ PH_STRESS_RADII: '0' }, 'PH_STRESS_RADII must be integers'],
    [{ PH_STRESS_RADII: '10,,64' }, 'PH_STRESS_RADII must be integers'],
    [{ PH_STRESS_RADII: '65' }, 'PH_STRESS_RADII must be integers'],
    [{ PH_STRESS_RADII: '10,10' }, 'PH_STRESS_RADII repeats a radius'],
    [{ PH_STRESS_RADII: Array.from({ length: 17 }, (_, i) => i + 1).join(',') }, 'more than 16'],
  ])('refuses %o', (env, message) => {
    const result = readStressEnv(env, MEM);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(message);
  });

  it('refuses an unknown machine memory', () => {
    expect(readStressEnv({}, Number.NaN)).toEqual({ ok: false, reason: 'the machine memory is unknown' });
  });
});
