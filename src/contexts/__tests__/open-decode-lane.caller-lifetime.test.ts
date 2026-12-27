/**
 * PEWORK-1642 (PEMSG-7409): the command that asked to open a file keeps its authority over the file after the lane has
 * admitted it, not only at the door.
 *
 * Two questions are separate. Whether the command still WANTS the file (its revision has not been overtaken) is asked before
 * each expensive step of the decode and once more when it ends, and once it is no, it stays no. Whether the CLAIM it was given
 * is still live (the custody it took, in the lifetime it began in) is what the import is handed as the caller's authority, so
 * a provider that went away mid-import stops the work for the file instead of letting it run on to the last question.
 *
 * Fails if: a decode starts its next step for a command that stopped wanting the file, a result nobody wants is handed out or
 * freed more or less than once, a stopped decode is reported as a failure, a claim stays live after its provider is gone or
 * its custody ended, asking a claim whether it is live changes what happens to the data, or a publisher that has no claim is
 * told it is not live.
 */
import { describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, publishUpload, holdUpload, type OpenClaim } from '../open-decode-lane.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });

function rig() {
  const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() };
  const decodes = new Map<
    string,
    { isWanted: () => boolean; resolve: (data: ImageUploadResponse) => void; reject: (error: unknown) => void }
  >();
  const lane = createOpenDecodeLane(
    (chosen, isWanted) =>
      new Promise<ImageUploadResponse>((resolve, reject) => {
        decodes.set(chosen.name, { isWanted, resolve, reject });
      }),
    reports
  );
  return { lane, reports, decodes };
}

const image = () => {
  const removeAttribute = vi.fn();
  return { data: { image: { removeAttribute } } as unknown as ImageUploadResponse, removeAttribute };
};

const isFree = (lane: ReturnType<typeof rig>['lane']) => {
  const hold = lane.reserve();
  hold?.release();
  return hold !== null;
};

