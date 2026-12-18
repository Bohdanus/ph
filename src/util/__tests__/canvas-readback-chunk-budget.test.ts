import { describe, expect, it, vi } from 'vitest';
import { makeMockCanvas } from '@/__tests__/canvas-mock.ts';
import { readCanvasImageDataAtLogicalSize } from '../canvas-image-data.ts';

const READBACK_PIXEL_BUDGET = 1_048_576;

function expectPixelsToMatchOracle(actual: Uint8ClampedArray, expected: Uint8ClampedArray): void {
  expect(actual.byteLength).toBe(expected.byteLength);
  let firstMismatch = -1;
  for (let index = 0; index < actual.length; index += 1) {
    if (actual[index] !== expected[index]) {
      firstMismatch = index;
      break;
    }
  }
  expect(firstMismatch).toBe(-1);
}

function makeImageData(width: number, height: number): ImageData {
  return {
    data: new Uint8ClampedArray(width * height * 4),
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

function writeSourcePixel(data: Uint8ClampedArray, offset: number, x: number, y: number): void {
  data[offset] = (x * 29 + y * 17) & 255;
  data[offset + 1] = (x * 7 + y * 31) & 255;
  data[offset + 2] = (x + y * 13) & 255;
  data[offset + 3] = (x + y) % 2 === 0 ? 255 : 96;
}

function makeRecordingCanvas(backingWidth: number, backingHeight: number, ratio?: number) {
  const createImageData = vi.fn((width: number, height: number) => makeImageData(width, height));
  const getImageData = vi.fn((x: number, y: number, width: number, height: number) => {
    const imageData = makeImageData(width, height);
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const offset = (row * width + column) * 4;
        writeSourcePixel(imageData.data, offset, x + column, y + row);
      }
    }
    return imageData;
  });
  const canvas = makeMockCanvas(backingWidth, backingHeight, {
    createImageData: createImageData as unknown as CanvasRenderingContext2D['createImageData'],
    getImageData,
  });
  if (ratio !== undefined) {
    canvas.getAttribute = vi.fn((name: string) =>
      name === 'data-hidpi-ratio' ? String(ratio) : null
    ) as unknown as HTMLCanvasElement['getAttribute'];
  }
  return { canvas, createImageData, getImageData };
}

function centerOracle(
  logicalWidth: number,
  logicalHeight: number,
  backingWidth: number,
  backingHeight: number,
  scaleX: number,
  scaleY: number
): Uint8ClampedArray {
  const expected = new Uint8ClampedArray(logicalWidth * logicalHeight * 4);
  for (let y = 0; y < logicalHeight; y += 1) {
    const sourceY = Math.min(backingHeight - 1, Math.floor((y + 0.5) * scaleY));
    for (let x = 0; x < logicalWidth; x += 1) {
      const sourceX = Math.min(backingWidth - 1, Math.floor((x + 0.5) * scaleX));
      const offset = (y * logicalWidth + x) * 4;
      writeSourcePixel(expected, offset, sourceX, sourceY);
    }
  }
  return expected;
}

