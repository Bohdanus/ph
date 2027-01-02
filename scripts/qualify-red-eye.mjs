// PEWORK-1371. Local raster baselines and lossless inputs for independent desktop capture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { correctRedEyePixels, redEyeSearchRegion } from '../src/tools/redEye.ts';

const output = process.argv[2];
if (process.argv.length > 3) throw new Error('Usage: node scripts/qualify-red-eye.mjs [new-directory]');
if (output) await mkdir(output);

const sizes = [
  { width: 1000, height: 1000, radii: [5, 18, 30], counts: [79, 1007, 1809] },
  { width: 4000, height: 3000, radii: [15, 53, 90], counts: [707, 1809, 1809] },
];
const settings = [0, 50, 100];
const pupil = [200, 80, 40, 255];
const skin = [180, 130, 120, 255];
const tint = [255, 223, 215, 255];
const white = [255, 255, 255, 255];
const neutral = [72, 76, 80, 255];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Geometric oracle independent of the processor's seed search and flood fill.
// The second pupil is disconnected. The lower-right patch touches only diagonally.
function sample(x, y) {
  if ((x - 52) ** 2 + y ** 2 <= 9 ** 2) return pupil;
  if (x >= -27 && x <= -25 && Math.abs(y) <= 1) return skin;
  if (x >= 25 && x <= 27 && y >= 1 && y <= 3) return pupil;
  if (x * x + y * y > 24 ** 2) return neutral;
  if (x === 0 && y === -2) return white;
  if (x === 0 && y === 2) return tint;
  if (x === -2 && y === 0) return [200, 80, 40, 0];
  if (x === 2 && y === 0) return [200, 80, 40, 128];
  return pupil;
}

function fixture(width, height, point, control) {
  const data = Buffer.alloc(width * height * 4, Buffer.from(neutral));
  if (!control) {
    for (let y = -24; y <= 24; y++) {
      for (let x = -27; x <= 61; x++) {
        data.set(sample(x, y), 4 * ((point.y + y) * width + point.x + x));
      }
    }
  }
  return data;
}

function expected(input, width, point, radius, darken, legacy) {
  const bytes = Buffer.from(input);
  const scale = (v) => (darken === 0 ? v : darken === 50 ? Math.ceil(v / 2) : 0);
  let count = 0;
  for (let y = -24; y <= 24; y++) {
    for (let x = -27; x <= 27; x++) {
      if (x * x + y * y > radius * radius) continue;
      const i = 4 * ((point.y + y) * width + point.x + x);
      if (!input[i + 3] || input[i] === neutral[0] || input[i + 1] === 255) continue;
      // Exact channel endpoints for this finite palette, including the half-byte ties.
      const g = input[i + 1];
      const b = input[i + 2];
      bytes.set([legacy ? g : scale(g), scale(g), scale(b)], i);
      count++;
    }
  }
  return { bytes, count };
}

async function encode(input, width, height, name) {
  const png = await sharp(input, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [width, height, 4]);
  assert.ok(data.equals(input), 'PNG round trip changed source bytes');
  if (output) await writeFile(join(output, name), png, { flag: 'wx' });
  return { pngSha256: sha(png), rgbaSha256: sha(input) };
}

const manifest = { nativeMeasured: false, inputs: [], results: [] };
for (const { width, height, radii, counts } of sizes) {
  const point = { x: width / 2, y: height / 2 };
  for (const control of [false, true]) {
    const name = `${control ? 'neutral' : 'pupils'}-${width}x${height}.png`;
    const input = fixture(width, height, point, control);
    const hashes = await encode(input, width, height, name);
    manifest.inputs.push({ name, width, height, point, ...hashes });
    for (const [index, size] of settings.entries()) {
      const radius = radii[index];
      const side = 2 * radius + 1;
      assert.deepEqual(redEyeSearchRegion({ width, height }, point, size), {
        x: point.x - radius,
        y: point.y - radius,
        width: side,
        height: side,
      });
      for (const darken of settings) {
        for (const algorithm of [undefined, 2]) {
          const label = { name, size, darken, algorithm: algorithm ?? 'legacy' };
          const data = new Uint8ClampedArray(input);
          const actual = correctRedEyePixels({ data, width, height }, point, size, darken, algorithm);
          const { bytes, count } = expected(input, width, point, radius, darken, algorithm === undefined);
          assert.equal(count, control ? 0 : counts[index]);
          assert.deepEqual(actual, { status: control ? 'unchanged' : 'changed', pixelsChanged: count });
          assert.ok(bytes.equals(Buffer.from(data.buffer)), JSON.stringify(label));
          manifest.results.push({ ...label, radius, ...actual, rgbaSha256: sha(data) });
        }
      }
    }
  }
}
assert.equal(manifest.results.length, 72);
if (output) await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log(`Verified ${manifest.inputs.length} PNGs and ${manifest.results.length} local raster cases.`);
