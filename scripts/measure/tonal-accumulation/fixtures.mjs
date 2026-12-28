// Deterministic input images for the Dodge, Burn and Sponge measurement: eight flat horizontal stripes.
//   node scripts/measure/tonal-accumulation/fixtures.mjs <output-directory>
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { protocol, STRIPE_HEIGHT } from './protocol.mjs';

const COLOURS = [
  [40, 40, 40],
  [128, 128, 128],
  [215, 215, 215],
  [190, 60, 60],
  [60, 150, 70],
  [60, 90, 190],
  [190, 140, 115],
  [200, 200, 60],
];
const GRAYS = [16, 48, 80, 112, 144, 176, 208, 240];

export const FIXTURE_NAMES = ['colour', 'gray', 'alpha'];

export function buildFixture(name) {
  const { width, height } = protocol.size;
  const channels = name === 'gray' ? 1 : 4;
  const data = new Uint8Array(width * height * channels);
  if (!FIXTURE_NAMES.includes(name)) throw new Error(`unknown fixture ${name}`);
  for (let y = 0; y < height; y += 1) {
    const stripe = Math.min(7, Math.floor(y / STRIPE_HEIGHT));
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * channels;
      if (name === 'gray') data[at] = GRAYS[stripe];
      // The alpha fixture is opaque on the left, half transparent in the middle and empty at the right edge.
      else data.set([...COLOURS[stripe], name !== 'alpha' || x < 400 ? 255 : x < 700 ? 128 : 0], at);
    }
  }
  return { width, height, channels, data };
}

async function writeFixtures(directory) {
  const { default: sharp } = await import('sharp');
  mkdirSync(directory, { recursive: true });
  for (const name of FIXTURE_NAMES) {
    const { width, height, channels, data } = buildFixture(name);
    const image = sharp(Buffer.from(data), { raw: { width, height, channels } });
    await (name === 'gray' ? image.toColourspace('b-w') : image.withIccProfile('srgb'))
      .png()
      .toFile(path.join(directory, `${name}.png`));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('usage: fixtures.mjs <output-directory>');
  await writeFixtures(process.argv[2]);
}
