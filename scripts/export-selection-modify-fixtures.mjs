/** PEWORK-1358 capture inputs and deliberately small mathematical controls. */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import sharp from 'sharp';

import { isEntryPoint } from './lib/entrypoint.mjs';

export const maskSize = 16;

function mask(sample) {
  return Uint8Array.from({ length: maskSize ** 2 }, (_, index) =>
    sample(index % maskSize, Math.floor(index / maskSize))
  );
}

export function selectionInputs() {
  const square = (x, y) => x >= 2 && x <= 13 && y >= 2 && y <= 13;
  return {
    square: mask((x, y) => (square(x, y) ? 255 : 0)),
    point: mask((x, y) => (x === 8 && y === 8 ? 255 : 0)),
    diagonal: mask((x, y) => (x === y && x >= 4 && x <= 10 ? 255 : 0)),
    hole: mask((x, y) => (square(x, y) && !(x >= 7 && x <= 8 && y >= 7 && y <= 8) ? 255 : 0)),
    ramp: mask((x, y) => (y === 8 ? ([0, 1, 64, 127, 128, 192, 254, 255][x - 4] ?? 0) : 0)),
    plateau: mask((x, y) => (square(x, y) ? (x <= 5 ? 64 : x <= 9 ? 128 : 255) : 0)),
    edge: mask((x, y) => (x <= 3 && y >= 4 && y <= 11 ? 255 : 0)),
  };
}

const distance = {
  square: (x, y) => Math.max(Math.abs(x), Math.abs(y)),
  diamond: (x, y) => Math.abs(x) + Math.abs(y),
  disk: (x, y) => Math.hypot(x, y),
};

// Compare max/min on alpha bytes directly. Keep each boundary policy explicit so a
// native observation can distinguish them. This is only a reference for 16 × 16 masks.
export function referenceExtrema(input, { radius, shape, operation, edge = 'zero' }) {
  if (
    input.length !== maskSize ** 2 ||
    ![1, 2, 5].includes(radius) ||
    !Object.hasOwn(distance, shape) ||
    !['expand', 'contract'].includes(operation) ||
    !['zero', 'clamp'].includes(edge)
  )
    throw new RangeError('Unsupported reference mask case');
  const offsets = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (distance[shape](dx, dy) <= radius) offsets.push([dx, dy]);
    }
  }
  const combine = operation === 'expand' ? Math.max : Math.min;
  const bound = (x) => Math.min(maskSize - 1, Math.max(0, x));
  return mask((x, y) => {
    let value = operation === 'expand' ? 0 : 255;
    for (const [dx, dy] of offsets) {
      const px = x + dx;
      const py = y + dy;
      const outside = px !== bound(px) || py !== bound(py);
      value = combine(value, outside && edge === 'zero' ? 0 : input[bound(py) * maskSize + bound(px)]);
    }
    return value;
  });
}

export async function encodeSelectionMask(data) {
  if (data.length !== maskSize ** 2) throw new RangeError('Expected a 16 × 16 alpha mask');
  return sharp(data, { raw: { width: maskSize, height: maskSize, channels: 1 } })
    .toColourspace('b-w')
    .png()
    .toBuffer();
}

async function exportFixtures(directory) {
  await mkdir(directory);
  const controlDirectory = join(directory, 'controls');
  await mkdir(controlDirectory);
  const inputs = selectionInputs();
  const records = [];
  const save = async (file, data, reference) => {
    await writeFile(join(directory, file), await encodeSelectionMask(data), { flag: 'wx' });
    records.push({ file, sha256: createHash('sha256').update(data).digest('hex'), ...(reference && { reference }) });
  };

  for (const [name, data] of Object.entries(inputs)) await save(name + '.png', data);
  for (const shape of Object.keys(distance)) {
    for (const radius of [1, 2, 5]) {
      const options = { operation: 'expand', shape, radius };
      await save(`controls/point-${shape}-r${radius}.png`, referenceExtrema(inputs.point, options), {
        source: 'point',
        ...options,
      });
    }
  }
  for (const edge of ['zero', 'clamp']) {
    const options = { operation: 'contract', shape: 'square', radius: 1, edge };
    await save(`controls/edge-contract-${edge}.png`, referenceExtrema(inputs.edge, options), {
      source: 'edge',
      ...options,
    });
  }
  await writeFile(
    join(directory, 'manifest.json'),
    JSON.stringify({ width: maskSize, height: maskSize, records }, null, 2) + '\n',
    {
      flag: 'wx',
    }
  );
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !args[0])
    throw new Error('Use node scripts/export-selection-modify-fixtures.mjs NEW_DIRECTORY');
  await exportFixtures(args[0]);
}