describe('logical canvas readback chunk budget', () => {
  it('proves the old row-count formula overflows the second 1.1x chunk', () => {
    const logicalHeight = 1906;
    const backingWidth = 1000;
    const scaleY = 1.1;
    const rowsPerChunk = Math.floor(READBACK_PIXEL_BUDGET / (backingWidth * scaleY));
    const logicalTop = rowsPerChunk;
    const logicalBottom = Math.min(logicalHeight, logicalTop + rowsPerChunk);
    const firstSourceY = Math.floor((logicalTop + 0.5) * scaleY);
    const lastSourceY = Math.floor((logicalBottom - 0.5) * scaleY);

    expect(rowsPerChunk).toBe(953);
    expect(backingWidth * (lastSourceY - firstSourceY + 1)).toBeGreaterThan(READBACK_PIXEL_BUDGET);
  });

  it('bounds every inclusive source-row read at fractional DPR 1.1 and preserves center samples', () => {
    const logicalWidth = 909;
    const logicalHeight = 1906;
    const backingWidth = 1000;
    const backingHeight = Math.round(logicalHeight * 1.1);
    const { canvas, getImageData } = makeRecordingCanvas(backingWidth, backingHeight, 1.1);

    const imageData = readCanvasImageDataAtLogicalSize(canvas, {
      width: logicalWidth,
      height: logicalHeight,
    });

    expect(imageData).not.toBeNull();
    const calls = getImageData.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.find(([, , readWidth, readHeight]) => readWidth * readHeight > READBACK_PIXEL_BUDGET)).toBeUndefined();
    expect(calls.at(-1)?.[3]).toBe(1);
    expectPixelsToMatchOracle(
      imageData!.data,
      centerOracle(logicalWidth, logicalHeight, backingWidth, backingHeight, 1.1, 1.1)
    );
    expect(new Set([imageData!.data[3], imageData!.data[7]])).toEqual(new Set([96, 255]));
  });

  it.each([
    { label: 'rounded 1.5x backing', width: 3, height: 3, ratio: 1.5 },
    { label: 'sub-1x backing', width: 8, height: 8, ratio: 0.75 },
  ])('matches an independent pixel-center oracle for $label', ({ width, height, ratio }) => {
    const backingWidth = Math.round(width * ratio);
    const backingHeight = Math.round(height * ratio);
    const { canvas } = makeRecordingCanvas(backingWidth, backingHeight, ratio);

    const imageData = readCanvasImageDataAtLogicalSize(canvas, { width, height });

    expect(imageData?.data).toEqual(centerOracle(width, height, backingWidth, backingHeight, ratio, ratio));
  });

  it.each([
    { label: '4x4 at 0.3 (a 1x1 backing store)', width: 4, height: 4, ratio: 0.3 },
    { label: '5x5 at 0.25 (a 1x1 backing store)', width: 5, height: 5, ratio: 0.25 },
  ])(
    'clamps every sampled index into a backing store smaller than the logical size: $label',
    ({ width, height, ratio }) => {
      const backingWidth = Math.round(width * ratio);
      const backingHeight = Math.round(height * ratio);
      const { canvas, getImageData } = makeRecordingCanvas(backingWidth, backingHeight, ratio);

      const imageData = readCanvasImageDataAtLogicalSize(canvas, { width, height });

      expect(imageData).not.toBeNull();
      for (const [x, y, readWidth, readHeight] of getImageData.mock.calls) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(x + readWidth).toBeLessThanOrEqual(backingWidth);
        expect(y + readHeight).toBeLessThanOrEqual(backingHeight);
      }
      expectPixelsToMatchOracle(
        imageData!.data,
        centerOracle(width, height, backingWidth, backingHeight, ratio, ratio)
      );
    }
  );

  it('budgets rows by the VERTICAL scale when the horizontal and vertical scales differ (undeclared ratio)', () => {
    // Backing 1000x2200 for a 1000x1000 logical canvas: scaleX 1, scaleY 2.2. Using scaleX for the row search would
    // pick a chunk 2.2 times too tall.
    const { canvas, getImageData } = makeRecordingCanvas(1000, 2200);

    const imageData = readCanvasImageDataAtLogicalSize(canvas, { width: 1000, height: 1000 });

    expect(imageData).not.toBeNull();
    expect(getImageData.mock.calls.length).toBeGreaterThan(1);
    expect(
      getImageData.mock.calls.find(([, , readWidth, readHeight]) => readWidth * readHeight > READBACK_PIXEL_BUDGET)
    ).toBeUndefined();
    expectPixelsToMatchOracle(imageData!.data, centerOracle(1000, 1000, 1000, 2200, 1, 2.2));
  });

  it('budgets columns by the HORIZONTAL scale when the scales differ (undeclared ratio)', () => {
    // Backing 3,000,000x1 for a 2x1 logical canvas: scaleX 1.5 million, scaleY 1. Using scaleY for the column search
    // would read both samples in one 1.5-million-column call.
    const { canvas, getImageData } = makeRecordingCanvas(3_000_000, 1);

    const imageData = readCanvasImageDataAtLogicalSize(canvas, { width: 2, height: 1 });

    expect(imageData).not.toBeNull();
    expect(
      getImageData.mock.calls.every(([, , readWidth, readHeight]) => readWidth * readHeight <= READBACK_PIXEL_BUDGET)
    ).toBe(true);
    expectPixelsToMatchOracle(imageData!.data, centerOracle(2, 1, 3_000_000, 1, 1_500_000, 1));
  });

  it('tiles a sampled backing row wider than the budget and preserves every center sample', () => {
    const logicalWidth = 2;
    const logicalHeight = 1;
    const ratio = 1_500_000;
    const backingWidth = Math.round(logicalWidth * ratio);
    const backingHeight = Math.round(logicalHeight * ratio);
    const { canvas, getImageData } = makeRecordingCanvas(backingWidth, backingHeight, ratio);
    const firstSampleX = Math.floor(0.5 * ratio);
    const lastSampleX = Math.floor(1.5 * ratio);

    expect(lastSampleX - firstSampleX + 1).toBeGreaterThan(READBACK_PIXEL_BUDGET);

    const imageData = readCanvasImageDataAtLogicalSize(canvas, {
      width: logicalWidth,
      height: logicalHeight,
    });

    expect(imageData).not.toBeNull();
    const calls = getImageData.mock.calls;
    expect(calls.map(([x, , readWidth]) => [x, readWidth])).toEqual([
      [firstSampleX, 1],
      [lastSampleX, 1],
    ]);
    expect(calls.every(([, , readWidth, readHeight]) => readWidth * readHeight <= READBACK_PIXEL_BUDGET)).toBe(true);
    expectPixelsToMatchOracle(
      imageData!.data,
      centerOracle(logicalWidth, logicalHeight, backingWidth, backingHeight, ratio, ratio)
    );
  });

  it('preserves the direct 1x readback without an extra image allocation', () => {
    const source = makeImageData(3, 2);
    const createImageData = vi.fn();
    const getImageData = vi.fn(() => source);
    const canvas = makeMockCanvas(3, 2, {
      createImageData,
      getImageData,
    });

    const imageData = readCanvasImageDataAtLogicalSize(canvas, { width: 3, height: 2 });

    expect(imageData).toBe(source);
    expect(getImageData).toHaveBeenCalledOnce();
    expect(createImageData).not.toHaveBeenCalled();
  });
});
