import { describe, expect, it } from 'vitest';

import { createCommittedRasterSelection, createSelectionAlphaMask } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { capturePaintSelectionSnapshot, rebasePaintSelectionSnapshot } from '../draw.ts';

describe('committed raster selection replay', () => {
  it.each(['magic-wand', 'quick-selection'] as const)(
    'keeps %s bits after the producer buffer is reused',
    (sourceTool) => {
      const producer = Uint8Array.from([1, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 1]);
      const bounds = { x: 0, y: 0, width: 5, height: 3 };
      const maskA = encodeRasterSelectionMask(producer, 5, 3, bounds)!;
      const pos = { x: 7, y: 9, width: 5, height: 3 };
      const committedA = createCommittedRasterSelection({ id: 'a', pos, rasterMask: maskA, sourceTool })!;
      const capturedA = capturePaintSelectionSnapshot(committedA);
      const originalBits = producer.slice();

      producer.fill(0);
      producer[1] = 1;
      producer[12] = 1;
      const maskB = encodeRasterSelectionMask(producer, 5, 3, bounds)!;
      const committedB = createCommittedRasterSelection({ id: 'b', pos, rasterMask: maskB, sourceTool })!;
      const capturedB = capturePaintSelectionSnapshot(committedB);
      maskA.data = maskB.data;

      const origin = { x: 4, y: 5 };
      const size = { width: 10, height: 8 };
      const expected = (bits: Uint8Array) => {
        const alpha = new Uint8Array(size.width * size.height);
        for (let y = 0; y < 3; y++) {
          for (let x = 0; x < 5; x++) alpha[(y + 4) * size.width + x + 3] = bits[y * 5 + x] * 255;
        }
        return alpha;
      };
      const replay = (snapshot: ReturnType<typeof capturePaintSelectionSnapshot>) => {
        const local = rebasePaintSelectionSnapshot(snapshot, origin);
        return createSelectionAlphaMask(local, size, local);
      };
      expect(committedA.rasterMask?.data).toBe(capturedA.rasterMask?.data);
      expect(replay(capturedA)).toEqual(expected(originalBits));
      expect(replay(capturedB)).toEqual(expected(producer));
      expect(capturedA.rasterMask?.data).not.toBe(capturedB.rasterMask?.data);
    }
  );
});
