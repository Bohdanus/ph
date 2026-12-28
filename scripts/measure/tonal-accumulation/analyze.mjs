// Turns saved result images into numbers and says which accumulation model they support.
//   node scripts/measure/tonal-accumulation/analyze.mjs <results> [--compare <other-results>] [--out report.json]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildFixture } from './fixtures.mjs';
import { expandCases } from './protocol.mjs';

export const REQUIRED_META = [
  'application',
  'version',
  'os',
  'colourProfile',
  'bitDepth',
  'brushTip',
  'inputDevice',
  'exportMethod',
  'recordedBy',
  'recordedAt',
];
/** Half a level of a probe window's mean can move on rounding alone. */
export const QUANTISATION = 1;

const rgbAt = (image, x, y) => {
  const at = (y * image.width + x) * image.channels;
  return image.channels < 3
    ? [image.data[at], image.data[at], image.data[at]]
    : [image.data[at], image.data[at + 1], image.data[at + 2]];
};

/** Mean absolute channel change over a 5x5 window, in 8-bit levels. */
export function effectAt(before, after, [x, y]) {
  if (before.width !== after.width || before.height !== after.height)
    throw new Error(`result is ${after.width}x${after.height}, the fixture is ${before.width}x${before.height}`);
  let total = 0;
  for (let row = y - 2; row <= y + 2; row += 1)
    for (let column = x - 2; column <= x + 2; column += 1) {
      const original = rgbAt(before, column, row);
      const changed = rgbAt(after, column, row);
      for (let channel = 0; channel < 3; channel += 1) total += Math.abs(changed[channel] - original[channel]);
    }
  return total / 75;
}

/**
 * `runs` maps a case id to the images saved for it. Returns each measured case with its mean effect per
 * probe and the spread between repeats, which is the uncertainty every comparison has to beat.
 */
export function measure(runs, cases = expandCases()) {
  const fixtures = new Map();
  const measured = {};
  for (const item of cases) {
    const images = runs.get(item.id) ?? [];
    if (images.length === 0) continue;
    if (!fixtures.has(item.fixture)) fixtures.set(item.fixture, buildFixture(item.fixture));
    const readings = images.map((image) =>
      item.probes.map((probe) => effectAt(fixtures.get(item.fixture), image, probe))
    );
    measured[item.id] = {
      repeats: images.length,
      effect: item.probes.map((_, index) => readings.reduce((sum, r) => sum + r[index], 0) / readings.length),
      spread: Math.max(
        ...item.probes.map((_, index) => {
          const values = readings.map((r) => r[index]);
          return Math.max(...values) - Math.min(...values);
        })
      ),
    };
  }
  return measured;
}

const MODEL_CASES = ['hold-0.1s', 'hold-2s', 'pass-1', 'pass-1-fast', 'pass-1-slow', 'pass-3-quick'];

/**
 * Whether `a` deposited more than `b`, or `less`. `undecided` means the two readings repeat too badly to show an
 * increase of half a pass, so their difference says nothing either way: it must never be read as "no accumulation".
 */
const exceeds = (a, b, onePass) => {
  const tolerance = QUANTISATION + a.spread + b.spread;
  if (a.repeats < 2 || b.repeats < 2) return 'undecided';
  if (a.value - b.value > tolerance) return 'yes';
  if (b.value - a.value > tolerance) return 'less';
  return tolerance < onePass / 2 ? 'no' : 'undecided';
};

const either = (first, second) => {
  if (first === 'less' || second === 'less') return 'less';
  if (first === 'yes' || second === 'yes') return 'yes';
  return first === 'no' && second === 'no' ? 'no' : 'undecided';
};

/**
 * Time-driven: a longer hold, or a slower pass over the same path, deposits more.
 * Distance-driven: three passes in the time of one deposit more. Neither: coverage only.
 */
export function classify(measured, group) {
  const read = (name, probe = 0) => {
    const item = measured[`${group}.${name}`];
    return item && { value: item.effect[probe], spread: item.spread, repeats: item.repeats };
  };
  const missing = MODEL_CASES.filter((name) => !read(name));
  if (missing.length > 0) return { model: 'inconclusive', reason: `not measured: ${missing.join(', ')}` };

  const onePass = read('pass-1').value;
  if (!(onePass > QUANTISATION + read('pass-1').spread))
    return { model: 'inconclusive', reason: 'one pass changed nothing that its repeats agree on' };

  const time = either(
    exceeds(read('hold-2s'), read('hold-0.1s'), onePass),
    exceeds(read('pass-1-slow'), read('pass-1-fast'), onePass)
  );
  const distance = exceeds(read('pass-3-quick'), read('pass-1'), onePass);
  const warnings = [];
  if (read('strokes-3') && exceeds(read('strokes-3'), read('pass-1'), onePass) === 'no')
    warnings.push('three separate strokes did not add to one: check that each was released');
  const crossing = read('crossing')
    ? { selfCrossingAdds: exceeds(read('crossing', 0), read('crossing', 1), onePass) }
    : {};
  const names = { 'yes yes': 'combined', 'yes no': 'time', 'no yes': 'distance', 'no no': 'coverage' };
  const model = names[`${time} ${distance}`] ?? 'inconclusive';

  // No model deposits less for holding longer or passing more often: such a result is a fault in the recording.
  const reason = [time, distance].includes('less')
    ? 'a longer or repeated gesture deposited less than its control: check the recording'
    : 'repeats differ too much to decide, or a case has no repeat';
  return {
    model,
    time,
    distance,
    ...(model === 'inconclusive' ? { reason } : {}),
    ...crossing,
    warnings,
  };
}

