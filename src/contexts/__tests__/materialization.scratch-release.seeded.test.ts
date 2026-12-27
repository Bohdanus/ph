// PEWORK-1493: seeded replays of one layer (a blank or a borrowed raster, up to three affine or raster-processor steps, with or
// without a frame, a pixel grid and a shared surface, with a conversion that is held or answers at once, or with no
// createImageBitmap), each run twice: once with a conversion that reads its canvas at the moment it is asked, once with one that
// reads it when it completes. A canvas given back too early or used after it was given back makes the two differ.
// REPLAY_RELEASE_SEEDS raises the number of scenarios (default 40) and REPLAY_RELEASE_FIRST moves the first seed.
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  releasedAfterLastUse,
  usesAfterRelease,
  zeroings,
  type TrackedCanvas,
} from '../../__tests__/fixtures/trackedCanvas.ts';
import {
  scenarioFor,
  runScenario,
  seeded,
  type Fault,
  type Run,
  type Scenario,
} from './materialization-scratch.harness.ts';

const SEEDS = Number(process.env.REPLAY_RELEASE_SEEDS ?? 40);
const FIRST = Number(process.env.REPLAY_RELEASE_FIRST ?? 1);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const converted = (canvases: readonly TrackedCanvas[]) =>
  canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read' || kind === 'convert-refused'));

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a run answered, without the surfaces. */
const outcomeOf = (run: Run) =>
  run.outcome.ok ? JSON.stringify(run.outcome) : JSON.stringify({ error: messageOf(run.outcome.error) });

function finish(run: Run) {
  run.result?.lease.release();
  run.registry.shutdown();
}

/** The invariants of any run, a failed one included. Returns what is wrong, one line each. */
function problemsOf(run: Run, scenario: Scenario): string[] {
  const problems: string[] = [];
  const { canvases, conversions, borrowed, shared } = run;
  if (usesAfterRelease(canvases).length) problems.push(`use after release: ${usesAfterRelease(canvases).join(', ')}`);
  if (borrowed?.close.mock.calls.length) problems.push('a borrowed raster was closed');
  if (shared) {
    if (zeroings(shared) !== '0w/0h' || shared.released) problems.push('the shared surface was given back');
  }
  // A canvas replay made is kept, or given back once and after its last use: the source it replaced goes with the step that replaced it.
  for (const canvas of canvases) {
    if (!['0w/0h', '1w/1h'].includes(zeroings(canvas)))
      problems.push(`canvas ${canvas.index} was given back ${zeroings(canvas)}`);
    if (zeroings(canvas) === '1w/1h' && !releasedAfterLastUse(canvas))
      problems.push(`canvas ${canvas.index} was given back before its last use`);
  }
  if (scenario.withoutBitmaps) {
    // With no conversion a canvas is the result and is kept.
    const kept = run.result?.bitmap;
    if (kept && (kept as TrackedCanvas).released) problems.push('the result was given back');
    return problems;
  }
  for (const canvas of converted(canvases)) {
    if (zeroings(canvas) !== '1w/1h')
      problems.push(`canvas ${canvas.index} that was converted was given back ${zeroings(canvas)}`);
  }
  const result = run.result?.bitmap;
  for (const bitmap of conversions.produced) {
    const closes = bitmap.close.mock.calls.length;
    if (bitmap === result ? closes !== 0 : closes !== 1)
      problems.push(`a bitmap made by a conversion was closed ${closes} times`);
  }
  if (result && converted(canvases).includes(result as TrackedCanvas))
    problems.push('the result is a canvas that was converted');
  if (!run.outcome.ok && run.registry.censusHoldings().cache.length)
    problems.push('a failed replay left a cache record');
  return problems;
}

