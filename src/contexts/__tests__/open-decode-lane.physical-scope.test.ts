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
import { StaleOwnerError } from '../foreground-authority.ts';
import { createOpenDecodeLane, discardUnpublished, type OpenClaim } from '../open-decode-lane.ts';
import {
  createOpenPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type OpenPhysicalScope,
} from '../open-physical-scope.ts';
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

describe('memory an earlier command left unconfirmed keeps every producer out before it decodes (PEMSG-7462)', () => {
  /** A scope with one gate the test flips; it counts how often the lane asks, since each question retries the close. */
  function gated(initial = true) {
    const scope = createOpenPhysicalScope();
    const state = { held: initial, asked: 0 };
    scope.registerQuestion('test', () => {
      state.asked += 1;
      return state.held;
    });
    return { scope, state };
  }
  const withNotice = (scope: OpenPhysicalScope) => {
    const made = lane(scope);
    const unconfirmed = vi.fn();
    const withReport = createOpenDecodeLane(
      (chosen) =>
        new Promise<ImageUploadResponse>((resolve, reject) => {
          made.started.push(chosen.name);
          made.results.set(chosen.name, { resolve, reject });
        }),
      { ...made.reports, unconfirmed },
      scope
    );
    withReport.mount();
    return { ...made, lane: withReport, unconfirmed };
  };

  it('starts no decode for a file, says so, gives its hold back, and serves the next file once the memory is confirmed', async () => {
    const { scope, state } = gated();
    const a = withNotice(scope);

    await expect(a.lane.enter(file('b.psd'), () => true)).resolves.toBeNull();
    expect(a.started).toEqual([]);
    expect(a.unconfirmed).toHaveBeenCalledTimes(1);
    // Nothing was kept: the hold is back, so the lane is free for whatever is allowed next.
    expect(isFree(a.lane)).toBe(true);

    state.held = false;
    void a.lane.enter(file('b.psd'), () => true);
    await flush();
    expect(a.started).toEqual(['b.psd']);
    expect(state.asked).toBeGreaterThanOrEqual(2);
  });

  it('asks again at every admission, so a close that succeeds on the retry lets the file through', async () => {
    const { scope, state } = gated();
    // Questions are separate entries, never replacements: the gate's own stops saying yes and this one decides.
    state.held = false;
    let attempts = 0;
    scope.registerQuestion('test', () => {
      attempts += 1;
      return attempts < 3;
    });
    const a = withNotice(scope);

    await expect(a.lane.enter(file('1.psd'), () => true)).resolves.toBeNull();
    await expect(a.lane.enter(file('2.psd'), () => true)).resolves.toBeNull();
    void a.lane.enter(file('3.psd'), () => true);
    await flush();

    expect(a.started).toEqual(['3.psd']);
    expect(a.unconfirmed).toHaveBeenCalledTimes(2);
  });

  it('refuses a command that decodes by itself (begin), ends its hold, and serves it once the memory is confirmed', () => {
    const { scope, state } = gated();
    const a = withNotice(scope);
    const hold = a.lane.reserve()!;

    expect(a.lane.begin(hold, 'photo.png')).toBeNull();
    expect(a.unconfirmed).toHaveBeenCalledTimes(1);
    expect(hold.isLive()).toBe(false);
    // Its own release afterwards is a no-op, and the lane is free.
    hold.release();
    expect(isFree(a.lane)).toBe(true);

    state.held = false;
    const next = a.lane.reserve()!;
    const custody = a.lane.begin(next, 'photo.png');
    expect(custody).not.toBeNull();
    custody!();
  });

  it('refuses nothing that does not decode: a bare hold is still granted', () => {
    const { scope } = gated();
    const a = withNotice(scope);
    const hold = a.lane.reserve();
    expect(hold).not.toBeNull();
    expect(a.unconfirmed).not.toHaveBeenCalled();
    hold!.release();
  });

  it('says it as a stuck custody when the host has no notice of its own', async () => {
    const { scope } = gated();
    const a = lane(scope);
    await expect(a.lane.enter(file('b.psd'), () => true)).resolves.toBeNull();
    expect(a.reports.busy).toHaveBeenLastCalledWith(null, true);
  });

  it('treats a question that throws as not confirmed: refuses a file and a begin, reports it, and lets a later answer of no through', async () => {
    const scope = createOpenPhysicalScope();
    let broken = true;
    scope.registerQuestion('test', () => {
      if (broken) throw new Error('cannot tell');
      return false;
    });
    const a = lane(scope);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(a.lane.enter(file('b.psd'), () => true)).resolves.toBeNull();
      expect(a.started).toEqual([]);
      expect(a.reports.busy).toHaveBeenLastCalledWith(null, true);

      const hold = a.lane.reserve()!;
      expect(a.lane.begin(hold, 'photo.png')).toBeNull();
      expect(hold.isLive()).toBe(false);
      expect(consoleError).toHaveBeenCalledWith(
        'Open: the question whether memory is confirmed freed failed',
        expect.any(Error)
      );
      expect(scope.observe().decoding.length).toBe(0);
      expect(scope.observe().reserved).toBe(0);

      broken = false;
      void a.lane.enter(file('c.psd'), () => true);
      await flush();
      expect(a.started).toEqual(['c.psd']);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('still refuses when the report of a throwing question throws too', async () => {
    const scope = createOpenPhysicalScope();
    scope.registerQuestion('test', () => {
      throw new Error('cannot tell');
    });
    const a = lane(scope);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('the sink failed');
    });
    try {
      await expect(a.lane.enter(file('b.psd'), () => true)).resolves.toBeNull();
      expect(a.started).toEqual([]);
      expect(a.reports.busy).toHaveBeenLastCalledWith(null, true);
      expect(scope.observe().reserved).toBe(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  describe('a question that runs code of the page (PEMSG-7583, PEMSG-7584)', () => {
    /** The question runs `act` once (the code it stands for runs again if it asks again) and then answers that nothing is unconfirmed. */
    function during(scope: OpenPhysicalScope, act: () => void) {
      let ran = false;
      scope.registerQuestion('test', () => {
        if (!ran) {
          ran = true;
          act();
        }
        return false;
      });
    }

    it("leaves the replacement's hold alone when a begin's hold was given back and another command took the lane meanwhile", () => {
      const scope = createOpenPhysicalScope();
      const a = lane(scope);
      const hold = a.lane.reserve()!;
      let second: ReturnType<typeof a.lane.reserve> = null;
      during(scope, () => {
        hold.release();
        second = a.lane.reserve();
      });

      expect(a.lane.begin(hold, 'photo.png')).toBeNull();
      expect(second).not.toBeNull();
      expect(second!.isLive()).toBe(true);
      expect(scope.observe().reserved).toBe(1);
      expect(scope.observe().decoding.length).toBe(0);

      // The first hold's own release is token-specific: it ends nothing of the replacement.
      hold.release();
      expect(second!.isLive()).toBe(true);
      second!.release();
      expect(scope.observe().reserved).toBe(0);
      expect(isFree(a.lane)).toBe(true);
    });

    it('does not begin under a lifetime that the question retired', () => {
      const scope = createOpenPhysicalScope();
      const a = lane(scope);
      const hold = a.lane.reserve()!;
      during(scope, () => a.lane.unmount());

      expect(a.lane.begin(hold, 'photo.png')).toBeNull();
      expect(hold.isLive()).toBe(false);
      expect(scope.observe().decoding.length).toBe(0);
      expect(scope.observe().reserved).toBe(0);
    });

    it("leaves the custody a question's own command began untouched, and records no second one", () => {
      const scope = createOpenPhysicalScope();
      const a = lane(scope);
      const hold = a.lane.reserve()!;
      let inner: ReturnType<typeof a.lane.begin> = null;
      during(scope, () => {
        hold.release();
        inner = a.lane.begin(a.lane.reserve()!, 'inner.png');
      });

      expect(a.lane.begin(hold, 'outer.png')).toBeNull();
      expect(inner).not.toBeNull();
      expect(inner!.isLive()).toBe(true);
      expect(scope.observe().decoding).toEqual(['inner.png']);

      // Only the exact custody ends it, and the page is then free for a fresh command.
      inner!();
      expect(scope.observe().decoding.length).toBe(0);
      expect(isFree(a.lane)).toBe(true);
    });

    it("hands the page to the other lane's hold without taking it: the begin is refused and that hold stays", () => {
      const scope = createOpenPhysicalScope();
      const a = lane(scope);
      const b = lane(scope);
      const hold = a.lane.reserve()!;
      let other: ReturnType<typeof b.lane.reserve> = null;
      during(scope, () => {
        hold.release();
        other = b.lane.reserve();
      });

      expect(a.lane.begin(hold, 'photo.png')).toBeNull();
      expect(other).not.toBeNull();
      expect(other!.isLive()).toBe(true);
      expect(scope.observe().decoding.length).toBe(0);
      expect(scope.observe().reserved).toBe(1);
    });

    /** The question runs `act` once, then answers `answer`; the nested ask that `act` makes answers that nothing is unconfirmed. */
    function answering(scope: OpenPhysicalScope, act: () => void, answer: boolean | 'throws') {
      let ran = false;
      scope.registerQuestion('test', () => {
        if (ran) return false;
        ran = true;
        act();
        if (answer === 'throws') throw new Error('cannot tell');
        return answer;
      });
    }

    it.each([[true], [false], ['throws' as const]])(
      'leaves the custody a nested begin of the same hold made alone when the outer question answered %s, and says nothing',
      (answer) => {
        const scope = createOpenPhysicalScope();
        const a = lane(scope);
        const hold = a.lane.reserve()!;
        let inner: ReturnType<typeof a.lane.begin> = null;
        answering(
          scope,
          () => {
            inner = a.lane.begin(hold, 'inner.png');
          },
          answer
        );
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
          expect(a.lane.begin(hold, 'outer.png')).toBeNull();
        } finally {
          consoleError.mockRestore();
        }

        expect(inner).not.toBeNull();
        expect(inner!.isLive()).toBe(true);
        expect(scope.observe().decoding).toEqual(['inner.png']);
        expect(a.reports.busy).not.toHaveBeenCalled();
        // The page stays closed to a fresh command until the inner producer has settled.
        expect(a.lane.reserve()).toBeNull();
        inner!();
        expect(scope.observe().decoding.length).toBe(0);
        expect(isFree(a.lane)).toBe(true);
      }
    );

    it.each([[true], [false], ['throws' as const]])(
      'asks the command nothing and says nothing when a nested begin of the same hold took it, and the outer question answered %s',
      async (answer) => {
        const scope = createOpenPhysicalScope();
        const a = lane(scope);
        const hold = a.lane.reserve()!;
        let inner: ReturnType<typeof a.lane.begin> = null;
        answering(
          scope,
          () => {
            inner = a.lane.begin(hold, 'inner.png');
          },
          answer
        );
        const asked = vi.fn(() => true);
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
          await expect(a.lane.enter(file('outer.psd'), asked, hold)).resolves.toBeNull();
        } finally {
          consoleError.mockRestore();
        }

        expect(asked).not.toHaveBeenCalled();
        expect(a.started).toEqual([]);
        expect(inner!.isLive()).toBe(true);
        expect(scope.observe().decoding).toEqual(['inner.png']);
        expect(a.reports.busy).not.toHaveBeenCalled();
        inner!();
        expect(isFree(a.lane)).toBe(true);
      }
    );

    it('asks the command nothing more once its hold was replaced while the question ran, and starts no decode', async () => {
      const scope = createOpenPhysicalScope();
      const a = lane(scope);
      const hold = a.lane.reserve()!;
      let second: ReturnType<typeof a.lane.reserve> = null;
      during(scope, () => {
        hold.release();
        second = a.lane.reserve();
      });
      const asked = vi.fn(() => true);

      await expect(a.lane.enter(file('a.psd'), asked, hold)).resolves.toBeNull();
      expect(asked).not.toHaveBeenCalled();
      expect(a.started).toEqual([]);
      expect(second!.isLive()).toBe(true);
      expect(scope.observe().decoding.length).toBe(0);
    });

    it('asks the command nothing more once the lane was torn down while the question ran', async () => {
      const scope = createOpenPhysicalScope();
      const a = lane(scope);
      const hold = a.lane.reserve()!;
      during(scope, () => a.lane.unmount());
      const asked = vi.fn(() => true);

      await expect(a.lane.enter(file('a.psd'), asked, hold)).resolves.toBeNull();
      expect(asked).not.toHaveBeenCalled();
      expect(a.started).toEqual([]);
      expect(scope.observe().decoding.length).toBe(0);
      expect(scope.observe().reserved).toBe(0);
    });
  });

  it("is the page's question only: a lane with a scope of its own is not asked", async () => {
    const { scope } = gated();
    const a = lane(scope);
    const alone = lane();
    void alone.lane.enter(file('b.psd'), () => true);
    await flush();
    expect(alone.started).toEqual(['b.psd']);
    await expect(a.lane.enter(file('c.psd'), () => true)).resolves.toBeNull();
  });
});

describe('a hold of one lane that has not begun keeps another lane out (PEMSG-7566, PEMSG-7569)', () => {
  /** A lane whose reports are replaced, for a notice that acts on another lane. */
  function laneReporting(scope: OpenPhysicalScope, reports: Partial<ReturnType<typeof lane>['reports']>) {
    const made = lane(scope);
    const replaced = { ...made.reports, ...reports };
    const withReports = createOpenDecodeLane(
      (chosen) =>
        new Promise<ImageUploadResponse>((resolve, reject) => {
          made.started.push(chosen.name);
          made.results.set(chosen.name, { resolve, reject });
        }),
      replaced,
      scope
    );
    withReports.mount();
    return { ...made, lane: withReports, reports: replaced };
  }

  it("refuses the second lane's hold while the first holds, before any question, and serves it once the first ends", () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const b = lane(scope);
    const first = a.lane.reserve()!;
    expect(first).not.toBeNull();

    expect(b.lane.reserve()).toBeNull();
    expect(b.reports.busy).toHaveBeenLastCalledWith(null, false);
    expect(b.reports.started).not.toHaveBeenCalled();

    first.release();
    expect(b.reports.idle).toHaveBeenCalledTimes(1);
    const second = b.lane.reserve();
    expect(second).not.toBeNull();
    second!.release();
  });

  it("refuses the second lane's file before its question is asked and before any decode", async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const b = lane(scope);
    const first = a.lane.reserve()!;
    const asked = vi.fn(() => true);

    await expect(b.lane.enter(file('b.psd'), asked)).resolves.toBeNull();
    expect(asked).not.toHaveBeenCalled();
    expect(b.started).toEqual([]);

    // The first command goes on: the hold it took is still its own.
    void a.lane.enter(file('a.psd'), () => true, first);
    await flush();
    expect(a.started).toEqual(['a.psd']);
    // The hold became a decode: it is no longer a promise to ask.
    expect(scope.observe().reserved).toBe(0);
    expect(scope.observe().decoding.length).toBe(1);
    await expect(b.lane.enter(file('b.psd'), asked)).resolves.toBeNull();
    expect(b.started).toEqual([]);
  });

  it('keeps the second lane out through the first one beginning, and serves a fresh second one once the first has ended', () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const b = lane(scope);
    const hold = a.lane.reserve()!;
    const custody = a.lane.begin(hold, 'photo.png')!;
    expect(scope.observe().reserved).toBe(0);
    expect(scope.observe().decoding.length).toBe(1);

    expect(b.lane.reserve()).toBeNull();
    custody();
    expect(scope.observe().decoding.length).toBe(0);
    const next = b.lane.reserve();
    expect(next).not.toBeNull();
    next!.release();
  });

  it("finds the first lane's hold when its own notice reserves in the other lane", () => {
    const scope = createOpenPhysicalScope();
    const b = lane(scope);
    let reentered: ReturnType<typeof b.lane.reserve> | undefined;
    const a = laneReporting(scope, {
      started: vi.fn(() => {
        reentered = b.lane.reserve();
      }),
    });

    const hold = a.lane.reserve();
    expect(hold).not.toBeNull();
    expect(reentered).toBeNull();
    expect(scope.observe().reserved).toBe(1);
    hold!.release();
  });

  it("frees the page when the first lane is torn down while it holds, and its stale release ends nothing of the second lane's", () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const b = lane(scope);
    const old = a.lane.reserve()!;
    a.lane.unmount();
    expect(scope.observe().reserved).toBe(0);

    const next = b.lane.reserve()!;
    expect(next).not.toBeNull();
    old.release();
    expect(next.isLive()).toBe(true);
    expect(scope.observe().reserved).toBe(1);
    next.release();
  });

  it('lets no custody begin beside a hold: the scope refuses it, so a hold that begins finds the page its own', () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const hold = a.lane.reserve()!;
    // Another lane's custody, taken or started by hand, cannot be put beside this hold, whatever its token.
    const foreign = Symbol('foreign');
    expect(scope.hold(foreign)).toBe(false);
    expect(scope.startDecoding(foreign, 'b.psd')).toBe(false);
    expect(scope.observe()).toMatchObject({ decoding: [], reserved: 1 });

    const custody = a.lane.begin(hold, 'photo.png');
    expect(custody).not.toBeNull();
    expect(scope.observe()).toMatchObject({ decoding: ['photo.png'], reserved: 0 });
    // Nor beside the decode it became.
    expect(scope.hold(foreign)).toBe(false);
    custody?.();
    expect(scope.observe()).toMatchObject({ decoding: [], reserved: 0 });
  });

  it('refuses a file another lane decodes on the page at the door, by name, before it asks anything', async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const foreign = Symbol('foreign');
    expect(scope.hold(foreign)).toBe(true);
    expect(scope.startDecoding(foreign, 'b.psd')).toBe(true);
    const wanted = vi.fn(() => true);

    await expect(a.lane.enter(file('a.psd'), wanted)).resolves.toBeNull();

    expect(wanted).not.toHaveBeenCalled();
    expect(a.started).toEqual([]);
    expect(a.reports.busy).toHaveBeenLastCalledWith('b.psd', false);
    expect(scope.observe().decoding).toEqual(['b.psd']);
    scope.release(foreign);
    expect(isFree(a.lane)).toBe(true);
  });

  it('clears the holds with the rest of the page between tests', () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    a.lane.reserve();
    expect(scope.observe().reserved).toBe(1);
    resetOpenPhysicalScopeForTests(scope);
    expect(scope.observe().reserved).toBe(0);
  });
});

