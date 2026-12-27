import { describe, expect, it } from 'vitest';
import { synthesize } from '../../engine/retouch/patchmatch/patchmatch.ts';
import { CafError, fillContentAware } from '../content-aware-fill.ts';

import { contentAwareFillCorpus, makeContentAwareFillFixture } from './fixtures/content-aware-fill-corpus.ts';

const seeds = [7, 23, 71];

function outputs(input: ReturnType<typeof makeContentAwareFillFixture>, seed: number) {
  const { image, defect, excluded, count } = input;
  const translation = synthesize({ image, defect, excluded, seed });
  if (translation.kind !== 'synthesized') throw new Error(`PE102 refused: ${translation.reason}`);
  const options = { seed, exclude: excluded };
  const integer = fillContentAware(image, defect, options);
  const transformed = fillContentAware(image, defect, {
    ...options,
    allowRotation: true,
    allowScale: true,
    allowMirror: true,
  });
  expect(translation.roi).toEqual({ x: 0, y: 0, width: image.width, height: image.height });
  expect([translation.defectCount, integer.filled, transformed.filled]).toEqual([count, count, count]);
  return [translation.pixels, integer.image.data, transformed.image.data] as const;
}

function errors(input: ReturnType<typeof makeContentAwareFillFixture>, output: Uint8ClampedArray) {
  let rgb = 0;
  let alpha = 0;
  let outsideChanges = 0;
  expect(output.byteLength).toBe(input.clean.byteLength);
  for (let i = 0; i < input.defect.length; i++) {
    for (let channel = 0; channel < 4; channel++) {
      const offset = 4 * i + channel;
      const error = Math.abs(output[offset]! - input.clean[offset]!);
      if (!input.defect[i]) outsideChanges += Number(error !== 0);
      else if (channel === 3) alpha += error;
      else rgb += error;
    }
  }
  return { rgb: rgb / (3 * input.count), alpha: alpha / input.count, outsideChanges };
}

describe('PEWORK-1378 Content-Aware Fill reference corpus', () => {
  it.each(contentAwareFillCorpus)('keeps the known pixels of $name and reports reconstruction error', (fixture) => {
    const input = makeContentAwareFillFixture(fixture);
    const original = input.image.data.slice();
    for (const seed of seeds) {
      const metrics = outputs(input, seed).map((output) => errors(input, output));
      const [translationReference, cafTranslation, cafTransforms] = metrics;
      expect(translationReference).toMatchObject({ rgb: 0, alpha: 0 });
      expect(cafTranslation!.rgb).toBeLessThanOrEqual(1);
      expect(cafTranslation!.alpha).toBeLessThanOrEqual(1);
      expect(cafTransforms!.rgb).toBeLessThanOrEqual(12);
      expect(cafTransforms!.alpha).toBeLessThanOrEqual(3);
      expect(metrics.map((metric) => metric.outsideChanges)).toEqual([0, 0, 0]);
    }
    expect(input.image.data).toEqual(original);
  });

  it('does not use the masked-out RGBA values as a source', () => {
    const fixture = contentAwareFillCorpus[0]!;
    const first = outputs(makeContentAwareFillFixture(fixture), 7);
    const second = outputs(makeContentAwareFillFixture(fixture, [1, 200, 3, 244]), 7);
    for (const [index, bytes] of first.entries()) expect(bytes).toEqual(second[index]);
  });

  it('keeps the fill invariant when only excluded donor pixels change', () => {
    const fixture = contentAwareFillCorpus[0]!;
    const original = makeContentAwareFillFixture(fixture);
    const altered = makeContentAwareFillFixture(fixture);
    for (const [i, excluded] of altered.excluded.entries()) {
      if (excluded) altered.image.data.set([255, 0, 255, 255], i * 4);
    }
    expect(altered.image.data).not.toEqual(original.image.data);

    const maskBytes = (output: Uint8ClampedArray) =>
      output.filter((_, offset) => original.defect[Math.floor(offset / 4)] !== 0);
    expect(outputs(altered, 7).map(maskBytes)).toEqual(outputs(original, 7).map(maskBytes));
  });

  it('reports an empty donor area instead of inventing a fill', () => {
    const { image, defect } = makeContentAwareFillFixture(contentAwareFillCorpus[0]!);
    const exclude = new Uint8Array(defect.length).fill(1);
    expect(synthesize({ image, defect, excluded: exclude, seed: 7 })).toMatchObject({
      kind: 'unsupported',
      reason: 'no-source',
    });
    try {
      fillContentAware(image, defect, { exclude, seed: 7 });
      throw new Error('Expected the generalized reference to refuse the donor mask');
    } catch (error) {
      expect(error).toBeInstanceOf(CafError);
      expect(error).toMatchObject({ code: 'empty-sampling-area' });
    }
  });
});
