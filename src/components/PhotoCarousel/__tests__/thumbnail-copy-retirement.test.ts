/**
 * PEWORK-1453: who frees a thumbnail copy, and when.
 *
 * Fails if: a replaced or closed photo's copy keeps its backing; a copy is freed while an encode still reads it, or
 * twice; a freed copy is read; or the development double mount frees the copies it is about to show.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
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
  resetOpenPhysicalScopeForTests();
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

/** Each takes the page the way the editor does, and returns how it lets go. */
const occupancies: [string, () => () => void][] = [
  [
    'a pending History operation',
    () => {
      const taken = openPhysicalScope().holdOperation('History');
      if (!('held' in taken)) throw new Error(taken.refused);
      return taken.held.release;
    },
  ],
  [
    'an Open decode',
    () => {
      const scope = openPhysicalScope();
      const token = Symbol('open');
      expect(scope.hold(token) && scope.startDecoding(token, 'photo.png')).toBe(true);
      // The lane tells the page once its custody ends.
      return () => {
        scope.release(token);
        scope.notifyIdle({});
      };
    },
  ],
  ['an executing release', () => pageView().beginRelease()],
];

describe('optional admission of thumbnail work (PEWORK-2228)', () => {
  let refreshes: number;

  /** The hook's part: what it does when a refused copy may be taken after all. */
  beforeEach(() => {
    refreshes = 0;
    derivatives = new Derivatives(() => {
      refreshes += 1;
      derivatives.update([a, b], a, canvas, 'doc-a');
      sync();
    });
  });

  /** A published picture of `a`, and a newer paint of it whose encode timer has not fired yet. */
  async function dueEncode(): Promise<HTMLCanvasElement> {
    paint(a);
    await finish(0);
    return paint(a);
  }

  async function staysIdleAndResumesOnce(lift: () => void, held: HTMLCanvasElement): Promise<void> {
    markPaintedDocument(canvas, 'doc-a');
    derivatives.update([a, b], a, canvas, 'doc-a');
    await vi.advanceTimersByTimeAsync(10);
    expect(copyOf(a)).toBe(held);
    expect(encodes).toHaveLength(1);
    expect(cache.getSnapshot().get(thumbnailKey(a))).toBe('blob:1');
    expect(revoked).toEqual([]);

    lift();
    await vi.advanceTimersByTimeAsync(10);

    expect(refreshes).toBe(1);
    expect(copyOf(a)).not.toBe(held);
    // Only the newest paint is encoded: the copy that was due has been replaced.
    expect(encodes).toHaveLength(2);
    expect(encodes[1]!.source).toBe(copyOf(a));
    await finish(1);
    expect(cache.getSnapshot().get(thumbnailKey(a))).toBe('blob:2');
    expect(revoked).toEqual(['blob:1']);
    expect(refreshes).toBe(1);
  }

  it.each(occupancies)('starts no copy or encode during %s, and resumes once', async (_name, take) => {
    const held = await dueEncode();
    await staysIdleAndResumesOnce(take(), held);
  });

  it('starts nothing while memory is owed, and does not retry the debt itself', async () => {
    const held = await dueEncode();
    let settles = false;
    const attempt = vi.fn(() => settles);
    pageView().retire({}, attempt);

    await staysIdleAndResumesOnce(() => {
      expect(attempt).toHaveBeenCalledTimes(1);
      settles = true;
      pageView().retryUnsettledMemory();
    }, held);
  });

  it('starts a due encode when its timer fires on a free page, and none on a held one', async () => {
    await dueEncode();
    const release = pageView().holdHeavy('export')!;

    await vi.advanceTimersByTimeAsync(10);
    expect(encodes).toHaveLength(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(encodes).toHaveLength(2);
    expect(refreshes).toBe(0);
  });

  it('holds the page only to start an encode, so a switch or an Open is not refused meanwhile', () => {
    paint(a);

    expect(encodes).toHaveLength(1);
    expect(pageView().heavyHeld()).toBe(false);
  });
});

describe('the encoder turn against its own callbacks (PEWORK-2228)', () => {
  const source = document.createElement('canvas');
  const wish = (borrow: () => (() => void) | null, version = 1) => ({
    id: 'one',
    source,
    width: 256,
    height: 128,
    version,
    borrow,
  });

  it('starts one encode when the lender syncs the cache again', () => {
    let reentered = false;
    const request = wish(() => {
      if (!reentered) {
        reentered = true;
        cache.sync([request]);
      }
      return () => {};
    });

    cache.sync([request]);

    expect(encodes).toHaveLength(1);
  });

  it('encodes only the newer version the lender brought in', () => {
    const newer = wish(() => () => {}, 2);
    const giveBack = vi.fn();
    const borrow = vi.fn(() => {
      cache.sync([newer]);
      return giveBack;
    });

    cache.sync([wish(borrow)]);

    expect(encodes).toHaveLength(1);
    expect(giveBack).toHaveBeenCalledTimes(1);
  });

  it('frees the turn when giving the source back throws', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwing = wish(() => () => {
      throw new Error('cannot give back');
    });
    cache.sync([throwing]);
    await finish(0);

    cache.sync([wish(() => () => {}, 2)]);
    await vi.advanceTimersByTimeAsync(0);

    expect(encodes).toHaveLength(2);
    expect(report).toHaveBeenCalledTimes(1);
    report.mockRestore();
  });

  it('retires a replaced copy also when a listener throws', () => {
    // The encoder is on b, so nothing reads the copy of a.
    paint(b);
    const first = paint(a);
    derivatives.subscribe(() => {
      throw new Error('listener');
    });
    markPaintedDocument(canvas, 'doc-a');

    expect(() => derivatives.update([a, b], a, canvas, 'doc-a')).toThrow('listener');

    expect(sizeOf(first)).toEqual([0, 0]);
  });
});
