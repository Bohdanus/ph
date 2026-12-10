import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import {
  MAX_COMPOSITE_LAYERS,
  MAX_COMPOSITE_PIXELS,
  MAX_COMPOSITE_SIDE,
  MAX_COMPOSITE_TILE_SIDE,
  parseWorkerRequest,
  parseWorkerResponse,
  WORKER_PROTOCOL_VERSION,
  WorkerProtocolError,
} from '../worker-protocol';

const ID = { sessionId: 's', documentId: 'd', generation: 1 };
// 5 x 3 with 2-texel tiles: 3 x 2 tiles, the last column 1 wide and the last row 1 high.
const grid = { width: 5, height: 3, tileSize: 2 };

function tile(tx: number, ty: number, fill = 0.25): Float32Array {
  const w = Math.min(2, 5 - tx * 2);
  const h = Math.min(2, 3 - ty * 2);
  return new Float32Array(w * h * 4).fill(fill);
}

const translate = {
  ...ID,
  type: 'composite',
  operationId: 'c1',
  revision: 3,
  grid,
  spec: {
    mode: 'translate',
    dx: -1,
    dy: 2,
    tiles: [
      { tx: 0, ty: 0, content: tile(0, 0) },
      { tx: 2, ty: 1, content: tile(2, 1) },
      { tx: 1, ty: 0, content: 'empty' },
      { tx: 1, ty: 1, content: 'nonresident' },
    ],
  },
};

const normal = {
  ...ID,
  type: 'composite',
  operationId: 'c2',
  revision: 0,
  grid,
  spec: {
    mode: 'normal',
    layers: [
      { opacity: 1, tiles: [{ tx: 0, ty: 0, content: tile(0, 0) }] },
      { opacity: 0, tiles: [] },
    ],
  },
};

function withTiles(tiles: unknown[]) {
  return { ...translate, spec: { ...translate.spec, tiles } };
}

function withLayer(layer: unknown) {
  return { ...normal, spec: { mode: 'normal', layers: [layer] } };
}

