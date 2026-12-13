/**
 * PEWORK-88 slice 8: the client checks exactly the samples it posts. Uploads and anonymous tiles
 * are still scanned on both sides; content sent as a reference is checked for shape only.
 */
import { describe, expect, it } from 'vitest';

import { premultiply, splitIntoTiles, translateClone, type PremulImage } from '../../backends/cpu/composite-reference';
import {
  type AnonymousTile,
  type CompositeTile,
  type UploadTile,
  type WorkerResponse,
  WORKER_PROTOCOL_VERSION,
  WorkerProtocolError,
} from '../../contracts/worker-protocol';
import { createRenderWorkerCore } from '../render-worker-core';
import { type CompositeInput, type CompositeOutcome, RenderClient, type WorkerLike } from '../render-client';
import { createLoopback } from './loopback';

const W = 7;
const H = 5;
const TS = 3;
const grid = { width: W, height: H, tileSize: TS };
const SID = { sessionId: 's1', documentId: 'd1', generation: 1 };

function image(seed: number): PremulImage {
  const straight = new Float32Array(W * H * 4);
  let s = seed;
  for (let i = 0; i < straight.length; i++) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const r = s / 2147483648;
    straight[i] = i % 4 === 3 ? r : r * 3 - 0.5;
  }
  return { width: W, height: H, pixels: premultiply(straight) };
}

function tilesOf(img: PremulImage): AnonymousTile[] {
  return [...splitIntoTiles(img, TS)].map(([key, content]) => {
    const [tx, ty] = key.split(',').map(Number);
    return { tx, ty, content };
  });
}

function idTiles(img: PremulImage, version: number, prefix: string): UploadTile[] {
  return tilesOf(img).map((t) => ({
    ...t,
    content: t.content as Float32Array,
    tileId: `${prefix}:${t.tx},${t.ty}`,
    tileVersion: version,
  }));
}

const translate = (revision: number, tiles: (AnonymousTile | UploadTile)[], dx = 2, dy = -1): CompositeInput => ({
  revision,
  grid,
  spec: { mode: 'translate', dx, dy, tiles },
});

const source = image(11);

/** Samples that break the colour policy, written into the first pixel of a tile. */
const BAD_SAMPLES: [string, number, number][] = [
  ['a NaN red', 0, Number.NaN],
  ['an infinite blue', 2, Number.POSITIVE_INFINITY],
  ['alpha above 1', 3, 1.5],
  ['negative alpha', 3, -0.25],
  ['a NaN alpha', 3, Number.NaN],
];

function spoiled(content: Float32Array, index: number, value: number): Float32Array {
  const copy = new Float32Array(content);
  copy[index] = value;
  return copy;
}

function scripted() {
  const sent: { message: { type: string; operationId?: string; revision?: number; spec?: unknown } }[] = [];
  const worker: WorkerLike = {
    postMessage: (message) => sent.push({ message }),
    onmessage: null,
    onerror: null,
    terminate() {},
  };
  return { worker, sent, reply: (data: unknown) => worker.onmessage?.({ data }) };
}

async function scriptedReady() {
  const s = scripted();
  const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => s.worker });
  const started = client.start();
  s.reply({ ...SID, type: 'ready', protocolVersion: WORKER_PROTOCOL_VERSION });
  expect(await started).toBe(true);
  const composites = () =>
    s.sent.map((x) => x.message).filter((m) => m.type === 'composite') as unknown as {
      operationId: string;
      revision: number;
      spec: { tiles: CompositeTile[] };
    }[];
  return { ...s, client, composites };
}

function frameOf(outcome: CompositeOutcome) {
  if (outcome.status !== 'frame') throw new Error(`expected a frame, got ${JSON.stringify(outcome)}`);
  const { pixels } = outcome.frame;
  if (!pixels) throw new Error('expected a frame with pixels');
  return { ...outcome.frame, pixels };
}

