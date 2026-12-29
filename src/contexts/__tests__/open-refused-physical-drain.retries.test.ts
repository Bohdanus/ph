import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createOpenDecodeLane, discardUnpublished } from '../open-decode-lane.ts';
import { createOpenPhysicalScope, type OpenPhysicalScope } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

/**
 * What a refused result's unconfirmed backing does after the first try (PEWORK-1747): the page scope's question retries the
 * freeing, answers yes while any of it is not confirmed, and removes itself once it is. PR200's cases pin that the refusal is
 * registered and that independent producers are kept out; these pin that it is neither forgotten nor permanent.
 */

/** A canvas whose sides reset only while `holds` says so, so a test decides when a retry can succeed. */
function canvas(holds: { width: boolean; height: boolean }) {
  let width = 4;
  let height = 4;
  const attempts: string[] = [];
  const bitmap = {
    getContext: () => null,
    get width() {
      return width;
    },
    set width(value: number) {
      attempts.push('width');
      if (holds.width) throw new Error('width will not reset');
      width = value;
    },
    get height() {
      return height;
    },
    set height(value: number) {
      attempts.push('height');
      if (holds.height) throw new Error('height will not reset');
      height = value;
    },
  };
  return { bitmap, attempts };
}

const layered = (...bitmaps: object[]) =>
  ({
    fileName: 'a.psd',
    document: { layers: Object.fromEntries(bitmaps.map((bitmap, index) => [`l${index}`, { bitmap }])) },
  }) as unknown as ImageUploadResponse;

const file = (name = 'a.psd') => new File([], name);
const wanted = () => true;
const lane = (scope: OpenPhysicalScope, decode: () => Promise<ImageUploadResponse>) =>
  createOpenDecodeLane(decode, { dropped() {}, busy() {}, started() {}, idle() {} }, scope);

/** Whether an independent Open is admitted right now. Asking is what makes the scope's questions retry. */
async function opens(scope: OpenPhysicalScope) {
  let starts = 0;
  const next = lane(scope, async () => {
    starts++;
    return layered();
  });
  try {
    (await next.enter(file('next.psd'), wanted))?.release('refused');
    return starts === 1;
  } finally {
    next.unmount();
  }
}

async function refuse(scope: OpenPhysicalScope, data: ImageUploadResponse) {
  const owner = lane(scope, async () => data);
  try {
    (await owner.enter(file(), wanted))!.release('refused');
  } finally {
    owner.unmount();
  }
}

