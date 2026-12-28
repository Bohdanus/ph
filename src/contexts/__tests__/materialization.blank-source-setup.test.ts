import { afterEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { resolveLayerSourceBitmap } from '../materialization.ts';
import { layerOf, requestOn } from './materialization-scratch.harness.ts';

const size = { width: 7, height: 5 };
const layer = layerOf('blank', { kind: 'blank', color: '#123456', opacity: 0.5, size }, size);

function resolveBlank() {
  return resolveLayerSourceBitmap(layer, requestOn(new AssetRegistry()));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('blank materialization source setup', () => {
  it('drains an offscreen canvas with a missing 2D context and leaves a retry live', async () => {
    const canvases = installTrackedCanvas({ nullContextAt: 1 });
    const unrelated = new OffscreenCanvas(2, 3);

    await expect(resolveBlank()).rejects.toThrow('A 2D canvas context is required for materialization');

    expect(zeroings(canvases[1]!)).toBe('1w/1h');
    expect(canvases[1]).toMatchObject({ width: 0, height: 0 });
    expect(unrelated).toMatchObject({ width: 2, height: 3 });

    const result = await resolveBlank();
    expect(result).toMatchObject({ size, borrowed: false });
    expect(result.bitmap).toBe(canvases[2]);
    expect(result.bitmap).toMatchObject(size);
    expect(Array.from(canvases[2]!.ctx.pixels.slice(-4))).toEqual([18, 52, 86, 128]);
    expect(zeroings(canvases[2]!)).toBe('0w/0h');
  });

  it.each(['getContext', 'fillStyle', 'globalAlpha', 'fillRect'] as const)(
    'drains the new canvas and preserves the thrown value from %s',
    async (operation) => {
      const canvases = installTrackedCanvas();
      const primary = Symbol(operation);
      const getContext = TrackedCanvas.prototype.getContext;
      const fail = () => {
        throw primary;
      };
      vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementation(function (this: TrackedCanvas) {
        if (operation === 'getContext') return fail();
        const context = getContext.call(this);
        if (operation === 'fillRect') {
          vi.spyOn(context, 'fillRect').mockImplementation(fail);
        } else {
          Object.defineProperty(context, operation, { configurable: true, set: fail });
        }
        return context;
      });

      await expect(resolveBlank()).rejects.toBe(primary);

      expect(zeroings(canvases[0]!)).toBe('1w/1h');
      expect(canvases[0]).toMatchObject({ width: 0, height: 0 });
    }
  );

  it.each(['width', 'height'] as const)(
    'drains the HTML fallback when assigning its initial %s throws, even if resetting that axis also throws',
    async (axis) => {
      vi.stubGlobal('OffscreenCanvas', undefined);
      const canvas = new TrackedCanvas(300, 150);
      vi.spyOn(document, 'createElement').mockReturnValueOnce(canvas as unknown as HTMLCanvasElement);
      const getContext = vi.spyOn(canvas, 'getContext');
      const primary = new Error('initial size refused');
      const setAxis = vi.spyOn(canvas, axis, 'set').mockImplementation((value) => {
        if (value !== 0) throw primary;
        throw new Error('reset refused');
      });

      await expect(resolveBlank()).rejects.toBe(primary);

      expect(setAxis.mock.calls).toEqual([[size[axis]], [0]]);
      const other = axis === 'width' ? 'height' : 'width';
      expect(canvas[other]).toBe(0);
      expect(getContext).not.toHaveBeenCalled();
    }
  );
});
