/**
 * PEWORK-1642: the publisher says what became of the decoded data, and the data is freed only when nobody holds it.
 *
 * `setImageFromUpload` answers `true` when it opened the data and `false` when it opened nothing, and a refusal can come before
 * it ever asks the claim's guard (a document that was replaced, a provider that went away, a declined notice). The claim's
 * release is told that answer: `accepted` never frees (a document holds it), `refused` frees (nobody does), and no answer (the
 * publisher threw) frees only what the claim's own guard was asked and refused. Data is published once.
 *
 * Fails if: data a document holds is freed, data nobody holds is kept, a thrown publisher frees what it may have adopted, a
 * second publication of the same data publishes again, or a canvas that cannot be reset stops the others being freed.
 */
import { describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, holdUpload, outcomeOf, publishUpload } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });

function image() {
  const removeAttribute = vi.fn();
  return { data: { fileName: 'a.png', image: { removeAttribute } } as unknown as ImageUploadResponse, removeAttribute };
}

function layered() {
  const canvases = [
    { getContext: () => null, width: 4, height: 3 },
    { getContext: () => null, width: 2, height: 2 },
  ];
  const data = {
    fileName: 'a.psd',
    document: { layers: { one: { bitmap: canvases[0] }, two: { bitmap: canvases[1] } } },
  } as unknown as ImageUploadResponse;
  const sizes = () => canvases.map((canvas) => [canvas.width, canvas.height]);
  return { data, sizes };
}

async function claimOf(data: ImageUploadResponse) {
  let resolve!: (data: ImageUploadResponse) => void;
  const lane = createOpenDecodeLane(
    () =>
      new Promise<ImageUploadResponse>((done) => {
        resolve = done;
      }),
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() }
  );
  const pending = lane.enter(file('a.png'), () => true);
  resolve(data);
  await flush();
  const claim = (await pending)!;
  const isFree = () => {
    const hold = lane.reserve();
    hold?.release();
    return hold !== null;
  };
  return { lane, claim, isFree };
}

describe('what the publisher says about the data', () => {
  it.each([
    [true, 'accepted'],
    [false, 'refused'],
    [undefined, undefined],
    [null, undefined],
    ['true', undefined],
    [1, undefined],
  ])('reads %j as %j', (answer, expected) => {
    expect(outcomeOf(answer)).toBe(expected);
  });
});

describe('releasing a claim with the outcome', () => {
  it('frees data that was refused, although its guard was never asked', async () => {
    const { data, removeAttribute } = image();
    const { claim, isFree } = await claimOf(data);

    claim.release('refused');

    expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    expect(isFree()).toBe(true);
  });

  it('keeps data that was accepted, even when its guard was asked and refused first', async () => {
    const { data, removeAttribute } = image();
    const { lane, claim, isFree } = await claimOf(data);
    lane.unmount();
    expect(claim.guard().isCurrent()).toBe(false);

    claim.release('accepted');

    expect(removeAttribute).not.toHaveBeenCalled();
    lane.mount();
    expect(isFree()).toBe(true);
  });

  it('keeps data nobody said anything about, unless the claim itself was asked and refused', async () => {
    const asked = image();
    const first = await claimOf(asked.data);
    first.lane.unmount();
    first.claim.guard().isCurrent();
    first.claim.release();
    expect(asked.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');

    const quiet = image();
    const second = await claimOf(quiet.data);
    second.claim.release();
    expect(quiet.removeAttribute).not.toHaveBeenCalled();
    expect(second.isFree()).toBe(true);
  });

  it('frees every canvas of a refused layered result, and none of an accepted one', async () => {
    const refused = layered();
    (await claimOf(refused.data)).claim.release('refused');
    expect(refused.sizes()).toEqual([
      [0, 0],
      [0, 0],
    ]);

    const accepted = layered();
    (await claimOf(accepted.data)).claim.release('accepted');
    expect(accepted.sizes()).toEqual([
      [4, 3],
      [2, 2],
    ]);
  });

  it('settles once: a second release frees nothing more and ends nothing of the next command', async () => {
    const { data, removeAttribute } = image();
    const { lane, claim } = await claimOf(data);

    claim.release('refused');
    const next = lane.reserve();
    claim.release('refused');
    claim.release('accepted');

    expect(removeAttribute).toHaveBeenCalledTimes(1);
    expect(next).not.toBeNull();
    expect(lane.reserve()).toBeNull();
  });
});

describe('publishing what a picker request resolved with', () => {
  async function held(data: ImageUploadResponse) {
    const made = await claimOf(data);
    holdUpload(made.claim);
    return made;
  }

  it.each<[string, () => Promise<unknown>, boolean]>([
    ['opened it', async () => true, false],
    ['opened nothing', async () => false, true],
    ['answered nothing', async () => undefined, false],
    [
      'threw',
      async () => {
        throw new Error('publisher failed');
      },
      false,
    ],
  ])('when the publisher %s, the data is freed: %j', async (_name, publisher, freed) => {
    const { data, removeAttribute } = image();
    const { isFree } = await held(data);

    await publishUpload(data, publisher).catch(() => undefined);

    expect(removeAttribute.mock.calls.length > 0).toBe(freed);
    expect(isFree()).toBe(true);
  });

  it('rejects with the publisher error unchanged, and frees nothing it may have adopted', async () => {
    const { data, removeAttribute } = image();
    const { isFree } = await held(data);
    const failure = new Error('publisher failed');

    await expect(
      publishUpload(data, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);

    expect(removeAttribute).not.toHaveBeenCalled();
    expect(isFree()).toBe(true);
  });

  it('publishes data once: a second publication is refused without calling the publisher or touching the custody', async () => {
    const { data, removeAttribute } = image();
    const { lane, isFree } = await held(data);
    const publisher = vi.fn(async () => true);

    await publishUpload(data, publisher);
    const next = lane.reserve();
    await expect(publishUpload(data, publisher)).rejects.toThrow('already published');

    expect(publisher).toHaveBeenCalledTimes(1);
    expect(removeAttribute).not.toHaveBeenCalled();
    // The custody the second call must not have ended is the next command's.
    expect(next).not.toBeNull();
    expect(lane.reserve()).toBeNull();
    next!.release();
    expect(isFree()).toBe(true);
  });

  it('publishes data that no request held, once, under the approval it was given', async () => {
    const { data } = image();
    const approval = { isCurrent: () => true, renew: async () => true };
    const seen: unknown[] = [];

    await publishUpload(data, async (guard) => {
      seen.push(guard(approval));
      return true;
    });

    expect(seen).toEqual([approval]);
    await expect(publishUpload(data, async () => true)).rejects.toThrow('already published');
  });
});
