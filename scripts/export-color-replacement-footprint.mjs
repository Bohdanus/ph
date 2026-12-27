import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

import {
  footprintFixturePixels,
  footprintFixtures,
  footprintSize,
} from '../src/tools/__tests__/color-replacement.footprint-fixtures.ts';

const [destination, ...extra] = process.argv.slice(2);
if (!destination || extra.length > 0) {
  console.error('Usage: node scripts/export-color-replacement-footprint.mjs <output-directory>');
  process.exitCode = 1;
} else {
  await mkdir(destination, { recursive: true });
  for (const name of Object.keys(footprintFixtures)) {
    const file = join(destination, `${name}.png`);
    const pixels = Buffer.from(footprintFixturePixels(name));
    await sharp(pixels, { raw: { ...footprintSize, channels: 4 } })
      .png()
      .toFile(file);
    const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (info.width !== footprintSize.width || info.height !== footprintSize.height || !data.equals(pixels)) {
      throw new Error(`Fixture PNG round trip changed the pixels in ${file}`);
    }
  }
}
