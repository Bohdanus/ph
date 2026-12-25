// Goes to: src/contexts/__tests__/presentation-evaluator.staging-budget.review.test.ts (a new file under src/: no registration entry is needed).
// Independent-review additions for assertProcessorStagingBudget and ProcessorStagingBudgetError (PEWORK-1446). Each test passes
// on the current implementation and names the mutants of presentation-evaluator.ts it kills.
import { describe, expect, it } from 'vitest';
import { assertProcessorStagingBudget, ProcessorStagingBudgetError } from '../presentation-evaluator.ts';

const CAP = 8_388_608;

/** The refusal rule as it stood before the typed error: one predicate, one RangeError for all of it. */
const refusedBefore = (width: number, height: number, max: number | undefined): boolean => {
  if (max === undefined) return false;
  const pixels = width * height;
  return (
    !Number.isSafeInteger(max) ||
    max < 0 ||
    !Number.isSafeInteger(width) ||
    width < 0 ||
    !Number.isSafeInteger(height) ||
    height < 0 ||
    !Number.isSafeInteger(pixels) ||
    pixels > max
  );
};

const attempt = (width: number, height: number, max: number | undefined): unknown => {
  try {
    assertProcessorStagingBudget(width, height, max);
    return null;
  } catch (error) {
    return error;
  }
};

describe('assertProcessorStagingBudget', () => {
  const sides = [0, 1, 2, 7, 4096, 4097, CAP, CAP + 1, 2 ** 27, 2 ** 53, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
  const caps = [undefined, 0, 1, CAP, Number.MAX_SAFE_INTEGER, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY];

  it('refuses exactly what it refused before the typed error, and says which kind of refusal it is (kills V04, V06, V07, V08, V09, V13)', () => {
    let refusals = 0;
    let budget = 0;
    for (const width of sides)
      for (const height of sides)
        for (const max of caps) {
          const error = attempt(width, height, max);
          const label = `${width} x ${height} under ${String(max)}`;
          expect(error !== null, label).toBe(refusedBefore(width, height, max));
          if (error === null) continue;
          refusals += 1;
          expect(error, label).toBeInstanceOf(RangeError);
          // Only a valid size that is too large is the budget refusal the tool explains to the user; an invalid size or an
          // invalid cap is a defect of the caller and stays an ordinary RangeError.
          const validInputs =
            max !== undefined &&
            Number.isSafeInteger(max) &&
            max >= 0 &&
            Number.isSafeInteger(width) &&
            width >= 0 &&
            Number.isSafeInteger(height) &&
            height >= 0;
          expect(error instanceof ProcessorStagingBudgetError, label).toBe(validInputs);
          if (validInputs) budget += 1;
        }
    // The grid really reaches every branch.
    expect(refusals).toBeGreaterThan(200);
    expect(budget).toBeGreaterThan(30);
    expect(refusals - budget).toBeGreaterThan(100);
  });

  it('admits a raster of exactly the cap in any shape, and refuses one pixel more (kills V01, V03)', () => {
    for (const [width, height] of [
      [4096, 2048],
      [CAP, 1],
      [1, CAP],
      [2, CAP / 2],
    ] as const)
      expect(attempt(width, height, CAP)).toBeNull();
    for (const [width, height] of [
      [CAP + 1, 1],
      [1, CAP + 1],
      [4097, 2048],
      [2897, 2897],
    ] as const)
      expect(attempt(width, height, CAP)).toBeInstanceOf(ProcessorStagingBudgetError);
    expect(attempt(5, 5, undefined)).toBeNull();
    expect(attempt(0, 0, 0)).toBeNull();
    expect(attempt(1, 1, 0)).toBeInstanceOf(ProcessorStagingBudgetError);
  });

  it('refuses a product that is not a safe integer as the size budget, not as an invalid input', () => {
    expect(attempt(2 ** 27, 2 ** 27, Number.MAX_SAFE_INTEGER)).toBeInstanceOf(ProcessorStagingBudgetError);
  });
});

describe('ProcessorStagingBudgetError', () => {
  it('is a RangeError that names itself, carries the cap, and keeps the wording other callers match on (kills V10, V11, V12, V13)', () => {
    const error = attempt(CAP + 1, 1, CAP);
    if (!(error instanceof ProcessorStagingBudgetError)) throw new Error('expected the budget error');
    expect(error).toBeInstanceOf(RangeError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ProcessorStagingBudgetError');
    expect(error.maxPixelCount).toBe(CAP);
    expect(error.message).toBe(`Presented raster exceeds the ${CAP} pixel staging budget`);
    expect(Object.prototype.toString.call(error)).toBe('[object Error]');
  });

  it('keeps an invalid size apart from the budget refusal in its message too', () => {
    const error = attempt(Number.NaN, 4, CAP);
    expect(error).toBeInstanceOf(RangeError);
    expect(error).not.toBeInstanceOf(ProcessorStagingBudgetError);
    expect((error as Error).message).toMatch(/no valid size/);
  });
});