describe('a reserve refused by a topology command says so (PEMSG-8337)', () => {
  it('reports the topology reason when a switch or close holds the page, the ordinary one when a file holds it, and is free after', () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const owner = {};
    expect(scope.beginTopology(owner)).toBe(true);
    expect(a.lane.reserve()).toBeNull();
    expect(a.reports.busy).toHaveBeenLastCalledWith(null, false, 'topology');
    scope.endTopology(owner);
    const first = a.lane.reserve();
    expect(first).not.toBeNull();
    a.reports.busy.mockClear();
    expect(a.lane.reserve()).toBeNull();
    expect(a.reports.busy).toHaveBeenLastCalledWith(null, false);
    first?.release();
    expect(isFree(a.lane)).toBe(true);
  });
});

describe('a reserve refused by heavy work says so', () => {
  it('reports the heavy reason while a composition holds the page, and is free after', () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    const release = scope.holdHeavy('composition');
    expect(a.lane.reserve()).toBeNull();
    expect(a.reports.busy).toHaveBeenLastCalledWith(null, false, 'heavy');
    release?.();
    expect(isFree(a.lane)).toBe(true);
  });
});

describe('a reservation that was promoted publishes nothing more (PEWORK-1917)', () => {
  it.each(['enter', 'begin'] as const)(
    'refuses a retained reservation runner once the hold became a decode through %s, and only the decode publishes',
    async (promotion) => {
      const scope = createOpenPhysicalScope();
      const a = lane(scope);
      const hold = a.lane.reserve();
      if (!hold) throw new Error('the lane granted no hold');
      const ran = vi.fn(() => 'ran');
      // While it only reserves, the hold's own command (a New) publishes as the owner.
      expect(hold.runAsOwner(ran)).toBe('ran');
      ran.mockClear();

      let entered: Promise<OpenClaim | null> | undefined;
      let custody: ReturnType<typeof a.lane.begin> = null;
      if (promotion === 'enter') {
        entered = a.lane.enter(file('a.png'), () => true, hold);
        await flush();
      } else {
        custody = a.lane.begin(hold, 'b.png');
        expect(custody).not.toBeNull();
      }
      // Promoted, and the decode has not settled: the old runner is nobody's, and the hold's lifetime is the decode's.
      expect(() => hold.runAsOwner(ran)).toThrow(StaleOwnerError);
      expect(ran).not.toHaveBeenCalled();
      expect(hold.isLive()).toBe(true);

      if (entered) {
        a.results.get('a.png')?.resolve(image().data);
        const claim = await entered;
        if (!claim) throw new Error('the decode granted no claim');
        expect(() => hold.runAsOwner(ran)).toThrow(StaleOwnerError);
        expect(claim.runAsOwner(ran)).toBe('ran');
        claim.release('refused');
      } else {
        expect(custody?.runAsOwner(ran)).toBe('ran');
        custody?.();
      }
      expect(ran).toHaveBeenCalledTimes(1);
      expect(() => hold.runAsOwner(ran)).toThrow(StaleOwnerError);
      expect(isFree(a.lane)).toBe(true);
    }
  );
});

