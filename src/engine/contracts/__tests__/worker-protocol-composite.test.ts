import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import {
  MAX_COMPOSITE_LAYERS,
  MAX_COMPOSITE_PIXELS,
  MAX_COMPOSITE_SIDE,
  MAX_COMPOSITE_TILE_SIDE,
  MAX_TILE_ID_LENGTH,
  MAX_TILE_STORE_BYTES,
  MIN_TILE_STORE_BYTES,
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
  output: { pixels: true, present: false },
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
  output: { pixels: true, present: false },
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
  // 6 added the 'operation-limit' error code, which a version 5 parser rejects and drops.
  it('speaks protocol version 6', () => {
    expect(WORKER_PROTOCOL_VERSION).toBe(6);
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
    const first = parsed.spec.tiles[0];
    const content = 'content' in first ? first.content : null;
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
  presented: false,
  stats: {
    tilesWithContent: 1,
    tilesReferenced: 2,
    gpu: { uploaded: 1, reused: 2, evicted: 0 },
    canvas: null,
    tileStore: { budgetBytes: 4096, bytes: 2048, entries: 2, evictions: 1 },
  },
};
const cpuStats = { ...frame.stats, gpu: null };

describe('composite response parsing', () => {
  it('accepts frames, stale and refused replies', () => {
    expect(parseWorkerResponse(frame)).toEqual(frame);
    expect(parseWorkerResponse({ ...frame, path: 'cpu', deviceGeneration: 0, stats: cpuStats })).toMatchObject({
      path: 'cpu',
    });
    expect(parseWorkerResponse({ ...frame, stats: cpuStats })).toMatchObject({ stats: { gpu: null } });
    const stale = { ...ID, type: 'stale', operationId: 'c1', revision: 3, newerRevision: 4 };
    expect(parseWorkerResponse(stale)).toEqual(stale);
    const refused = {
      ...ID,
      type: 'refused',
      operationId: 'c1',
      revision: 3,
      reason: 'nonresident',
      tile: { tx: 1, ty: 0 },
      unknownTiles: [],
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
    ['a CPU frame with a device generation', { ...frame, path: 'cpu', deviceGeneration: 2, stats: cpuStats }],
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
      { ...ID, type: 'refused', operationId: 'c', revision: 3, reason: 'busy', tile: null, unknownTiles: [] },
    ],
    [
      'a nonresident refusal without a tile',
      { ...ID, type: 'refused', operationId: 'c', revision: 3, reason: 'nonresident', tile: null, unknownTiles: [] },
    ],
    [
      'an atlas-full refusal that names a tile',
      {
        ...ID,
        type: 'refused',
        operationId: 'c',
        revision: 3,
        reason: 'atlas-full',
        tile: { tx: 0, ty: 0 },
        unknownTiles: [],
      },
    ],
    [
      'a refusal naming a negative tile',
      {
        ...ID,
        type: 'refused',
        operationId: 'c',
        revision: 3,
        reason: 'nonresident',
        tile: { tx: -1, ty: 0 },
        unknownTiles: [],
      },
    ],
  ])('rejects %s', (_name, value) => {
    expect(() => parseWorkerResponse(value)).toThrow(WorkerProtocolError);
  });
});

describe('composite tile identity (protocol version 3)', () => {
  const upload = (tx: number, ty: number, tileId: string | number, tileVersion: number) => ({
    tx,
    ty,
    content: tile(tx, ty),
    tileId,
    tileVersion,
  });
  const ref = (tx: number, ty: number, tileId: string | number, tileVersion: number) => ({
    tx,
    ty,
    tileId,
    tileVersion,
  });

  it('accepts uploads, references and plain tiles together, keeping ids and versions', () => {
    const tiles = [
      upload(0, 0, 'layer-a/0,0', 4),
      ref(1, 0, 17, 0),
      { tx: 2, ty: 0, content: tile(2, 0) },
      { tx: 0, ty: 1, content: 'empty' },
      ref(2, 1, 'x'.repeat(MAX_TILE_ID_LENGTH), Number.MAX_SAFE_INTEGER),
    ];
    const parsed = parseWorkerRequest(withTiles(tiles));
    if (parsed.type !== 'composite' || parsed.spec.mode !== 'translate') throw new Error('unexpected parse');
    expect(parsed.spec.tiles).toEqual(tiles);
    // A reference stays a reference: no content appears.
    expect('content' in parsed.spec.tiles[1]).toBe(false);
  });

  it('accepts one id used on several layers: content once, references elsewhere, in either order', () => {
    const value = {
      ...normal,
      spec: {
        mode: 'normal',
        layers: [
          { opacity: 1, tiles: [ref(0, 0, 'shared', 2)] },
          { opacity: 0.5, tiles: [upload(0, 0, 'shared', 2)] },
          { opacity: 0.5, tiles: [ref(0, 0, 'shared', 2)] },
        ],
      },
    };
    expect(parseWorkerRequest(value)).toEqual(value);
  });

  it('rewraps a foreign-realm upload as a local array over the same buffer', () => {
    const foreign = runInNewContext('new Float32Array(16).fill(0.5)') as Float32Array;
    const parsed = parseWorkerRequest(withTiles([{ tx: 0, ty: 0, content: foreign, tileId: 'a', tileVersion: 1 }]));
    if (parsed.type !== 'composite' || parsed.spec.mode !== 'translate') throw new Error('unexpected parse');
    const t = parsed.spec.tiles[0];
    const content = 'content' in t ? t.content : null;
    expect(content instanceof Float32Array && content.buffer === foreign.buffer).toBe(true);
  });

  it.each([
    ['an empty string id', [ref(0, 0, '', 1)]],
    ['an over-long string id', [ref(0, 0, 'x'.repeat(MAX_TILE_ID_LENGTH + 1), 1)]],
    ['a negative numeric id', [ref(0, 0, -1, 1)]],
    ['a fractional numeric id', [ref(0, 0, 1.5, 1)]],
    ['an unsafe numeric id', [ref(0, 0, 2 ** 53, 1)]],
    ['an object id', [{ tx: 0, ty: 0, tileId: { id: 1 }, tileVersion: 1 }]],
    ['an id without a version', [{ tx: 0, ty: 0, tileId: 'a' }]],
    ['a version without an id', [{ tx: 0, ty: 0, tileVersion: 1 }]],
    ['an upload without an id', [{ tx: 0, ty: 0, content: tile(0, 0), tileVersion: 1 }]],
    ['a negative version', [ref(0, 0, 'a', -1)]],
    ['a fractional version', [ref(0, 0, 'a', 0.5)]],
    ['a string version', [{ tx: 0, ty: 0, tileId: 'a', tileVersion: '1' }]],
    ['an identified empty tile', [{ tx: 0, ty: 0, content: 'empty', tileId: 'a', tileVersion: 1 }]],
    ['an identified nonresident tile', [{ tx: 0, ty: 0, content: 'nonresident', tileId: 'a', tileVersion: 1 }]],
    ['one id with two versions', [upload(0, 0, 'a', 1), ref(1, 0, 'a', 2)]],
    ['content for one id given twice', [upload(0, 0, 'a', 1), { ...upload(2, 0, 'a', 1), content: tile(0, 0) }]],
    ['an upload of the wrong size', [{ ...upload(2, 1, 'a', 1), content: tile(0, 0) }]],
    ['an upload with a non-finite sample', [{ ...upload(0, 0, 'a', 1), content: tile(0, 0, Number.NaN) }]],
    ['a reference listed twice at one tile', [ref(0, 0, 'a', 1), ref(0, 0, 'b', 1)]],
  ])('rejects %s', (_name, tiles) => {
    expect(() => parseWorkerRequest(withTiles(tiles))).toThrow(WorkerProtocolError);
  });

  it('rejects one id with two versions across layers', () => {
    const value = {
      ...normal,
      spec: {
        mode: 'normal',
        layers: [
          { opacity: 1, tiles: [upload(0, 0, 9, 1)] },
          { opacity: 1, tiles: [ref(0, 0, 9, 2)] },
        ],
      },
    };
    expect(() => parseWorkerRequest(value)).toThrow(/two versions/);
  });

  const unknownTile = {
    ...ID,
    type: 'refused',
    operationId: 'c1',
    revision: 3,
    reason: 'unknown-tile',
    tile: null,
    unknownTiles: [
      { tx: 1, ty: 0, tileId: 'a', tileVersion: 2 },
      { tx: 0, ty: 1, tileId: 5, tileVersion: 0 },
    ],
  };

  it('accepts an unknown-tile refusal naming its tiles', () => {
    expect(parseWorkerResponse(unknownTile)).toEqual(unknownTile);
  });

  it.each([
    ['an unknown-tile refusal naming nothing', { ...unknownTile, unknownTiles: [] }],
    ['an unknown-tile refusal without the list', { ...unknownTile, unknownTiles: undefined }],
    ['an unknown-tile refusal that names a tile', { ...unknownTile, tile: { tx: 0, ty: 0 } }],
    [
      'an atlas-full refusal listing unknown tiles',
      { ...unknownTile, reason: 'atlas-full', unknownTiles: unknownTile.unknownTiles },
    ],
    ['an unknown tile with a bad id', { ...unknownTile, unknownTiles: [{ tx: 0, ty: 0, tileId: '', tileVersion: 0 }] }],
    ['an unknown tile without a version', { ...unknownTile, unknownTiles: [{ tx: 0, ty: 0, tileId: 'a' }] }],
    ['an unknown tile that is not an object', { ...unknownTile, unknownTiles: ['a'] }],
    ['a frame without stats', { ...frame, stats: undefined }],
    ['a CPU frame with GPU counts', { ...frame, path: 'cpu', deviceGeneration: 0 }],
    [
      'a frame with a negative upload count',
      { ...frame, stats: { ...frame.stats, gpu: { ...frame.stats.gpu, uploaded: -1 } } },
    ],
    ['a frame with GPU counts that are not an object', { ...frame, stats: { ...frame.stats, gpu: 3 } }],
    ['a frame with a fractional reference count', { ...frame, stats: { ...frame.stats, tilesReferenced: 0.5 } }],
  ])('rejects %s', (_name, value) => {
    expect(() => parseWorkerResponse(value)).toThrow(WorkerProtocolError);
  });
});

describe('presenting (protocol version 4)', () => {
  const canvas = { [Symbol.toStringTag]: 'OffscreenCanvas', width: 1, height: 1 };

  it('accepts a composite asking for pixels, a present, or both', () => {
    for (const output of [
      { pixels: true, present: false },
      { pixels: false, present: true },
      { pixels: true, present: true },
    ]) {
      expect(parseWorkerRequest({ ...translate, output })).toMatchObject({ output });
    }
  });

  it.each([
    ['no output', { ...translate, output: undefined }],
    ['an output asking for nothing', { ...translate, output: { pixels: false, present: false } }],
    ['an output with a non-boolean', { ...translate, output: { pixels: 1, present: false } }],
    ['an output without present', { ...translate, output: { pixels: true } }],
    ['an attach without a canvas', { ...ID, type: 'attach-canvas', requestId: 'a', canvas: undefined }],
    ['an attach with a plain object', { ...ID, type: 'attach-canvas', requestId: 'a', canvas: { width: 1 } }],
    ['an attach without a request ID', { ...ID, type: 'attach-canvas', requestId: '', canvas }],
  ])('rejects a request with %s', (_name, value) => {
    expect(() => parseWorkerRequest(value)).toThrow(WorkerProtocolError);
  });

  it('accepts an attach with an OffscreenCanvas, keeping the same object', () => {
    const parsed = parseWorkerRequest({ ...ID, type: 'attach-canvas', requestId: 'a', canvas, extra: 1 });
    expect(parsed).toEqual({ ...ID, type: 'attach-canvas', requestId: 'a', canvas });
    expect(parsed.type === 'attach-canvas' && parsed.canvas).toBe(canvas);
  });

  const canvasStats = { context: 'webgpu', presents: 3, configurations: 1 };
  const presented = { ...frame, pixels: null, presented: true, stats: { ...frame.stats, canvas: canvasStats } };

  it('accepts presented frames with or without pixels, the canvas-attached reply and the new refusal', () => {
    expect(parseWorkerResponse(presented)).toEqual(presented);
    expect(parseWorkerResponse({ ...presented, pixels: new Float32Array(8) })).toMatchObject({ presented: true });
    const cpu = {
      ...presented,
      path: 'cpu',
      deviceGeneration: 0,
      stats: { ...cpuStats, canvas: { ...canvasStats, context: '2d' } },
    };
    expect(parseWorkerResponse(cpu)).toMatchObject({ stats: { canvas: { context: '2d' } } });
    // A canvas that has not taken a context yet, reported on a pixels-only frame.
    const unused = { ...frame, stats: { ...frame.stats, canvas: { context: null, presents: 0, configurations: 0 } } };
    expect(parseWorkerResponse(unused)).toMatchObject({ presented: false });
    const attached = { ...ID, type: 'canvas-attached', requestId: 'a' };
    expect(parseWorkerResponse(attached)).toEqual(attached);
    const refused = {
      ...ID,
      type: 'refused',
      operationId: 'c',
      revision: 1,
      reason: 'present-unavailable',
      tile: null,
      unknownTiles: [],
    };
    expect(parseWorkerResponse(refused)).toEqual(refused);
  });

  it.each([
    ['a frame with neither pixels nor a present', { ...frame, pixels: null }],
    ['a frame without presented', { ...frame, presented: undefined }],
    ['a frame with a non-boolean presented', { ...presented, presented: 1 }],
    ['a presented frame that reports no canvas', { ...presented, stats: { ...frame.stats, canvas: null } }],
    ['a frame without canvas stats', { ...frame, stats: { ...frame.stats, canvas: undefined } }],
    [
      'an unknown canvas context',
      { ...presented, stats: { ...frame.stats, canvas: { ...canvasStats, context: 'gl' } } },
    ],
    ['a negative present count', { ...presented, stats: { ...frame.stats, canvas: { ...canvasStats, presents: -1 } } }],
    ['a canvas-attached reply without a request ID', { ...ID, type: 'canvas-attached', requestId: '' }],
  ])('rejects %s', (_name, value) => {
    expect(() => parseWorkerResponse(value)).toThrow(WorkerProtocolError);
  });
});

describe('the sender skips samples it does not send (slice 8)', () => {
  const bad = () => {
    const t = tile(0, 0);
    t[1] = Number.NaN;
    return t;
  };
  const withIds = (a: Float32Array, b: Float32Array) =>
    withTiles([
      { tx: 0, ty: 0, content: a, tileId: 'a', tileVersion: 1 },
      { tx: 1, ty: 0, content: b, tileId: 'b', tileVersion: 1 },
    ]);

  it('without the option, every sample is scanned: the worker always parses this way', () => {
    expect(() => parseWorkerRequest(withIds(bad(), tile(1, 0)))).toThrow(/tile 0,0: non-finite RGB/);
  });

  it('skips the scan only for the identified content it names, at that version', () => {
    const onlyA = { notSent: (id: string | number) => id === 'a' };
    expect(() => parseWorkerRequest(withIds(bad(), tile(1, 0)), onlyA)).not.toThrow();
    expect(() => parseWorkerRequest(withIds(tile(0, 0), bad()), onlyA)).toThrow(/tile 1,0: non-finite RGB/);
    const otherVersion = { notSent: (id: string | number, version: number) => id === 'a' && version === 2 };
    expect(() => parseWorkerRequest(withIds(bad(), tile(1, 0)), otherVersion)).toThrow(/tile 0,0/);
  });

  it('still checks the shape of skipped content, and always scans anonymous tiles', () => {
    const all = { notSent: () => true };
    expect(() => parseWorkerRequest(withIds(new Float32Array(4), tile(1, 0)), all)).toThrow(/2 x 2 x 4 samples/);
    expect(() => parseWorkerRequest(withTiles([{ tx: 0, ty: 0, content: bad() }]), all)).toThrow(/non-finite RGB/);
  });
});

describe('tile store budget (protocol version 5)', () => {
  const init = { ...ID, type: 'initialize', protocolVersion: 6 };

  it('accepts initialize with or without a budget, from the floor to the ceiling', () => {
    expect(parseWorkerRequest(init)).toEqual(init);
    expect('tileStoreBytes' in parseWorkerRequest(init)).toBe(false);
    for (const tileStoreBytes of [MIN_TILE_STORE_BYTES, 64 * 1024 * 1024, MAX_TILE_STORE_BYTES]) {
      expect(parseWorkerRequest({ ...init, tileStoreBytes })).toEqual({ ...init, tileStoreBytes });
    }
    expect(MIN_TILE_STORE_BYTES).toBe(1024 * 1024);
    expect(MAX_TILE_STORE_BYTES).toBe(2 * 1024 * 1024 * 1024);
  });

  it.each([
    ['below the floor', MIN_TILE_STORE_BYTES - 1],
    ['zero', 0],
    ['above the ceiling', MAX_TILE_STORE_BYTES + 1],
    ['fractional', MIN_TILE_STORE_BYTES + 0.5],
    ['not a number', '1048576'],
    ['null', null],
    ['infinite', Number.POSITIVE_INFINITY],
  ])('rejects a budget %s', (_name, tileStoreBytes) => {
    expect(() => parseWorkerRequest({ ...init, tileStoreBytes })).toThrow(/tileStoreBytes must be an integer/);
  });

  it('requires the tile store in frame stats, as non-negative integers', () => {
    const { tileStore, ...rest } = frame.stats;
    expect(parseWorkerResponse(frame)).toMatchObject({ stats: { tileStore } });
    expect(() => parseWorkerResponse({ ...frame, stats: rest })).toThrow(/tile store stats/);
    for (const field of ['budgetBytes', 'bytes', 'entries', 'evictions']) {
      for (const bad of [-1, 0.5, '1']) {
        const stats = { ...frame.stats, tileStore: { ...tileStore, [field]: bad } };
        expect(() => parseWorkerResponse({ ...frame, stats }), `${field} ${bad}`).toThrow(WorkerProtocolError);
      }
    }
  });
});