describe('composite request parsing', () => {
  it('speaks protocol version 2', () => {
    expect(WORKER_PROTOCOL_VERSION).toBe(2);
  });

  it('accepts translate and normal requests and keeps only known fields', () => {
    const parsed = parseWorkerRequest({ ...translate, extra: 1, spec: { ...translate.spec, junk: true } });
    expect(parsed).toEqual(translate);
    expect('extra' in parsed).toBe(false);
    expect(parseWorkerRequest(normal)).toEqual(normal);
  });

  it('rewraps a foreign-realm tile as a local Float32Array over the same buffer, without copying', () => {
    const foreign = runInNewContext('new Float32Array(16).fill(0.5)') as Float32Array;
    expect(foreign instanceof Float32Array).toBe(false);
    const parsed = parseWorkerRequest(withTiles([{ tx: 0, ty: 0, content: foreign }]));
    if (parsed.type !== 'composite' || parsed.spec.mode !== 'translate') throw new Error('unexpected parse');
    const content = parsed.spec.tiles[0].content;
    expect(content instanceof Float32Array).toBe(true);
    expect((content as Float32Array).buffer).toBe(foreign.buffer);
  });

  it.each([
    ['a fractional revision', { ...translate, revision: 1.5 }],
    ['a negative revision', { ...translate, revision: -1 }],
    ['a NaN revision', { ...translate, revision: Number.NaN }],
    ['an unsafe revision', { ...translate, revision: 2 ** 53 }],
    ['a missing revision', { ...translate, revision: undefined }],
    ['a missing grid', { ...translate, grid: null }],
    ['a zero width', { ...translate, grid: { ...grid, width: 0 } }],
    ['a fractional height', { ...translate, grid: { ...grid, height: 2.5 } }],
    ['a side above the limit', { ...translate, grid: { ...grid, width: MAX_COMPOSITE_SIDE + 1 } }],
    [
      'an area above the limit',
      {
        ...translate,
        grid: { width: MAX_COMPOSITE_SIDE, height: MAX_COMPOSITE_PIXELS / MAX_COMPOSITE_SIDE + 1, tileSize: 256 },
      },
    ],
    ['a zero tile size', { ...translate, grid: { ...grid, tileSize: 0 } }],
    ['a tile size above the limit', { ...translate, grid: { ...grid, tileSize: MAX_COMPOSITE_TILE_SIDE + 1 } }],
    ['too many tiles', { ...translate, grid: { width: 300, height: 300, tileSize: 1 } }],
    ['an unknown mode', { ...translate, spec: { ...translate.spec, mode: 'multiply' } }],
    ['a missing spec', { ...translate, spec: undefined }],
    ['a fractional dx', { ...translate, spec: { ...translate.spec, dx: 0.5 } }],
    ['an unsafe dy', { ...translate, spec: { ...translate.spec, dy: 2 ** 53 } }],
    ['an infinite dx', { ...translate, spec: { ...translate.spec, dx: Infinity } }],
    ['a NaN dy', { ...translate, spec: { ...translate.spec, dy: Number.NaN } }],
    ['tiles that are not an array', { ...translate, spec: { ...translate.spec, tiles: {} } }],
    ['a negative tx', withTiles([{ tx: -1, ty: 0, content: 'empty' }])],
    ['a tx past the last column', withTiles([{ tx: 3, ty: 0, content: 'empty' }])],
    ['a ty past the last row', withTiles([{ tx: 0, ty: 2, content: 'empty' }])],
    ['a fractional tx', withTiles([{ tx: 0.5, ty: 0, content: 'empty' }])],
    [
      'a tile listed twice',
      withTiles([
        { tx: 1, ty: 1, content: 'empty' },
        { tx: 1, ty: 1, content: tile(1, 1) },
      ]),
    ],
    ['a full-size payload for a partial edge tile', withTiles([{ tx: 2, ty: 0, content: new Float32Array(16) }])],
    ['a short payload', withTiles([{ tx: 0, ty: 0, content: new Float32Array(12) }])],
    ['a plain array payload', withTiles([{ tx: 0, ty: 0, content: Array.from(tile(0, 0)) }])],
    ['a Float64Array payload', withTiles([{ tx: 0, ty: 0, content: new Float64Array(16) }])],
    ['an unknown content marker', withTiles([{ tx: 0, ty: 0, content: 'transparent' }])],
    ['a non-finite RGB sample', withTiles([{ tx: 0, ty: 0, content: tile(0, 0).fill(Infinity, 4, 5) }])],
    ['an alpha above 1', withTiles([{ tx: 0, ty: 0, content: tile(0, 0).fill(1.5, 7, 8) }])],
    ['a negative alpha', withTiles([{ tx: 0, ty: 0, content: tile(0, 0).fill(-0.1, 3, 4) }])],
    ['a NaN alpha', withTiles([{ tx: 0, ty: 0, content: tile(0, 0).fill(Number.NaN, 3, 4) }])],
    ['no layers', { ...normal, spec: { mode: 'normal', layers: [] } }],
    [
      'too many layers',
      {
        ...normal,
        spec: {
          mode: 'normal',
          layers: Array.from({ length: MAX_COMPOSITE_LAYERS + 1 }, () => ({ opacity: 1, tiles: [] })),
        },
      },
    ],
    ['layers that are not an array', { ...normal, spec: { mode: 'normal', layers: 'all' } }],
    ['a layer that is not an object', withLayer(null)],
    ['an opacity above 1', withLayer({ opacity: 1.01, tiles: [] })],
    ['a negative opacity', withLayer({ opacity: -0.01, tiles: [] })],
    ['a NaN opacity', withLayer({ opacity: Number.NaN, tiles: [] })],
    ['an infinite opacity', withLayer({ opacity: Infinity, tiles: [] })],
    ['a string opacity', withLayer({ opacity: '1', tiles: [] })],
    ['a layer without tiles', withLayer({ opacity: 1 })],
  ])('rejects %s', (_name, value) => {
    expect(() => parseWorkerRequest(value)).toThrow(WorkerProtocolError);
  });

  it('rejects a tile whose buffer was transferred away (detached)', () => {
    const content = tile(0, 0);
    structuredClone(content.buffer, { transfer: [content.buffer] });
    expect(content.length).toBe(0);
    expect(() => parseWorkerRequest(withTiles([{ tx: 0, ty: 0, content }]))).toThrow(/2 x 2 x 4 samples/);
  });
});