describe('what the client scans', () => {
  it.each(BAD_SAMPLES)('refuses an anonymous tile with %s before sending', async (_name, index, value) => {
    const { client, composites } = await scriptedReady();
    const tiles = tilesOf(source);
    tiles[0] = { ...tiles[0], content: spoiled(tiles[0].content as Float32Array, index, value) };
    expect(() => client.composite(translate(1, tiles))).toThrow(WorkerProtocolError);
    expect(composites()).toEqual([]);
    expect(client.stats().pending).toBe(0);
  });

  it.each(BAD_SAMPLES)('refuses an upload with %s before sending: a first use, and a new version', async (_n, i, v) => {
    const { client, composites } = await scriptedReady();
    const first = idTiles(source, 1, 'src');
    first[0] = { ...first[0], content: spoiled(first[0].content, i, v) };
    // Refused by the request scan, which names where the tile is used.
    expect(() => client.composite(translate(1, first))).toThrow(WorkerProtocolError);
    expect(() => client.composite(translate(1, first))).toThrow(/^source tile 0,0: .* at sample 0$/);
    expect(composites()).toEqual([]);

    // Posted once at version 1; version 2 of the same id is an upload again, so it is scanned.
    client.composite(translate(1, idTiles(source, 1, 'src')));
    const bumped = idTiles(source, 2, 'src');
    bumped[1] = { ...bumped[1], content: spoiled(bumped[1].content, i, v) };
    expect(() => client.composite(translate(2, bumped))).toThrow(/^source tile 1,0: .* at sample 0$/);
    expect(composites()).toHaveLength(1);
    expect(client.stats().pending).toBe(1);
  });

  it('does not scan content it sends as a reference; the worker renders the upload it validated', async () => {
    // The caller breaks the copy-on-write contract: it changes the content of src@1 after
    // uploading it. This is not detected for a reference, by design: nothing of the new content
    // crosses the boundary, and the worker renders what was uploaded.
    const lb = createLoopback();
    const client = new RenderClient({ sessionId: 's1', documentId: 'd1', createWorker: () => lb });
    const started = client.start();
    await lb.settle();
    expect(await started).toBe(true);
    const tiles = idTiles(source, 1, 'src');
    const first = client.composite(translate(1, tiles));
    await lb.settle();
    expect(frameOf(await first.done).pixels).toEqual(translateClone(source, 2, -1).pixels);

    for (const t of tiles) t.content.fill(Number.NaN);
    let second!: ReturnType<RenderClient['composite']>;
    expect(() => {
      second = client.composite(translate(2, tiles, 1, 1));
    }).not.toThrow();
    await lb.settle();
    const frame = frameOf(await second.done);
    expect(frame.pixels).toEqual(translateClone(source, 1, 1).pixels);
    expect(frame.stats).toMatchObject({ tilesWithContent: 0, tilesReferenced: tiles.length });
    expect(client.tileStats()).toMatchObject({ references: tiles.length });
  });

  it('still checks the shape of content it sends as a reference', async () => {
    const { client, composites } = await scriptedReady();
    const tiles = idTiles(source, 1, 'src');
    client.composite(translate(1, tiles));
    const short = tiles.map((t, n) => (n === 0 ? { ...t, content: t.content.subarray(4) } : t));
    expect(() => client.composite(translate(2, short))).toThrow(/samples/);
    const moved = tiles.map((t, n) => (n === 0 ? { ...t, tx: 9 } : t));
    expect(() => client.composite(translate(2, moved))).toThrow(WorkerProtocolError);
    expect(composites()).toHaveLength(1);
  });

  it('scans content when a resend has to upload it, and ends the composite invalid-request if it is bad', async () => {
    const { client, composites, reply } = await scriptedReady();
    const tiles = idTiles(source, 1, 'src');
    client.composite(translate(1, tiles));
    tiles[0].content[0] = Number.NaN; // the contract is broken after the upload
    const run = client.composite(translate(2, tiles)); // all references: not scanned, not refused
    expect(composites()).toHaveLength(2);
    reply({
      ...SID,
      type: 'refused',
      operationId: run.operationId,
      revision: 2,
      reason: 'unknown-tile',
      tile: null,
      unknownTiles: [{ tx: 0, ty: 0, tileId: 'src:0,0', tileVersion: 1 }],
    });
    // The resend would upload src:0,0, so it is scanned first; nothing is posted.
    expect(composites()).toHaveLength(2);
    expect(await run.done).toEqual({
      status: 'error',
      code: 'invalid-request',
      message: expect.stringMatching(/tile id src:0,0: non-finite RGB/),
    });
    // Only revision 1, never answered by this scripted worker, is still pending.
    expect(client.stats().pending).toBe(1);
  });

  it('a resend whose content is valid is posted with it', async () => {
    const { client, composites, reply } = await scriptedReady();
    const tiles = idTiles(source, 1, 'src');
    client.composite(translate(1, tiles));
    const run = client.composite(translate(2, tiles));
    reply({
      ...SID,
      type: 'refused',
      operationId: run.operationId,
      revision: 2,
      reason: 'unknown-tile',
      tile: null,
      unknownTiles: [{ tx: 0, ty: 0, tileId: 'src:0,0', tileVersion: 1 }],
    });
    const resend = composites().at(-1);
    expect(resend?.revision).toBe(2);
    expect(resend?.spec.tiles.filter((t) => 'content' in t).map((t) => `${t.tx},${t.ty}`)).toEqual(['0,0']);
  });
});

describe('what the worker scans', () => {
  it.each(BAD_SAMPLES)('refuses an upload or an anonymous tile with %s', async (_name, index, value) => {
    const posted: WorkerResponse[] = [];
    const core = createRenderWorkerCore((m) => posted.push(m));
    await core.handle({ ...SID, type: 'initialize', protocolVersion: WORKER_PROTOCOL_VERSION });
    const output = { pixels: true, present: false };
    const upload = idTiles(source, 1, 'src');
    upload[0] = { ...upload[0], content: spoiled(upload[0].content, index, value) };
    const plain = tilesOf(source);
    plain[2] = { ...plain[2], content: spoiled(plain[2].content as Float32Array, index, value) };
    for (const tiles of [upload, plain]) {
      posted.length = 0;
      await core.handle({ ...SID, type: 'composite', operationId: 'c', output, ...translate(1, tiles) });
      expect(posted).toEqual([
        expect.objectContaining({ type: 'error', code: 'invalid-request', message: expect.stringMatching(/sample 0/) }),
      ]);
    }
    expect(core.tileStoreStats().entries).toBe(0);
  });
});