describe('a seeded replay', () => {
  it(`gives its canvases back once, after the conversions, and cuts the bytes a conversion that reads at once cuts (${SEEDS} scenarios)`, async () => {
    const failures: string[] = [];
    const seen = {
      succeeded: 0,
      refused: 0,
      bitmaps: 0,
      none: 0,
      noneSucceeded: 0,
      held: 0,
      shared: 0,
      twoCanvases: 0,
      copied: 0,
    };
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const scenario = scenarioFor(seed);
      const reference = await runScenario(scenario, { snapshotAt: 'call' });
      const referenceOutcome = outcomeOf(reference);
      finish(reference);
      vi.restoreAllMocks();
      const strict = await runScenario(scenario, { snapshotAt: 'settle' });
      const problems = problemsOf(strict, scenario);
      if (outcomeOf(strict) !== referenceOutcome)
        problems.push('the bytes or the error differ from a conversion that reads at once');
      if (problems.length) failures.push(`seed ${seed} ${JSON.stringify(scenario)}\n  ${problems.join('\n  ')}`);
      seen[strict.outcome.ok ? 'succeeded' : 'refused']++;
      seen[scenario.withoutBitmaps ? 'none' : 'bitmaps']++;
      if (scenario.withoutBitmaps && strict.outcome.ok) seen.noneSucceeded++;
      if (scenario.held) seen.held++;
      if (strict.shared) seen.shared++;
      if (converted(strict.canvases).length >= 2) seen.twoCanvases++;
      if (scenario.source === 'raster beyond the affine cap' && strict.outcome.ok) seen.copied++;
      finish(strict);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
    expect(failures).toEqual([]);
    // The scenarios reach what they are for, so a quiet generator cannot hide a regression.
    if (SEEDS >= 40) {
      expect(seen.succeeded).toBeGreaterThanOrEqual(15);
      expect(seen.bitmaps).toBeGreaterThanOrEqual(20);
      expect(seen.noneSucceeded).toBeGreaterThanOrEqual(3);
      expect(seen.held).toBeGreaterThanOrEqual(8);
      expect(seen.shared).toBeGreaterThanOrEqual(2);
      expect(seen.twoCanvases).toBeGreaterThanOrEqual(5);
      expect(seen.copied).toBeGreaterThanOrEqual(2);
    }
  }, 120_000);

  it('cuts the same bytes as before canvases were given back, in the first 100 scenarios (a digest of every outcome)', async () => {
    const hash = createHash('sha1');
    for (let seed = 1; seed <= 100; seed++) {
      const run = await runScenario(scenarioFor(seed), { snapshotAt: 'settle' });
      hash.update(outcomeOf(run));
      finish(run);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
    // Recorded from the replay as it was before canvases were given back, and equal after. A change to the pixel double or to what
    // replay draws changes it on purpose: print the digest again and replace this one.
    expect(hash.digest('hex')).toBe('a64fed17d605d224e700d9f196829a9994c0ccc1');
  }, 120_000);

  it(`gives back what it made and keeps the error when a conversion, a context, a draw or a canvas fails (${SEEDS} scenarios)`, async () => {
    const failures: string[] = [];
    const reached = { refuse: 0, context: 0, draw: 0, construct: 0 };
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const scenario = { ...scenarioFor(seed), withoutBitmaps: false };
      const clean = await runScenario(scenario, { snapshotAt: 'call' });
      const scratchOrder = converted(clean.canvases).map((canvas) => canvas.index);
      finish(clean);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      if (!scratchOrder.length) continue;

      const random = seeded(seed * 31 + 7);
      const scratch = random.int(0, scratchOrder.length - 1);
      const fault: Fault = random.pick([
        { kind: 'refuse', scratch },
        { kind: 'context', scratch },
        { kind: 'draw', scratch },
        { kind: 'construct', afterConversions: scratch },
      ] as const);
      const run = await runScenario(scenario, { snapshotAt: 'settle', fault, scratchOrder });
      const problems = problemsOf(run, scenario);
      if (!run.outcome.ok) {
        const message = messageOf(run.outcome.error);
        if (fault.kind === 'refuse' && run.outcome.error !== run.conversions.refusal)
          problems.push(`the error is not the conversion's own: ${message}`);
        if (fault.kind === 'context' && !/2D canvas context/.test(message))
          problems.push(`unexpected error ${message}`);
        if (fault.kind === 'draw' && message !== 'draw failed') problems.push(`unexpected error ${message}`);
        if (fault.kind === 'construct' && message !== 'The canvas is too large')
          problems.push(`unexpected error ${message}`);
        if (fault.kind !== 'construct') {
          const target = run.canvases.find((canvas) => canvas.index === scratchOrder[fault.scratch]);
          if (!target || zeroings(target) !== '1w/1h') problems.push('the canvas that failed was not given back once');
          reached[fault.kind]++;
        } else reached.construct++;
      } else if (fault.kind !== 'construct') problems.push(`the ${fault.kind} fault did not fail the replay`);
      if (problems.length)
        failures.push(`seed ${seed} ${JSON.stringify(scenario)} ${JSON.stringify(fault)}\n  ${problems.join('\n  ')}`);
      finish(run);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
    expect(failures).toEqual([]);
    if (SEEDS >= 40) {
      expect(reached.refuse).toBeGreaterThanOrEqual(3);
      expect(reached.context).toBeGreaterThanOrEqual(3);
      expect(reached.draw).toBeGreaterThanOrEqual(3);
      expect(reached.construct).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);
});