const frame = {
  ...ID,
  type: 'frame',
  operationId: 'c1',
  revision: 3,
  path: 'gpu',
  deviceGeneration: 1,
  width: 2,
  height: 1,
  pixels: new Float32Array(8),
};

describe('composite response parsing', () => {
  it('accepts frames, stale and refused replies', () => {
    expect(parseWorkerResponse(frame)).toEqual(frame);
    expect(parseWorkerResponse({ ...frame, path: 'cpu', deviceGeneration: 0 })).toMatchObject({ path: 'cpu' });
    const stale = { ...ID, type: 'stale', operationId: 'c1', revision: 3, newerRevision: 4 };
    expect(parseWorkerResponse(stale)).toEqual(stale);
    const refused = {
      ...ID,
      type: 'refused',
      operationId: 'c1',
      revision: 3,
      reason: 'nonresident',
      tile: { tx: 1, ty: 0 },
    };
    expect(parseWorkerResponse(refused)).toEqual(refused);
    expect(parseWorkerResponse({ ...refused, reason: 'over-budget', tile: null })).toMatchObject({
      reason: 'over-budget',
      tile: null,
    });
    expect(
      parseWorkerResponse({ ...ID, type: 'error', operationId: 'c1', code: 'revision-order', message: 'm' })
    ).toMatchObject({ code: 'revision-order' });
  });

  it('rewraps foreign-realm frame pixels as a local Float32Array', () => {
    const pixels = runInNewContext('new Float32Array(8)') as Float32Array;
    const parsed = parseWorkerResponse({ ...frame, pixels });
    expect(parsed.type === 'frame' && parsed.pixels instanceof Float32Array).toBe(true);
  });

  it.each([
    ['an unknown path', { ...frame, path: 'npu' }],
    ['a GPU frame with device generation 0', { ...frame, deviceGeneration: 0 }],
    ['a CPU frame with a device generation', { ...frame, path: 'cpu', deviceGeneration: 2 }],
    ['a fractional revision', { ...frame, revision: 0.5 }],
    ['a zero width', { ...frame, width: 0, pixels: new Float32Array(0) }],
    ['a short pixel array', { ...frame, pixels: new Float32Array(4) }],
    ['plain array pixels', { ...frame, pixels: [0, 0, 0, 0, 0, 0, 0, 0] }],
    ['a missing operation', { ...frame, operationId: '' }],
    [
      'a stale reply whose newer revision is not newer',
      { ...ID, type: 'stale', operationId: 'c', revision: 3, newerRevision: 3 },
    ],
    [
      'an unknown refusal reason',
      { ...ID, type: 'refused', operationId: 'c', revision: 3, reason: 'busy', tile: null },
    ],
    [
      'a nonresident refusal without a tile',
      { ...ID, type: 'refused', operationId: 'c', revision: 3, reason: 'nonresident', tile: null },
    ],
    [
      'an atlas-full refusal that names a tile',
      { ...ID, type: 'refused', operationId: 'c', revision: 3, reason: 'atlas-full', tile: { tx: 0, ty: 0 } },
    ],
    [
      'a refusal naming a negative tile',
      { ...ID, type: 'refused', operationId: 'c', revision: 3, reason: 'nonresident', tile: { tx: -1, ty: 0 } },
    ],
  ])('rejects %s', (_name, value) => {
    expect(() => parseWorkerResponse(value)).toThrow(WorkerProtocolError);
  });
});
