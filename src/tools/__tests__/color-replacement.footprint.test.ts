import { afterEach, describe, expect, it, vi } from 'vitest';

import { bitmapFrom, stubPixelOffscreenCanvas, type PixelCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import type { ColorReplacementToolArgs } from '../colorReplacement.ts';
import { findToolProcessor } from '../toolProcessors.ts';

import { footprintBlue, footprintFixturePixels, footprintSize } from './color-replacement.footprint-fixtures.ts';

const { width, height } = footprintSize;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Color Replacement recorded footprint', () => {
  it.each([
    { fixture: 'uniform', limits: 'contiguous', lineWidth: 1, expectedCount: 256 },
    { fixture: 'uniform', limits: 'discontinuous', lineWidth: 1, expectedCount: 1 },
    { fixture: 'islands', limits: 'contiguous', lineWidth: 3, expectedCount: 113 },
    { fixture: 'islands', limits: 'discontinuous', lineWidth: 3, expectedCount: 16 },
  ] as const)('pins $fixture with $limits at radius $lineWidth', ({ fixture, limits, lineWidth, expectedCount }) => {
    stubPixelOffscreenCanvas();
    const before = footprintFixturePixels(fixture);
    const bitmap = bitmapFrom({ ...footprintSize, data: before, colorSpace: 'srgb' });
    const [r, g, b, a] = footprintBlue;
    const args = {
      toolName: 'color-replacement',
      alpha: 1,
      color: '#ff0000',
      tolerance: 0,
      smoothness: 0,
      sampling: 'current-layer',
      sampleColor: { r, g, b, a },
      points: [{ x: 6.5, y: 8.5 }],
      limits,
      lineWidth,
    } satisfies ColorReplacementToolArgs;
    // The historical stroke omits mode. Invoke the registered raster processor with the recorded args.
    const processor = findToolProcessor('color-replacement')!;
    const [output] = processor.imageProcessor({ size: footprintSize, bitmap })(args as ToolArgs);
    const after = (output as unknown as PixelCanvas).ctx.getImageData(0, 0, width, height).data;

    const center = (8 * width + 6) * 4;
    expect([...after.subarray(center, center + 4)]).toEqual([234, 0, 0, 255]);

    const changed: string[] = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 4;
        expect(after[offset + 3]).toBe(before[offset + 3]);
        if (before.subarray(offset, offset + 3).some((value, channel) => value !== after[offset + channel])) {
          changed.push(`${x},${y}`);
        }
      }
    }
    const expected: string[] = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const included =
          fixture === 'uniform'
            ? limits === 'contiguous' || (x === 6 && y === 8)
            : (x === 8 && y === 8) || (limits === 'contiguous' ? x <= 6 : x >= 4 && x <= 6 && y >= 6 && y <= 10);
        if (included) expected.push(`${x},${y}`);
      }
    }
    expect(changed).toHaveLength(expectedCount);
    expect(changed).toEqual(expected);
  });
});
