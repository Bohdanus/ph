/**
 * PEWORK-1672 (PEMSG-7517): the physical custody of a decode that outlives its provider.
 *
 * A lane is built inside the file provider. A provider that is replaced (a new identity, not the effect replay that keeps the
 * lane) is a new lane that knows nothing of the old one's decode, which is still allocating memory nobody has confirmed gone.
 * The scope the lanes of one page share is what both can see: the new lane takes no custody while the scope names one it does
 * not hold, refuses with the notice that names the file, is told when that custody ends, and starts only after the old lane has
 * ended it. A stale release or a late result of the old lane ends nothing of the new one.
 *
 * Fails if: a replaced provider's running decode lets another start beside it; the new lane is refused after the old one ended;
 * a retired hold that never decoded keeps anything physical; or the old lane's late end touches a newer custody.
 */
import { describe, expect, it, vi } from 'vitest';
import { createOpenDecodeLane, type OpenClaim } from '../open-decode-lane.ts';
import { createOpenPhysicalScope, type OpenPhysicalScope } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });

/** A lane whose decodes are held by hand, on the given page scope; mounted, as a provider's effect leaves it. */
function lane(scope?: OpenPhysicalScope) {
  const started: string[] = [];
  const results = new Map<string, { resolve: (data: ImageUploadResponse) => void; reject: (error: unknown) => void }>();
  const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() };
  const made = createOpenDecodeLane(
    (chosen) =>
      new Promise<ImageUploadResponse>((resolve, reject) => {
        started.push(chosen.name);
        results.set(chosen.name, { resolve, reject });
      }),
    reports,
    scope
  );
  made.mount();
  return { lane: made, started, results, reports };
}

const image = () => {
  const removeAttribute = vi.fn();
  return { data: { image: { removeAttribute } } as unknown as ImageUploadResponse, removeAttribute };
};

const isFree = (target: ReturnType<typeof lane>['lane']) => {
  const hold = target.reserve();
  hold?.release();
  return hold !== null;
};

describe('a decode that outlives its provider keeps the custody of the page', () => {
  it("refuses the new provider's lane, naming the file, until the old decode has ended; a late success is discarded and frees it", async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    void a.lane.enter(file('a.png'), () => true);
    await flush();
    expect(a.started).toEqual(['a.png']);

    // The provider is replaced: its lane is torn down and a new one is built on the same page.
    a.lane.unmount();
    const b = lane(scope);
    expect(b.lane.reserve()).toBeNull();
    expect(b.reports.busy).toHaveBeenLastCalledWith('a.png', false);
    expect(b.started).toEqual([]);

    const late = image();
    a.results.get('a.png')!.resolve(late.data);
    await flush();

    // The old lane never publishes: its result was discarded, and the custody ended.
    expect(late.removeAttribute).toHaveBeenCalledWith('src');
    expect(b.reports.idle).toHaveBeenCalledTimes(1);
    expect(isFree(b.lane)).toBe(true);
  });

  it('frees the new lane when the old decode fails late, and the old lane reports nothing as a failure of the file', async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const entering = a.lane.enter(file('a.png'), () => true);
      await flush();
      a.lane.unmount();
      const b = lane(scope);
      expect(b.lane.reserve()).toBeNull();

      a.results.get('a.png')!.reject(new Error('the decoder gave up'));
      await expect(entering).resolves.toBeNull();

      expect(isFree(b.lane)).toBe(true);
      expect(a.reports.dropped).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('keeps the custody of a command that decodes by itself (begun) until that command ends it', async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const hold = a.lane.reserve()!;
    const custody = a.lane.begin(hold, 'photo.png')!;
    expect(custody).not.toBeNull();
    a.lane.unmount();
    expect(custody.isLive()).toBe(false);

    const b = lane(scope);
    expect(b.lane.reserve()).toBeNull();
    expect(b.reports.busy).toHaveBeenLastCalledWith('photo.png', false);

    custody();
    expect(isFree(b.lane)).toBe(true);
  });

  it("lets the old lane's stale release and its second end touch nothing of the new lane's custody", async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const hold = a.lane.reserve()!;
    const custody = a.lane.begin(hold, 'photo.png')!;
    a.lane.unmount();
    custody();

    const b = lane(scope);
    const next = b.lane.reserve()!;
    expect(next.isLive()).toBe(true);
    custody();
    hold.release();
    expect(next.isLive()).toBe(true);
    expect(b.lane.reserve()).toBeNull();
    next.release();
    expect(isFree(b.lane)).toBe(true);
  });
});

describe('what never decoded keeps nothing physical', () => {
  it('lets the new lane start at once when the old one only held a promise to ask', () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const hold = a.lane.reserve()!;
    a.lane.unmount();

    const b = lane(scope);
    const next = b.lane.reserve();
    expect(next).not.toBeNull();
    expect(hold.isLive()).toBe(false);
    next!.release();
  });

  it('serves the first and every repeated Open on an idle page, and a lane with a scope of its own is independent', async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    for (let turn = 0; turn < 3; turn += 1) expect(isFree(a.lane)).toBe(true);

    const alone = lane();
    const together = lane();
    void alone.lane.enter(file('a.png'), () => true);
    await flush();
    expect(isFree(together.lane)).toBe(true);
  });

  it('refuses in the same lane after a same-instance remount, as before, and frees it when the decode ends', async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    void a.lane.enter(file('a.png'), () => true);
    await flush();
    a.lane.unmount();
    a.lane.mount();
    expect(a.lane.reserve()).toBeNull();
    expect(a.reports.busy).toHaveBeenLastCalledWith('a.png', false);

    a.results.get('a.png')!.resolve(image().data);
    await flush();
    expect(isFree(a.lane)).toBe(true);
  });
});

describe('the notice that another lane ended its custody', () => {
  it('reaches a mounted lane only, and one that throws strands nothing', async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const gone = lane(scope);
    const flaky = lane(scope);
    gone.lane.unmount();
    flaky.reports.idle.mockImplementation(() => {
      throw new Error('the notice failed');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const entering = a.lane.enter(file('a.png'), () => true);
      await flush();
      a.results.get('a.png')!.resolve(image().data);
      const claim = (await entering) as OpenClaim;
      claim.release();

      // Its own notice once, not once more as a notice from another lane.
      expect(a.reports.idle).toHaveBeenCalledTimes(1);
      expect(gone.reports.idle).not.toHaveBeenCalled();
      expect(flaky.reports.idle).toHaveBeenCalledTimes(1);
      expect(isFree(a.lane)).toBe(true);
    } finally {
      consoleError.mockRestore();
    }
  });
});
