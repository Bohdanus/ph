import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  checkMeta,
  classify,
  compare,
  effectAt,
  measure,
  readImage,
  REQUIRED_META,
} from '../measure/tonal-accumulation/analyze.mjs';
import { buildFixture, FIXTURE_NAMES } from '../measure/tonal-accumulation/fixtures.mjs';
import { expandCases, protocol } from '../measure/tonal-accumulation/protocol.mjs';

const cases = expandCases();

/** A result image for `item` that moved every probe window by `levels[probe]`. */
const painted = (item, levels) => {
  const fixture = buildFixture(item.fixture);
  const data = fixture.data.slice();
  item.probes.forEach(([x, y], index) => {
    for (let row = y - 2; row <= y + 2; row += 1)
      for (let column = x - 2; column <= x + 2; column += 1) {
        const at = (row * fixture.width + column) * fixture.channels;
        for (let channel = 0; channel < 3; channel += 1) data[at + channel] += levels[index] ?? levels[0];
      }
  });
  return { ...fixture, data };
};

/** Invented tools, one per accumulation model, so the classifier is checked against known answers. */
const MODELS = {
  coverage: (gesture) => (gesture.type === 'strokes' ? 3 : 1) * 8,
  distance: (gesture) => (gesture.passes ?? gesture.count ?? 1) * 8,
  time: (gesture) => Math.round((gesture.seconds * (gesture.count ?? 1) + 0.2) * 12),
  combined: (gesture) => (gesture.passes ?? gesture.count ?? 1) * 6 + Math.round(gesture.seconds * 12),
};

const run = (deposit, repeats = 2) =>
  measure(
    new Map(
      cases
        .filter((item) => item.group === 'dodge')
        .map((item) => [item.id, Array.from({ length: repeats }, () => painted(item, [deposit(item.gesture)]))])
    )
  );

describe('PEWORK-165 tonal accumulation measurement', () => {
  it.each(Object.entries(MODELS))('recognises a %s model', (name, deposit) => {
    expect(classify(run(deposit), 'dodge')).toMatchObject({ model: name, warnings: [] });
  });

  it('will not decide from a single repeat or a missing case', () => {
    expect(classify(run(MODELS.coverage, 1), 'dodge').model).toBe('inconclusive');
    expect(classify(run(MODELS.coverage), 'burn')).toMatchObject({ model: 'inconclusive' });
  });

  it('never reads a noisy comparison as no accumulation', () => {
    const noisy = run(MODELS.coverage);
    noisy['dodge.pass-3-quick'].spread = 6;

    expect(classify(noisy, 'dodge')).toMatchObject({ model: 'inconclusive', distance: 'undecided', time: 'no' });
  });

  it('still reports an increase that clears the noise of its own two cases', () => {
    const noisy = run(MODELS.distance);
    noisy['dodge.hold-2s'].spread = 40;

    expect(classify(noisy, 'dodge')).toMatchObject({ model: 'inconclusive', distance: 'yes', time: 'undecided' });
  });

  it('does not judge a self-crossing from one repeat', () => {
    const measured = run(MODELS.coverage);
    measured['dodge.crossing'].repeats = 1;

    expect(classify(measured, 'dodge')).toMatchObject({ model: 'coverage', selfCrossingAdds: 'undecided' });
  });

  it('compares how two applications accumulate, not how strong one pass is', () => {
    // Passes strong enough for three of them to be told apart from two and a half.
    const scaled = (model, strength) => run((gesture) => strength * model(gesture));

    expect(compare(scaled(MODELS.coverage, 2), scaled(MODELS.coverage, 3))).toEqual([]);
    const found = compare(scaled(MODELS.coverage, 2), scaled(MODELS.distance, 2));
    expect(found).toContainEqual(expect.objectContaining({ id: 'dodge.pass-3-quick', verdict: 'differs' }));
    expect(found.map((item) => item.id)).not.toContain('dodge.pass-1');
  });

  it('calls no comparison the same or different from a single repeat', () => {
    const found = compare(run(MODELS.coverage), run(MODELS.distance, 1));

    expect(found.length).toBeGreaterThan(0);
    expect([...new Set(found.map((item) => item.verdict))]).toEqual(['undecided']);
  });

  it('lists a case it cannot scale or that one side did not measure, never leaving it out as the same', () => {
    const weak = run(MODELS.coverage);
    weak['dodge.pass-1'].effect = [0.8, 0.8];
    const partial = run(MODELS.coverage);
    delete partial['dodge.hold-2s'];

    expect(compare(run(MODELS.distance), weak)).toContainEqual({ id: 'dodge.pass-3-quick', verdict: 'undecided' });
    expect(compare(run(MODELS.coverage), partial)).toContainEqual({ id: 'dodge.hold-2s', verdict: 'undecided' });
  });

  it('counts the spread of the single pass against every multiple of it', () => {
    const shaky = run(MODELS.coverage);
    shaky['dodge.pass-1'].spread = 6;

    const found = compare(run(MODELS.distance), shaky);
    expect(found).toContainEqual(expect.objectContaining({ id: 'dodge.pass-3-quick', verdict: 'undecided' }));
  });

  it('does not read a longer gesture that deposited less as no accumulation', () => {
    const measured = run(MODELS.coverage);
    for (const name of ['hold-2s', 'pass-1-slow', 'pass-3-quick']) measured[`dodge.${name}`].effect = [1, 1];
    for (const name of ['hold-0.1s', 'pass-1', 'pass-1-fast']) measured[`dodge.${name}`].effect = [20, 20];

    const result = classify(measured, 'dodge');
    expect(result).toMatchObject({ model: 'inconclusive', time: 'less', distance: 'less' });
    expect(result.reason).toMatch(/deposited less/);
  });

  it('measures the change from the fixture and refuses an image of another size', () => {
    const [item] = cases;
    const fixture = buildFixture(item.fixture);

    expect(effectAt(fixture, painted(item, [9]), item.probes[0])).toBe(9);
    expect(() => effectAt(fixture, { ...fixture, width: 1 }, item.probes[0])).toThrow(/the fixture is 800x600/);
  });

  it('keeps its fixtures byte for byte, so results recorded earlier stay comparable', () => {
    const digests = FIXTURE_NAMES.map((name) => createHash('sha256').update(buildFixture(name).data).digest('hex'));

    expect(digests.map((digest) => digest.slice(0, 16))).toMatchSnapshot();
  });

  it('expands to uniquely named cases whose probes lie inside the image', () => {
    const { width, height } = protocol.size;

    expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length);
    expect(cases).toHaveLength(4 * 2 * 10 + protocol.variants.length);
    for (const item of cases)
      for (const [x, y] of item.probes) expect(x > 2 && y > 2 && x < width - 3 && y < height - 3).toBe(true);
  });

  it('reads a 16-bit result on the same scale as an 8-bit one', async () => {
    const { default: sharp } = await import('sharp');
    const { width, height, data } = buildFixture('gray');
    const source = sharp(Buffer.from(data), { raw: { width, height, channels: 1 } });
    const image = await readImage(await source.toColourspace('grey16').png().toBuffer());

    expect(effectAt(buildFixture('gray'), image, [400, 37])).toBe(0);
    expect(effectAt(buildFixture('gray'), image, [400, 562])).toBe(0);
  });

  it('requires the recording conditions', () => {
    const meta = Object.fromEntries(REQUIRED_META.map((key) => [key, 'x']));

    expect(checkMeta(meta)).toBe(meta);
    expect(() => checkMeta({ ...meta, version: '' })).toThrow(/version/);
  });
});