describe('debt that appears while a command is asked is refused where the hold becomes a decode (PEWORK-1918)', () => {
  /** A raster that will not detach: left unpublished, it is physical debt on the page until a retry succeeds. */
  function leaveDebt(scope: OpenPhysicalScope) {
    let mayDetach = false;
    discardUnpublished(
      {
        fileName: 'left-behind.png',
        image: {
          removeAttribute: () => {
            if (!mayDetach) throw new Error('detach refused');
          },
        },
      } as unknown as ImageUploadResponse,
      scope
    );
    return () => {
      mayDetach = true;
      expect(scope.retryUnsettledMemory()).toBe(false);
    };
  }

  it('enter: a question that leaves debt behind starts no decode, and the page is free once the debt is settled', async () => {
    const scope = createOpenPhysicalScope();
    const a = lane(scope);
    let settle = () => {};
    const claim = await a.lane.enter(file('a.png'), () => {
      settle = leaveDebt(scope);
      return true;
    });
    expect(claim).toBeNull();
    expect(a.started).toEqual([]);
    expect(scope.hasUnsettledMemory()).toBe(true);
    settle();
    expect(isFree(a.lane)).toBe(true);
  });

  it('begin: a gesture probe that leaves debt behind starts no custody', () => {
    const scope = createOpenPhysicalScope();
    let settle = () => {};
    const made = createOpenDecodeLane(
      () => new Promise<ImageUploadResponse>(() => {}),
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
      scope,
      () => {
        settle = leaveDebt(scope);
        return false;
      }
    );
    made.mount();
    const hold = made.reserve();
    if (!hold) throw new Error('the lane granted no hold');
    expect(made.begin(hold, 'b.png')).toBeNull();
    expect(scope.decoding()).toBeNull();
    expect(scope.hasUnsettledMemory()).toBe(true);
    settle();
    expect(isFree(made)).toBe(true);
  });
});
