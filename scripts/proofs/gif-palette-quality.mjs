import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

import { createServer } from 'vite';

const root = fileURLToPath(new URL('../..', import.meta.url));
const width = 32;
const height = 32;
const visibleCount = (width * height) / 2;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Browser canvas readback matters because low-alpha RGB can change on a premultiplied surface.
async function readCanvasFixtures() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const fixtures = await page.evaluate(
      ({ width, height, visibleCount }) => {
        const result = {};
        for (const kind of ['flat', 'varied', 'opaque']) {
          const input = new Uint8ClampedArray(width * height * 4);
          for (let pixel = 0; pixel < width * height; pixel += 1) {
            const offset = pixel * 4;
            if (pixel < visibleCount) {
              input.set(
                [
                  (pixel * 73 + 19) & 255,
                  (pixel * 37 + (pixel >> 3) * 29) & 255,
                  (pixel * 131 + (pixel >> 2) * 11) & 255,
                  255,
                ],
                offset
              );
            } else if (kind === 'varied') {
              const n = pixel - visibleCount;
              input.set(
                [(n * 47 + 12) & 255, (n * 89 + (n >> 2) * 13) & 255, (n * 173 + (n >> 1) * 7) & 255, 64],
                offset
              );
            } else {
              input.set([32, 64, 96, kind === 'opaque' ? 255 : 64], offset);
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext('2d');
          if (!context) throw new Error('No 2D context');
          context.putImageData(new ImageData(input, width, height), 0, 0);
          result[kind] = Array.from(context.getImageData(0, 0, width, height).data);
        }
        return result;
      },
      { width, height, visibleCount }
    );
    return { browser: browser.version(), fixtures };
  } finally {
    await browser.close();
  }
}

function canvasReadback(data) {
  return { width, height, getContext: () => ({ getImageData: () => ({ width, height, data }) }) };
}

// This experiment exists only in the proof. Quantise and map the visible pixels together,
// keeping the same 255-color budget and the production transparency threshold.
function visibleOnlyGif(data, codec) {
  const { applyPalette, GIFEncoder, quantize } = codec;
  const visible = [];
  for (let offset = 0; offset < data.length; offset += 4) {
    if (data[offset + 3] > 127) visible.push(...data.subarray(offset, offset + 4));
  }
  assert.ok(visible.length > 0, 'The proof requires visible pixels');
  const compact = new Uint8Array(visible);
  const colors = quantize(compact, 255, { format: 'rgba4444', oneBitAlpha: true });
  const palette = [[0, 0, 0, 0], ...colors];
  const indices = applyPalette(data, palette, 'rgba4444');
  const reassigned = new Int16Array(65536).fill(-1);
  // Match the production reserved-slot correction so only palette training differs.
  for (let pixel = 0; pixel < indices.length; pixel += 1) {
    const offset = pixel * 4;
    if (data[offset + 3] <= 127) {
      indices[pixel] = 0;
    } else if (indices[pixel] === 0) {
      const key =
        ((data[offset] >> 4) << 12) |
        ((data[offset + 1] >> 4) << 8) |
        ((data[offset + 2] >> 4) << 4) |
        (data[offset + 3] >> 4);
      if (reassigned[key] < 0) {
        let best = 1;
        let distance = Infinity;
        for (let candidate = 1; candidate < palette.length; candidate += 1) {
          const color = palette[candidate];
          const next = color.reduce((sum, channel, i) => sum + (channel - data[offset + i]) ** 2, 0);
          if (next < distance) {
            distance = next;
            best = candidate;
          }
        }
        reassigned[key] = best;
      }
      indices[pixel] = reassigned[key];
    }
  }
  const encoder = GIFEncoder();
  encoder.writeFrame(indices, width, height, { palette, transparent: true, transparentIndex: 0 });
  encoder.finish();
  return encoder.bytes();
}

function measure(gif, data, reader, regionPixels = visibleCount) {
  const parsed = reader.parseGif(gif);
  const control = reader.graphicControl(parsed);
  const indices = reader.decodeIndices(reader.imageBlock(parsed));
  assert.equal(indices.length, width * height);
  let absoluteError = 0;
  let maxChannelError = 0;
  let visiblePixels = 0;
  let pixelsWithChannelErrorOver16 = 0;
  let worstPixel = null;
  let transparentMismatch = 0;
  const visibleRgb = [];
  for (let pixel = 0; pixel < indices.length; pixel += 1) {
    const transparent = Boolean(control.packed & 1) && indices[pixel] === control.transparentIndex;
    const expectedTransparent = data[pixel * 4 + 3] <= 127;
    if (transparent !== expectedTransparent) transparentMismatch += 1;
    if (pixel >= regionPixels) continue;
    assert.equal(transparent, false);
    const color = parsed.globalColorTable[indices[pixel]];
    assert.ok(color);
    visibleRgb.push(...color);
    visiblePixels += 1;
    let pixelMaxError = 0;
    for (let channel = 0; channel < 3; channel += 1) {
      const error = Math.abs(color[channel] - data[pixel * 4 + channel]);
      absoluteError += error;
      pixelMaxError = Math.max(pixelMaxError, error);
      if (error > maxChannelError) {
        maxChannelError = error;
        worstPixel = { pixel, input: Array.from(data.subarray(pixel * 4, pixel * 4 + 3)), output: color };
      }
    }
    if (pixelMaxError > 16) pixelsWithChannelErrorOver16 += 1;
  }
  return {
    visibleRgb,
    metrics: {
      visiblePixels,
      meanAbsoluteChannelError: absoluteError / (visiblePixels * 3),
      maxChannelError,
      pixelsWithChannelErrorOver16,
      worstPixel,
      transparentMismatch,
      visibleRgbSha256: digest(Buffer.from(visibleRgb)),
    },
  };
}

