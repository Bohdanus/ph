import { describe, expect, it } from 'vitest';

import { splitIntoTiles, tileKey, type TileStore } from '../cpu/composite-reference';
import { planTiles, runGpuComposite } from '../webgpu/composite-gpu';

const grid = { width: 10, height: 7, tileSize: 4 }; // 3 x 2 tiles, partial last column and row

function solid(): Map<string, Float32Array> {
  const pixels = new Float32Array(10 * 7 * 4).fill(0.5);
  return splitIntoTiles({ width: 10, height: 7, pixels }, 4);
}

function recordingStore(tiles: Map<string, Float32Array>, nonresident: string[] = []) {
  const asked: string[] = [];
  const store: TileStore = (tx, ty) => {
    asked.push(tileKey(tx, ty));
    return nonresident.includes(tileKey(tx, ty)) ? 'nonresident' : (tiles.get(tileKey(tx, ty)) as Float32Array);
  };
  return { store, asked };
}

/** A device that fails the test if the runner touches it. */
const untouchableDevice = new Proxy(
  {},
  {
    get(_t, prop) {
      throw new Error(`device.${String(prop)} used before a refusal`);
    },
  }
) as GPUDevice;

describe('planTiles', () => {
  it('normal: asks every tile of every visible layer and skips opacity-0 layers', () => {
    const a = recordingStore(solid());
    const b = recordingStore(solid());
    const plan = planTiles(grid, {
      mode: 'normal',
      layers: [
        { store: a.store, opacity: 1 },
        { store: b.store, opacity: 0 },
      ],
    });
    expect(plan.status).toBe('ok');
    expect(a.asked).toHaveLength(6);
    expect(b.asked).toHaveLength(0);
  });

  it.each([
    [0, 0, 6],
    [4, 0, 4], // source columns 0..5 -> tiles x 0 and 1
    [8, 0, 2], // source columns 0..1 -> tile x 0
    [-9, 0, 2], // source columns 9 -> tile x 2
    [0, 3, 3], // source rows 0..3 -> tile row 0: 3 tiles
    [10, 0, 0],
    [3, -6, 2], // source row 6 -> tile row 1; columns 0..6 -> tiles x 0, 1
  ])('translate by (%i, %i) asks only the tiles under the shifted document', (dx, dy, expectedTiles) => {
    const s = recordingStore(solid());
    planTiles(grid, { mode: 'translate', source: s.store, dx, dy });
    // Work the expectation out independently from the texel rectangle.
    const x0 = Math.max(0, -dx);
    const x1 = Math.min(10, 10 - dx);
    const y0 = Math.max(0, -dy);
    const y1 = Math.min(7, 7 - dy);
    const want = new Set<string>();
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) want.add(tileKey(Math.floor(x / 4), Math.floor(y / 4)));
    expect(new Set(s.asked)).toEqual(want);
    expect(want.size).toBe(expectedTiles);
  });
});

describe('runGpuComposite refusals happen before any GPU work', () => {
  it('nonresident tile', async () => {
    const s = recordingStore(solid(), ['1,1']);
    await expect(
      runGpuComposite(
        untouchableDevice,
        grid,
        { mode: 'normal', layers: [{ store: s.store, opacity: 1 }] },
        {
          format: 'rgba16float',
          slicesPerBank: 4,
        }
      )
    ).resolves.toEqual({ status: 'refused', reason: 'nonresident', tile: { tx: 1, ty: 1 } });
  });
});
