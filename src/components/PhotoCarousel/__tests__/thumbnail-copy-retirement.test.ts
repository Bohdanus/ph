/**
 * PEWORK-1453: who frees a thumbnail copy, and when.
 *
 * Fails if: a replaced or closed photo's copy keeps its backing; a copy is freed while an encode still reads it, or
 * twice; a freed copy is read; or the development double mount frees the copies it is about to show.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markPaintedDocument } from '../../../contexts/painted-document.ts';
import { releaseCanvas } from '../../../util/release-canvas.ts';
import { ThumbnailCache, type ThumbnailSource } from '../photoThumbnail.ts';
import { Derivatives, thumbnailKey } from '../useWorkspaceThumbnails.ts';

vi.mock('../../../util/release-canvas.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../util/release-canvas.ts')>();
  return { ...original, releaseCanvas: vi.fn(original.releaseCanvas) };
});

const session = (name: string) => ({ id: `session-${name}`, data: { documentId: `doc-${name}` } });
const a = session('a');
const b = session('b');

let canvas: HTMLCanvasElement;
let derivatives: Derivatives;
let cache: ThumbnailCache;
/** The encodes under way, oldest first: what each reads, its size when the read began, and how to finish it. */
let encodes: { source: HTMLCanvasElement; width: number; finish: () => void; fail: () => void }[];
let revoked: string[];
let urls: number;

/** A new paint of `shown`, copied, and handed to the encoder as the hook does it. */
function paint(shown: typeof a, open = [a, b]): HTMLCanvasElement {
  markPaintedDocument(canvas, shown.data.documentId);
  derivatives.update(open, shown, canvas, shown.data.documentId);
  sync(open);
  return copyOf(shown);
}

const sync = (open = [a, b]) =>
  cache.sync(open.flatMap((each) => derivatives.getSnapshot().get(thumbnailKey(each)) ?? []));
const copyOf = (photo: typeof a) => derivatives.getSnapshot().get(thumbnailKey(photo))!.source as HTMLCanvasElement;
const sizeOf = (copy: HTMLCanvasElement) => [copy.width, copy.height];
const freed = (copy: HTMLCanvasElement) => vi.mocked(releaseCanvas).mock.calls.filter(([each]) => each === copy).length;
const finish = async (index: number) => {
  encodes[index]!.finish();
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(releaseCanvas).mockClear();
  canvas = document.createElement('canvas');
  canvas.width = 1000;
  canvas.height = 500;
  derivatives = new Derivatives();
  encodes = [];
  revoked = [];
  urls = 0;
  cache = new ThumbnailCache(
    {
      render: (source: ThumbnailSource) =>
        new Promise<Blob>((resolve, reject) => {
          const copy = source as HTMLCanvasElement;
          const finishIt = () => resolve(new Blob());
          const failIt = () => reject(new Error('encoding failed'));
          encodes.push({ source: copy, width: copy.width, finish: finishIt, fail: failIt });
        }),
      createObjectURL: () => `blob:${++urls}`,
      revokeObjectURL: (url) => void revoked.push(url),
    },
    0
  );
});

afterEach(() => {
  cache.dispose();
  vi.useRealTimers();
});

describe('the life of a thumbnail copy', () => {
  it('frees a replaced copy at once when nothing reads it, and one being encoded only afterwards', async () => {
    const first = paint(a);
    const second = paint(a);
    const third = paint(a);

    expect(sizeOf(first)).toEqual([256, 128]);
    expect(sizeOf(second)).toEqual([0, 0]);

    await finish(0);

    expect(sizeOf(first)).toEqual([0, 0]);
    expect(sizeOf(third)).toEqual([256, 128]);
    expect(encodes.map(({ source, width }) => [source, width])).toEqual([
      [first, 256],
      [third, 256],
    ]);
    await finish(1);
    // The stale picture's URL is revoked, the newest one published, and its copy is still the photo's.
    expect(revoked).toEqual(['blob:1']);
    expect(cache.getSnapshot().get(thumbnailKey(a))).toBe('blob:2');
    expect([first, second, third].map(freed)).toEqual([1, 1, 0]);
  });

  it('frees a replaced copy also when the encode that was reading it fails', async () => {
    const first = paint(a);
    paint(a);

    encodes[0]!.fail();
    await vi.advanceTimersByTimeAsync(0);

    expect(sizeOf(first)).toEqual([0, 0]);
    expect(freed(first)).toBe(1);
  });

  it('draws the successor of a freed copy even when it carries the same version', async () => {
    const source = document.createElement('canvas');
    source.width = 256;
    source.height = 128;
    const request = { id: 'one', source, width: 256, height: 128, version: 7 };
    cache.sync([{ ...request, borrow: () => null }]);
    expect(encodes).toHaveLength(0);

    cache.sync([{ ...request, borrow: () => () => {} }]);

    expect(encodes).toHaveLength(1);
  });

  it('frees the copy of a photo closed during its encode, and leaves the other photo its picture', async () => {
    const other = paint(b);
    await finish(0);
    const closed = paint(a);

    derivatives.update([b], undefined, canvas, 'doc-b');
    sync([b]);
    expect(sizeOf(closed)).toEqual([256, 128]);
    await finish(1);

    expect(sizeOf(closed)).toEqual([0, 0]);
    expect(freed(closed)).toBe(1);
    expect(revoked).toEqual(['blob:2']);
    expect([...cache.getSnapshot()]).toEqual([[thumbnailKey(b), 'blob:1']]);
    expect(sizeOf(other)).toEqual([256, 128]);
  });

  it('never reads a copy that was freed while its request still waited', async () => {
    paint(b);
    const waiting = paint(a);
    // Replaced, and the encoder has not heard yet: its turn comes before the newer request does.
    markPaintedDocument(canvas, 'doc-a');
    derivatives.update([a, b], a, canvas, 'doc-a');
    expect(sizeOf(waiting)).toEqual([0, 0]);

    await finish(0);
    expect(encodes).toHaveLength(1);

    sync();
    expect(encodes).toHaveLength(2);
    expect(encodes[1]!.source).toBe(copyOf(a));
    expect(encodes[1]!.width).toBe(256);
  });

  it('keeps the copies through a double mount, and frees them when the carousel goes', async () => {
    const letGo = derivatives.hold();
    const read = paint(a);
    const idle = paint(b);

    letGo();
    const letGoAgain = derivatives.hold();
    await vi.advanceTimersByTimeAsync(0);
    expect([read, idle].map(sizeOf)).toEqual([
      [256, 128],
      [256, 128],
    ]);

    letGoAgain();
    await vi.advanceTimersByTimeAsync(0);
    expect(derivatives.getSnapshot().size).toBe(0);
    expect(sizeOf(idle)).toEqual([0, 0]);
    expect(sizeOf(read)).toEqual([256, 128]);
    await finish(0);
    expect(sizeOf(read)).toEqual([0, 0]);
    expect([read, idle].map(freed)).toEqual([1, 1]);
  });
});