describe('a command that stops wanting the file while it is being decoded', () => {
  it('is asked by the decoder at every step and stays a no once it has said no, even if it would answer yes again', async () => {
    const { lane, decodes } = rig();
    let wanted = true;
    const entering = lane.enter(file('a.png'), () => wanted);
    await flush();
    const { isWanted } = decodes.get('a.png')!;
    expect(isWanted()).toBe(true);

    wanted = false;
    expect(isWanted()).toBe(false);
    // A question that flips back is not believed: the revision it compares only moves on.
    wanted = true;
    expect(isWanted()).toBe(false);
    void entering;
  });

  it('treats a question that throws as a no, once', async () => {
    const { lane, decodes } = rig();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const entering = lane.enter(file('a.png'), () => {
      calls += 1;
      if (calls > 1) throw new Error('question failed');
      return true;
    });
    await flush();
    const { isWanted } = decodes.get('a.png')!;

    expect(isWanted()).toBe(false);
    expect(isWanted()).toBe(false);
    expect(calls).toBe(2);
    error.mockRestore();
    void entering;
  });

  it('hands out a decode that ran to its end after the command stopped wanting it as a claim that is not live, and frees it on refusal', async () => {
    const { lane, reports, decodes } = rig();
    let wanted = true;
    const entering = lane.enter(file('a.png'), () => wanted);
    await flush();
    const result = image();

    // The command stops wanting the file without the decoder being asked again: a late, unasked revocation.
    wanted = false;
    decodes.get('a.png')!.resolve(result.data);

    const claim = (await entering)!;
    expect(claim.data).toBe(result.data);
    expect(claim.isLive()).toBe(false);
    expect(claim.guard().isCurrent()).toBe(false);
    expect(await claim.guard().renew()).toBe(false);
    expect(result.removeAttribute).not.toHaveBeenCalled();
    expect(reports.dropped).not.toHaveBeenCalled();
    // The publisher opens nothing from it and says so: the data is freed once and the custody ends.
    claim.release('refused');
    expect(result.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    expect(isFree(lane)).toBe(true);
  });

  it.each([
    ['the decoder observed the no and still returned its output', 'observed'],
    ['the question throws at settlement', 'throws'],
  ])(
    'hands out a claim that is not live when %s, freed once even when the publisher gives no outcome',
    async (_name, how) => {
      const { lane, decodes } = rig();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      let wanted = true;
      let calls = 0;
      const entering = lane.enter(file('a.png'), () => {
        calls += 1;
        if (how === 'throws' && calls > 1) throw new Error('question failed');
        return how === 'throws' ? true : wanted;
      });
      await flush();
      if (how === 'observed') {
        wanted = false;
        expect(decodes.get('a.png')!.isWanted()).toBe(false);
      }
      const result = image();
      decodes.get('a.png')!.resolve(result.data);

      const claim = (await entering)!;
      expect(claim.isLive()).toBe(false);
      // No answer from the publisher: nobody can open it, so it is freed all the same.
      claim.release();
      expect(result.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
      expect(isFree(lane)).toBe(true);
      error.mockRestore();
    }
  );

  it('frees a result once and hands out nothing when the question unmounts the lane as it answers yes', async () => {
    const { lane, reports, decodes } = rig();
    let asked = 0;
    const entering = lane.enter(file('a.png'), () => {
      asked += 1;
      // The settlement question: the provider goes away while it is asked, then it answers yes.
      if (asked > 1) lane.unmount();
      return true;
    });
    await flush();
    const result = image();
    decodes.get('a.png')!.resolve(result.data);

    await expect(entering).resolves.toBeNull();
    expect(result.removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    expect(reports.dropped).not.toHaveBeenCalled();
  });

  it('stays live for an import that moves the revision the command compared: the answer is frozen at settlement', async () => {
    const { lane, decodes } = rig();
    let revision = 0;
    const startedAt = revision;
    const entering = lane.enter(file('a.png'), () => revision === startedAt);
    await flush();
    decodes.get('a.png')!.resolve(image().data);
    const claim = (await entering)!;
    expect(claim.isLive()).toBe(true);

    // The import's own revision bump would make the command's question false if it were asked again.
    revision += 1;
    expect(claim.isLive()).toBe(true);
    expect(claim.guard().isCurrent()).toBe(true);
    claim.release('accepted');
  });

  it('treats a decode that ended with an error after being told to stop as stopped, not as a failure, and rethrows nothing', async () => {
    const { lane, reports, decodes } = rig();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let wanted = true;
    const entering = lane.enter(file('a.png'), () => wanted);
    await flush();

    wanted = false;
    // The decoder asks before its next step, is told no, and stops.
    expect(decodes.get('a.png')!.isWanted()).toBe(false);
    decodes.get('a.png')!.reject(new Error('The file is no longer wanted'));

    await expect(entering).resolves.toBeNull();
    expect(reports.dropped).not.toHaveBeenCalled();
    expect(isFree(lane)).toBe(true);
    error.mockRestore();
  });

  it('still reports the failure of a file whose decode never asked, even though the command has stopped wanting it', async () => {
    const { lane, reports, decodes } = rig();
    let wanted = true;
    const entering = lane.enter(file('a.png'), () => wanted);
    await flush();

    wanted = false;
    const failure = new Error('cannot decode');
    decodes.get('a.png')!.reject(failure);

    await expect(entering).rejects.toBe(failure);
    expect(reports.dropped).toHaveBeenCalledExactlyOnceWith('a.png', 'failed');
    expect(isFree(lane)).toBe(true);
  });

  it('still reports a real failure of a file that is still wanted, and ends the custody', async () => {
    const { lane, reports, decodes } = rig();
    const entering = lane.enter(file('a.png'), () => true);
    await flush();

    const failure = new Error('cannot decode');
    decodes.get('a.png')!.reject(failure);

    await expect(entering).rejects.toBe(failure);
    expect(reports.dropped).toHaveBeenCalledExactlyOnceWith('a.png', 'failed');
    expect(isFree(lane)).toBe(true);
  });

  it('refuses the next command until the decode that is still running has settled, then opens normally', async () => {
    const { lane, decodes } = rig();
    let wanted = true;
    const first = lane.enter(file('a.png'), () => wanted);
    await flush();
    wanted = false;

    // The read cannot be stopped: it keeps the custody, so no second decode starts beside it.
    expect(lane.reserve()).toBeNull();
    // The decoder asks before its next step, is told no and stops with an error.
    expect(decodes.get('a.png')!.isWanted()).toBe(false);
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    decodes.get('a.png')!.reject(new Error('The file is no longer wanted'));
    await expect(first).resolves.toBeNull();

    const second = lane.enter(file('b.png'), () => true);
    await flush();
    const result = image();
    decodes.get('b.png')!.resolve(result.data);
    const claim = (await second)!;
    expect(claim.data).toBe(result.data);
    expect(result.removeAttribute).not.toHaveBeenCalled();
    claim.release('accepted');
  });

  it('is not disturbed by a wanted file: one claim, nothing freed, nothing reported', async () => {
    const { lane, reports, decodes } = rig();
    const entering = lane.enter(file('a.png'), () => true);
    await flush();
    const result = image();
    decodes.get('a.png')!.resolve(result.data);

    const claim = (await entering)!;
    expect(claim.data).toBe(result.data);
    expect(result.removeAttribute).not.toHaveBeenCalled();
    expect(reports.dropped).not.toHaveBeenCalled();
    claim.release('accepted');
  });
});

describe('the claim lifetime a publisher hands the import as the caller authority', () => {
  async function claimFor(name = 'a.png') {
    const made = rig();
    const entering = made.lane.enter(file(name), () => true);
    await flush();
    const result = image();
    made.decodes.get(name)!.resolve(result.data);
    return { ...made, result, claim: (await entering) as OpenClaim };
  }

  it('is live while its custody is held and goes false for good when the provider unmounts, even after a remount', async () => {
    const { lane, claim } = await claimFor();
    expect(claim.isLive()).toBe(true);

    lane.unmount();
    expect(claim.isLive()).toBe(false);
    lane.mount();
    expect(claim.isLive()).toBe(false);
  });

  it('goes false when the claim is released, and stays false when another command then holds the custody', async () => {
    const { lane, claim } = await claimFor();
    claim.release('accepted');
    expect(claim.isLive()).toBe(false);

    const next = lane.reserve();
    expect(next).not.toBeNull();
    expect(claim.isLive()).toBe(false);
    next!.release();
  });

  it('asks nothing and records nothing: a data that nobody opened stays untouched when the publisher threw, however often it asked', async () => {
    const { lane, claim, result } = await claimFor();
    lane.unmount();
    expect(claim.isLive()).toBe(false);
    expect(claim.isLive()).toBe(false);

    // The approval's own question records a refusal and frees the data on an unknown outcome; the lifetime question does not.
    claim.release();
    expect(result.removeAttribute).not.toHaveBeenCalled();
  });

  it('is the same lifetime the approval guard answers for', async () => {
    const { lane, claim } = await claimFor();
    expect(claim.guard().isCurrent()).toBe(claim.isLive());
    lane.unmount();
    expect(claim.guard().isCurrent()).toBe(claim.isLive());
    expect(await claim.guard().renew()).toBe(false);
  });

  it('reaches the publisher of a picker request through publishUpload, for the claim held for that data', async () => {
    const { lane, claim, result } = await claimFor();
    holdUpload(claim);
    let given: (() => boolean) | undefined;

    const published = publishUpload(result.data, async (_guard, isLive) => {
      given = isLive;
      expect(isLive()).toBe(true);
      lane.unmount();
      return true;
    });

    await expect(published).resolves.toBe(true);
    expect(given?.()).toBe(false);
    expect(result.removeAttribute).not.toHaveBeenCalled();
  });

  it('is always live for data that has no claim', async () => {
    const result = image();
    let isLive: (() => boolean) | undefined;

    await publishUpload(result.data, async (_guard, live) => {
      isLive = live;
      return false;
    });

    expect(isLive?.()).toBe(true);
  });
});