const { browser, fixtures } = await readCanvasFixtures();
const pixels = Object.fromEntries(Object.entries(fixtures).map(([key, data]) => [key, new Uint8ClampedArray(data)]));
assert.deepEqual(pixels.flat.subarray(0, visibleCount * 4), pixels.varied.subarray(0, visibleCount * 4));
assert.deepEqual(pixels.flat.subarray(0, visibleCount * 4), pixels.opaque.subarray(0, visibleCount * 4));
for (let pixel = 0; pixel < width * height; pixel += 1) {
  const offset = pixel * 4 + 3;
  assert.equal(pixels.opaque[offset], 255);
  if (pixel < visibleCount) {
    assert.equal(pixels.flat[offset], 255);
    assert.equal(pixels.varied[offset], 255);
  } else {
    assert.equal(pixels.flat[offset], 64);
    assert.equal(pixels.varied[offset], 64);
  }
}
assert.ok(
  new Set(
    Array.from({ length: visibleCount }, (_, i) =>
      pixels.varied.slice((i + visibleCount) * 4, (i + visibleCount) * 4 + 3).join(',')
    )
  ).size > 100
);
assert.ok(
  new Set(
    Array.from({ length: visibleCount }, (_, i) =>
      pixels.flat.slice((i + visibleCount) * 4, (i + visibleCount) * 4 + 3).join(',')
    )
  ).size === 1
);

// Vite's browser build resolves gifenc's ESM entry. Use that entry for SSR too.
const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  resolve: {
    alias: { gifenc: fileURLToPath(new URL('../../node_modules/gifenc/dist/gifenc.esm.js', import.meta.url)) },
  },
  ssr: { noExternal: ['gifenc'] },
  server: { middlewareMode: true },
});
try {
  const codec = await server.ssrLoadModule('gifenc');
  const { encodeGif } = await server.ssrLoadModule('/src/contexts/gif-utils.ts');
  const reader = await server.ssrLoadModule('/src/contexts/__tests__/fixtures/gif-reader.ts');
  const results = {};
  const productionColors = {};
  for (const [kind, data] of Object.entries(pixels)) {
    const blob = await encodeGif(canvasReadback(data));
    const production = measure(new Uint8Array(await blob.arrayBuffer()), data, reader);
    assert.equal(production.metrics.transparentMismatch, 0);
    productionColors[kind] = production.visibleRgb;
    results[kind] = { inputSha256: digest(data), production: production.metrics };
    if (kind === 'opaque') {
      results[kind].wholeImage = measure(
        new Uint8Array(await blob.arrayBuffer()),
        data,
        reader,
        width * height
      ).metrics;
    }
    if (kind !== 'opaque') {
      const experiment = measure(visibleOnlyGif(data, codec), data, reader);
      assert.equal(experiment.metrics.transparentMismatch, 0);
      results[kind].visibleOnlyExperiment = experiment.metrics;
    }
  }
  assert.equal(
    results.flat.visibleOnlyExperiment.visibleRgbSha256,
    results.varied.visibleOnlyExperiment.visibleRgbSha256
  );
  let changedVisiblePixels = 0;
  let largestChannelDifference = 0;
  for (let pixel = 0; pixel < visibleCount; pixel += 1) {
    let changed = false;
    for (let channel = 0; channel < 3; channel += 1) {
      const offset = pixel * 3 + channel;
      const difference = Math.abs(productionColors.flat[offset] - productionColors.varied[offset]);
      if (difference) changed = true;
      largestChannelDifference = Math.max(largestChannelDifference, difference);
    }
    if (changed) changedVisiblePixels += 1;
  }
  console.log(
    JSON.stringify(
      {
        browser,
        dimensions: [width, height],
        visibleCount,
        pairedProductionDifference: { changedVisiblePixels, largestChannelDifference },
        results,
      },
      null,
      2
    )
  );
} finally {
  await server.close();
}
