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
 * Time-driven: a longer hold, or a slower pass over the same path, deposits more.
 * Distance-driven: three passes in the time of one deposit more. Neither: coverage only.
 */
export function classify(measured, group) {
  const read = (name) => measured[`${group}.${name}`];
  const missing = MODEL_CASES.filter((name) => !read(name));
  if (missing.length > 0) return { model: 'inconclusive', reason: `not measured: ${missing.join(', ')}` };

  const used = MODEL_CASES.map(read);
  const tolerance = QUANTISATION + Math.max(...used.map((item) => item.spread));
  const single = used.filter((item) => item.repeats < 2).length;
  if (single > 0) return { model: 'inconclusive', reason: `${single} cases have no repeat`, tolerance };
  const first = (name) => read(name).effect[0];
  const more = (a, b) => first(a) - first(b) > tolerance;
  if (!(first('pass-1') > tolerance)) return { model: 'inconclusive', reason: 'one pass changed nothing', tolerance };

  const time = more('hold-2s', 'hold-0.1s') || more('pass-1-slow', 'pass-1-fast');
  const distance = more('pass-3-quick', 'pass-1');
  const model = time && distance ? 'combined' : time ? 'time' : distance ? 'distance' : 'coverage';
  const warnings = [];
  if (read('strokes-3') && !more('strokes-3', 'pass-1'))
    warnings.push('three separate strokes did not add to one: check that each was released');
  const crossing = read('crossing');
  return {
    model,
    tolerance,
    ...(crossing ? { selfCrossingAdds: crossing.effect[0] - crossing.effect[1] > tolerance } : {}),
    warnings,
  };
}

/** Cases both sets measured whose effects differ by more than their own repeat spread allows. */
export function compare(left, right) {
  return Object.keys(left)
    .filter((id) => right[id])
    .map((id) => ({
      id,
      difference: Math.max(...left[id].effect.map((value, index) => Math.abs(value - right[id].effect[index]))),
      tolerance: QUANTISATION + left[id].spread + right[id].spread,
    }))
    .filter((item) => item.difference > item.tolerance);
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
