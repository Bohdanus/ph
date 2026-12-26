/**
 * The bounds a tool is staged with and the presentation bounds the Move gesture records at press are the same box.
 *
 * Why it matters: since PEWORK-1450 a live selected-pixel move grows the layer from the staged bounds
 * (`stageProcessorInput(...).bounds`), while the gesture records `processorPresentationBounds(layer)` as the move's
 * `layerBounds` and a replay of an unchanged timeline reads that record. An unchanged timeline must therefore
 * give the same answer live and in replay. If the two ever disagree for a layer with retained affine or filter
 * operations, a replay would grow the layer from a different origin than the live edit did.
 *
 * Seeded random layers: integer and fractional positions and sizes, zero to two retained operations (rotation, scale,
 * skew, blur), some switched off. The test also checks that the run reached what it claims to: layers whose retained
 * operations really change the bounds, so the comparison is not between two copies of the untouched layer box.
 *
 * Kills (found by review): a staged-bounds computation that applies the retained operations differently from the
 * presentation bounds (for example one that ignores a disabled-operation flag, or only the layer's own position).
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '../../__tests__/fixtures/pathPixelCanvas.ts';
import type { BitmapSource } from '../general-types.ts';
import type { Layer } from '../layer-types.ts';
import { createAffineLayerOperation, createLayerOperation } from '../layer-utils.ts';
import {
  processorPresentationBounds,
  retainedPresentationOperations,
  stageProcessorInput,
} from '../presentation-evaluator.ts';

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeEach(stubPathPixelCanvas);
afterEach(() => vi.unstubAllGlobals());

describe('staged bounds and processor presentation bounds', () => {
  it('are the same box on seeded random layers with retained affine and filter operations', () => {
    const r = rng(12345);
    let withOps = 0;
    let boundsChangedByOps = 0;
    let compared = 0;
    const differing: unknown[] = [];
    for (let i = 0; i < 400; i++) {
      const fractional = r() < 0.5;
      const size = () => 3 + Math.floor(r() * 20) + (fractional ? Math.round(r() * 4) / 4 : 0);
      const place = () => (r() < 0.5 ? -1 : 1) * (fractional ? Math.round(r() * 400) / 8 : Math.floor(r() * 50));
      const width = size();
      const height = size();
      const x = place();
      const y = place();
      const operations: Layer['operations'][number][] = [];
      const count = Math.floor(r() * 3);
      for (let k = 0; k < count; k++) {
        if (r() < 0.7) {
          const angle = r() * Math.PI * 2;
          const sx = 0.5 + r() * 1.5;
          const sy = 0.5 + r() * 1.5;
          const skew = r() < 0.3 ? (r() - 0.5) * 0.6 : 0;
          operations.push(
            createAffineLayerOperation({
              a: Math.cos(angle) * sx,
              b: Math.sin(angle) * sx,
              c: -Math.sin(angle) * sy + skew,
              d: Math.cos(angle) * sy,
              e: (r() - 0.5) * 30,
              f: (r() - 0.5) * 30,
            }) as Layer['operations'][number]
          );
        } else {
          operations.push(
            createLayerOperation({
              toolName: 'blur',
              radius: 2,
              kind: 'gaussian',
            } as never) as Layer['operations'][number]
          );
        }
      }
      if (r() < 0.2 && operations.length)
        operations[0] = { ...operations[0], enabled: false } as Layer['operations'][number];
      const bitmap = new PathPixelCanvas(Math.ceil(width), Math.ceil(height)) as unknown as BitmapSource;
      const layer = {
        id: 'l',
        name: 'l',
        isBedrock: false,
        tmpCanvas: null,
        bitmap,
        visible: true,
        opacity: 1,
        locked: false,
        blendMode: 'source-over',
        order: 0,
        pos: { x, y, width, height },
        presentationBounds: null,
        operations,
      } as unknown as Layer;
      const presentation = processorPresentationBounds(layer);
      const staged = stageProcessorInput(layer, bitmap).bounds;
      compared++;
      if (retainedPresentationOperations(layer).length) withOps++;
      if (
        presentation.x !== x ||
        presentation.y !== y ||
        presentation.width !== width ||
        presentation.height !== height
      ) {
        boundsChangedByOps++;
      }
      if (
        staged.x !== presentation.x ||
        staged.y !== presentation.y ||
        staged.width !== presentation.width ||
        staged.height !== presentation.height
      ) {
        differing.push({ pos: layer.pos, presentation, staged });
      }
    }
    expect(compared).toBe(400);
    expect(withOps).toBeGreaterThan(100);
    expect(boundsChangedByOps).toBeGreaterThan(50);
    expect(differing.slice(0, 3)).toEqual([]);
  });
});