/** The single pass a case is scaled by: its own group's, or for a variant the same tool's without airbrush. */
const referenceOf = (item) =>
  item.group === 'variant' ? `${item.tool}${item.mode ? `-${item.mode}` : ''}.pass-1` : `${item.group}.pass-1`;

/**
 * Cases whose deposit, as a multiple of the same application's single pass, differs between the two, and cases
 * where that cannot be told. Scaling keeps the two tone curves out of it: this compares accumulation, not how
 * strong one pass is. The repeats of the single pass count against the multiple too, and a case is left out as
 * the same only when both multiples are known to within half a pass.
 */
export function compare(left, right, cases = expandCases()) {
  const scaled = (measured, id, reference) => {
    const item = measured[id];
    const base = measured[reference];
    if (!item || !base || !(base.effect[0] > QUANTISATION + base.spread)) return null;
    const noise = QUANTISATION + item.spread;
    const baseNoise = QUANTISATION + base.spread;
    return {
      repeated: item.repeats > 1 && base.repeats > 1,
      values: item.effect.map((value) => value / base.effect[0]),
      ranges: item.effect.map((value) => [
        Math.max(0, value - noise) / (base.effect[0] + baseNoise),
        // The single pass is above its own noise by the check above, but may be by very little.
        (value + noise) / Math.max(base.effect[0] - baseNoise, Number.EPSILON),
      ]),
    };
  };
  return cases.flatMap((item) => {
    if (!left[item.id] && !right[item.id]) return [];
    const a = scaled(left, item.id, referenceOf(item));
    const b = scaled(right, item.id, referenceOf(item));
    // Measured by one side only, or one side's single pass is too weak to scale by.
    if (!a || !b) return [{ id: item.id, verdict: 'undecided' }];
    const difference = Math.max(...a.values.map((value, index) => Math.abs(value - b.values[index])));
    const apart = a.ranges.some(([low, high], index) => low > b.ranges[index][1] || high < b.ranges[index][0]);
    // A range one pass wide is a multiple known to within half a pass either way.
    const narrow = [...a.ranges, ...b.ranges].every(([low, high]) => high - low <= 1);
    const repeated = a.repeated && b.repeated;
    if (repeated && apart) return [{ id: item.id, verdict: 'differs', difference }];
    return repeated && narrow ? [] : [{ id: item.id, verdict: 'undecided', difference }];
  });
}

export function checkMeta(meta) {
  const absent = REQUIRED_META.filter((key) => !meta?.[key]);
  if (absent.length > 0) throw new Error(`meta.json lacks ${absent.join(', ')}`);
  return meta;
}

/** One PNG as 8-bit levels. A 16-bit file keeps its extra precision as fractions of a level. */
export async function readImage(file) {
  const { default: sharp } = await import('sharp');
  const { depth, channels } = await sharp(file).metadata();
  const wide = depth === 'ushort';
  // Without naming a 16-bit colourspace the pipeline narrows to 8 bits before the raw read.
  const source = wide ? sharp(file).toColourspace(channels < 3 ? 'grey16' : 'rgb16') : sharp(file);
  const { data, info } = await source.raw({ depth: wide ? 'ushort' : 'uchar' }).toBuffer({ resolveWithObject: true });
  const values = wide
    ? Float64Array.from(new Uint16Array(data.buffer, data.byteOffset, data.length / 2), (value) => value / 257)
    : data;
  return { width: info.width, height: info.height, channels: info.channels, data: values };
}

/** Reads `<case id>.r<repeat>.png` files and `meta.json` from a results directory. */
async function load(directory) {
  const meta = checkMeta(JSON.parse(readFileSync(path.join(directory, 'meta.json'), 'utf8')));
  const runs = new Map();
  const known = new Set(expandCases().map((item) => item.id));
  for (const file of readdirSync(directory).filter((name) => name.endsWith('.png'))) {
    const id = /^(.*)\.r\d+\.png$/.exec(file)?.[1];
    if (!id || !known.has(id)) throw new Error(`${file} is not named <case id>.r<repeat>.png`);
    const image = await readImage(path.join(directory, file));
    runs.set(id, [...(runs.get(id) ?? []), image]);
  }
  return { meta, measured: measure(runs) };
}

export function report({ meta, measured }) {
  const groups = [...new Set(expandCases().map((item) => item.group))].filter((group) => group !== 'variant');
  return {
    meta,
    models: Object.fromEntries(groups.map((group) => [group, classify(measured, group)])),
    cases: measured,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const at = args.indexOf(name);
    return at < 0 ? undefined : args.splice(at, 2)[1];
  };
  const other = option('--compare');
  const out = option('--out');
  if (!args[0]) throw new Error('usage: analyze.mjs <results> [--compare <results>] [--out report.json]');
  const first = await load(args[0]);
  const result = report(first);
  if (other) result.differences = compare(first.measured, (await load(other)).measured);
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
}