describe('the question a refused result leaves behind', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it.each(['intent', 'gesture'] as const)(
    'refuses late debt registered by the %s callback at decode promotion',
    async (boundary) => {
      const scope = createOpenPhysicalScope();
      const holds = { width: true, height: true };
      const previous = layered(canvas(holds).bitmap);
      const decode = vi.fn(async () => layered());
      const unconfirmed = vi.fn();
      let arm = false;
      const owner = createOpenDecodeLane(
        decode,
        { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed },
        scope,
        () => {
          if (arm && boundary === 'gesture') discardUnpublished(previous, scope);
          return false;
        }
      );
      owner.mount();
      try {
        const reservation = owner.reserve()!;
        expect(reservation).not.toBeNull();
        arm = true;
        if (boundary === 'intent') {
          expect(
            await owner.enter(
              file(),
              () => {
                discardUnpublished(previous, scope);
                return true;
              },
              reservation
            )
          ).toBeNull();
        } else {
          expect(owner.begin(reservation, 'next.psd')).toBeNull();
        }
        expect(decode).not.toHaveBeenCalled();
        expect(unconfirmed).toHaveBeenCalledOnce();
        expect(scope.observe()).toMatchObject({ decoding: [], reserved: 0, questions: 1 });
        arm = false;
        holds.width = holds.height = false;
        expect(await opens(scope)).toBe(true);
      } finally {
        owner.unmount();
      }
    }
  );

  it('is one question for one refused result, however often it is asked, and removes itself once a retry confirms', async () => {
    const scope = createOpenPhysicalScope();
    const holds = { width: true, height: false };
    const stuck = canvas(holds);
    await refuse(scope, layered(stuck.bitmap));
    expect(scope.observe().questions).toBe(1);

    expect(await opens(scope)).toBe(false);
    expect(await opens(scope)).toBe(false);
    expect(scope.observe().questions).toBe(1);

    holds.width = false;
    expect(await opens(scope)).toBe(true);
    expect(scope.observe().questions).toBe(0);
    expect([stuck.bitmap.width, stuck.bitmap.height]).toEqual([0, 0]);
  });

  it('retries only what is not confirmed: a canvas it already freed is not reset again', async () => {
    const scope = createOpenPhysicalScope();
    const holds = { width: true, height: false };
    const stuck = canvas(holds);
    const freed = canvas({ width: false, height: false });
    await refuse(scope, layered(freed.bitmap, stuck.bitmap));
    expect(freed.attempts).toEqual(['width', 'height']);

    await opens(scope);
    await opens(scope);
    expect(freed.attempts).toEqual(['width', 'height']);
    expect(stuck.attempts.filter((side) => side === 'width')).toHaveLength(3);
  });

  it('keeps every refused result’s question: confirming one does not admit while another is not confirmed', async () => {
    const scope = createOpenPhysicalScope();
    const first = { width: true, height: false };
    const second = { width: false, height: true };
    // A Recover discard does not go through `enter`, which is what lets a second unconfirmed result exist beside the first.
    discardUnpublished(layered(canvas(first).bitmap), scope);
    discardUnpublished(layered(canvas(second).bitmap), scope);
    expect(scope.observe().questions).toBe(2);

    first.width = false;
    expect(await opens(scope)).toBe(false);
    expect(scope.observe().questions).toBe(1);
    second.height = false;
    expect(await opens(scope)).toBe(true);
    expect(scope.observe().questions).toBe(0);
  });

  it('registers nothing for a result that freed cleanly, or that a document accepted', async () => {
    const scope = createOpenPhysicalScope();
    await refuse(scope, layered(canvas({ width: false, height: false }).bitmap));
    expect(scope.observe().questions).toBe(0);

    const accepted = canvas({ width: true, height: true });
    const owner = lane(scope, async () => layered(accepted.bitmap));
    try {
      (await owner.enter(file(), wanted))!.release('accepted');
    } finally {
      owner.unmount();
    }
    expect(accepted.attempts).toEqual([]);
    expect(scope.observe().questions).toBe(0);
    expect(await opens(scope)).toBe(true);
  });

  it('answers yes, and keeps waiting, when the retry itself cannot read the record', async () => {
    const scope = createOpenPhysicalScope();
    let readable = false;
    const late = canvas({ width: false, height: false });
    const data = {
      fileName: 'a.psd',
      document: {
        layers: {
          get hidden(): { bitmap: object } {
            if (!readable) throw new Error('unreadable');
            return { bitmap: late.bitmap };
          },
        },
      },
    } as unknown as ImageUploadResponse;
    await refuse(scope, data);
    expect(await opens(scope)).toBe(false);
    readable = true;
    expect(await opens(scope)).toBe(true);
    expect([late.bitmap.width, late.bitmap.height]).toEqual([0, 0]);
  });

  it('keeps an image whose source would not clear unconfirmed until it clears', async () => {
    const scope = createOpenPhysicalScope();
    let clears = false;
    const data = {
      fileName: 'a.png',
      image: {
        removeAttribute() {
          if (!clears) throw new Error('cannot clear');
        },
      },
    } as unknown as ImageUploadResponse;
    await refuse(scope, data);
    expect(await opens(scope)).toBe(false);
    clears = true;
    expect(await opens(scope)).toBe(true);
    expect(scope.observe().questions).toBe(0);
  });

  it('keeps one question for a result that is discarded twice, and asks again for one that confirmed and failed later', () => {
    const scope = createOpenPhysicalScope();
    const holds = { width: true, height: false };
    const data = layered(canvas(holds).bitmap);
    discardUnpublished(data, scope);
    discardUnpublished(data, scope);
    expect(scope.observe().questions).toBe(1);

    // The same result in a second scope has a question there as well.
    const other = createOpenPhysicalScope();
    discardUnpublished(data, other);
    expect(other.observe().questions).toBe(1);

    holds.width = false;
    expect(scope.memoryUnconfirmed()).toBe(false);
    expect(scope.observe().questions).toBe(0);
    // Confirmed once; if the same result fails to retire again, it is a new question.
    holds.width = true;
    const again = layered(canvas({ width: true, height: false }).bitmap);
    discardUnpublished(again, scope);
    expect(scope.observe().questions).toBe(1);
  });

  it('registers a Recover discard with the scope it is given, and with no other', () => {
    const own = createOpenPhysicalScope();
    const other = createOpenPhysicalScope();
    discardUnpublished(layered(canvas({ width: true, height: false }).bitmap), own);
    expect(own.observe().questions).toBe(1);
    expect(other.observe().questions).toBe(0);
  });
});
