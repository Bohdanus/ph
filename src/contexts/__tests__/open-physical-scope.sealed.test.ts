// PEDEC-50 phase 1 (PEMSG-7819): the page's physical scope is one sealed authority. Nothing it hands out is a key of its state, a
// handle that carries a token, or a way to end a custody that is not the caller's own, and a delegation that has ended or never was
// admits nothing.
//
// Fails if: the scope shows a token or backing collection to anyone who holds it; a handle, claim or custody carries a token; a
// stale disposer removes a replacement; a second custody can start beside a hold; a reset or a test helper is used outside tests.
import { describe, expect, it, vi } from 'vitest';

import { foregroundAdmits } from '../foreground-authority.ts';
import { createOpenDecodeLane, type OpenClaim } from '../open-decode-lane.ts';
import { createOpenPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const file = (name: string) => new File(['x'], name, { lastModified: 1 });
const reports = () => ({ dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() });

/** Every value reachable by reading the own properties of `subject`, enumerable or not, string or symbol keyed. */
function ownValues(subject: object): unknown[] {
  return Reflect.ownKeys(subject).map((key) => Reflect.get(subject, key));
}

describe('what a holder of the scope can see', () => {
  it('has no own state at all: the custody lives in private fields, not in properties anyone can read', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('custody');
    scope.hold(token);
    scope.startDecoding(token, 'a.png');
    expect(Reflect.ownKeys(scope)).toEqual([]);
    expect(JSON.stringify(scope)).toBe('{}');
    expect(Object.getOwnPropertySymbols(scope)).toEqual([]);
  });

  it('observes as a copy of values: a snapshot shows no token and changing it changes nothing', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('custody');
    scope.hold(token);
    scope.startDecoding(token, 'a.png');
    const seen = scope.observe();
    expect(seen).toEqual({ decoding: ['a.png'], reserved: 0, questions: 0, idleWatchers: 0, refusalWatchers: 0 });
    expect(JSON.stringify(seen)).not.toContain('Symbol');
    (seen.decoding as string[]).push('forged.png');
    expect(scope.observe().decoding).toEqual(['a.png']);
    expect(foregroundAdmits(scope)).toBe(false);
    // Nothing that was read is a key a caller could use: only the holder of the token ends the custody.
    scope.release(Symbol('a.png'));
    expect(scope.observe().decoding).toEqual(['a.png']);
  });

  it('takes no custody beside one that is held, and does not let a second start by name', () => {
    const scope = createOpenPhysicalScope();
    const first = Symbol('first');
    expect(scope.hold(first)).toBe(true);
    expect(scope.hold(Symbol('second'))).toBe(false);
    expect(scope.startDecoding(Symbol('second'), 'b.png')).toBe(false);
    expect(scope.startDecoding(first, 'a.png')).toBe(true);
    expect(scope.hold(Symbol('third'))).toBe(false);
    expect(scope.observe()).toMatchObject({ decoding: ['a.png'], reserved: 0 });
  });
});

describe('what a lane hands out', () => {
  async function claimOf(scope = createOpenPhysicalScope()) {
    const results: Array<(value: ImageUploadResponse) => void> = [];
    const lane = createOpenDecodeLane(
      () =>
        new Promise<ImageUploadResponse>((resolve) => {
          results.push(resolve);
        }),
      reports(),
      scope
    );
    const hold = lane.reserve()!;
    let claim: OpenClaim | null = null;
    void lane.enter(file('a.png'), () => true, hold).then((granted) => (claim = granted));
    await flush();
    results[0]({ fileName: 'a.png', image: document.createElement('img') } as ImageUploadResponse);
    await flush();
    return { scope, lane, hold, claim: claim as unknown as OpenClaim };
  }

  it('carries no token on the reservation, the claim or the custody, and no key of the scope', async () => {
    const { lane, hold, claim, scope } = await claimOf();
    try {
      const begun = createOpenDecodeLane(
        () =>
          new Promise<ImageUploadResponse>(() => {
            // Never settles: the test only needs a custody that began.
          }),
        reports(),
        createOpenPhysicalScope()
      );
      const lone = begun.reserve()!;
      const custody = begun.begin(lone, 'b.png')!;
      for (const subject of [hold, claim, custody, lone]) {
        expect(ownValues(subject).filter((value) => typeof value === 'symbol')).toEqual([]);
      }
      // Whatever a holder reads of the shared scope is a name, never the token that ends or impersonates the custody.
      expect(scope.observe().decoding).toEqual(['a.png']);
      custody();
    } finally {
      claim.release('refused');
      lane.unmount();
    }
  });

  it('refuses a delegation that names a token it was never given, whatever it can read', async () => {
    const { scope, lane, claim } = await claimOf();
    try {
      const ran = vi.fn(() => foregroundAdmits(scope));
      expect(scope.delegate(Symbol('guessed'), () => true, ran)).toBe(false);
      expect(ran).toHaveBeenCalledOnce();
      expect(claim.runAsOwner(() => foregroundAdmits(scope))).toBe(true);
    } finally {
      claim.release('refused');
      lane.unmount();
    }
  });

  it('does not let another holder of the scope end, or start a custody beside, a live one', async () => {
    const { scope, lane, claim } = await claimOf();
    try {
      scope.release(Symbol('a.png'));
      expect(scope.hold(Symbol('b'))).toBe(false);
      expect(scope.observe().decoding).toEqual(['a.png']);
      expect(foregroundAdmits(scope)).toBe(false);
      expect(claim.isLive()).toBe(true);
    } finally {
      claim.release('refused');
      lane.unmount();
    }
    expect(scope.observe().decoding).toEqual([]);
  });
});

describe('what a registration can undo', () => {
  it('ends only its own: a stale disposer takes nothing of a replacement away', () => {
    const scope = createOpenPhysicalScope();
    const first = scope.registerQuestion('q', () => true);
    const second = scope.registerQuestion('q', () => false);
    // A second registrant of the same label neither replaces nor masks the first's unresolved debt.
    expect(scope.observe().questions).toBe(2);
    expect(scope.memoryUnconfirmed()).toBe(true);
    second();
    expect(scope.memoryUnconfirmed()).toBe(true);
    first();
    first();
    expect(scope.observe().questions).toBe(0);
    expect(scope.memoryUnconfirmed()).toBe(false);

    const owner = {};
    const told: string[] = [];
    const undoFirst = scope.watchIdle(owner, () => told.push('first'));
    scope.watchIdle(owner, () => told.push('second'));
    undoFirst();
    scope.notifyIdle({});
    expect(told).toEqual(['second']);

    const refusals: string[] = [];
    const undoOld = scope.watchRefusals(owner, () => refusals.push('old'));
    scope.watchRefusals(owner, () => refusals.push('new'));
    undoOld();
    scope.announceRefusal();
    expect(refusals).toEqual(['new']);
  });

  it('keeps a question that cannot answer as one that has not confirmed, and tells the lanes it is told of', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const scope = createOpenPhysicalScope();
    scope.registerQuestion('q', () => {
      throw new Error('cannot say');
    });
    expect(scope.memoryUnconfirmed()).toBe(true);
    const own = {};
    const told = vi.fn();
    scope.watchIdle(own, told);
    scope.notifyIdle(own);
    expect(told).not.toHaveBeenCalled();
    scope.notifyIdle({});
    expect(told).toHaveBeenCalledOnce();
  });
});

describe('the reset that tests use', () => {
  it('clears the custody, the watchers and any delegation of the scope it is given, and no other', () => {
    const own = createOpenPhysicalScope();
    const other = createOpenPhysicalScope();
    const token = Symbol('a');
    own.hold(token);
    own.startDecoding(token, 'a.png');
    own.watchIdle({}, () => undefined);
    const kept = Symbol('b');
    other.hold(kept);
    other.registerQuestion('q', () => true);
    resetOpenPhysicalScopeForTests(own);
    expect(own.observe()).toEqual({ decoding: [], reserved: 0, questions: 0, idleWatchers: 0, refusalWatchers: 0 });
    expect(other.observe()).toMatchObject({ reserved: 1, questions: 1 });
  });

  it('a permission that ends the custody while it answers does not admit (PEMSG-7967)', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('t');
    scope.hold(token);
    scope.startDecoding(token, 'a.png');
    let admitted: boolean | null = null;
    scope.delegate(
      token,
      () => {
        scope.release(token);
        return true;
      },
      () => {
        admitted = scope.admitsWrites();
      }
    );
    expect(admitted).toBe(false);
  });

  it('debt a question registers while it is asked is part of the same answer (PEMSG-7967)', () => {
    const scope = createOpenPhysicalScope();
    scope.registerQuestion('old', () => {
      scope.registerQuestion('new', () => true);
      return false;
    });
    expect(scope.memoryUnconfirmed()).toBe(true);
    expect(scope.observe().questions).toBe(2);
  });

  it('a throwing console sink does not stop the other lanes being told', () => {
    const scope = createOpenPhysicalScope();
    const told = vi.fn();
    scope.watchIdle({}, () => {
      throw new Error('x');
    });
    scope.watchIdle({}, told);
    const sink = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('sink');
    });
    try {
      expect(() => scope.notifyIdle({})).not.toThrow();
    } finally {
      sink.mockRestore();
    }
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('every question is asked on every pass, so one that always says yes starves no retry', () => {
    const scope = createOpenPhysicalScope();
    const retry = vi.fn(() => false);
    scope.registerQuestion('always', () => true);
    scope.registerQuestion('retry', retry);
    expect(scope.memoryUnconfirmed()).toBe(true);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('idle and refusal watchers of one owner are separate registrations that end one by one', () => {
    const scope = createOpenPhysicalScope();
    const owner = {};
    const f = () => undefined;
    const first = scope.watchIdle(owner, f);
    const second = scope.watchIdle(owner, f);
    first();
    expect(scope.observe().idleWatchers).toBe(1);
    second();
    expect(scope.observe().idleWatchers).toBe(0);
    const r1 = scope.watchRefusals(owner, f);
    scope.watchRefusals(owner, () => undefined);
    r1();
    expect(scope.observe().refusalWatchers).toBe(1);
  });

  it('says what held the page when a write was refused: a topology command, or a file being opened', () => {
    const scope = createOpenPhysicalScope();
    const told = vi.fn();
    scope.watchRefusals({}, told);
    const owner = {};
    scope.beginTopology(owner);
    scope.announceRefusal();
    scope.endTopology(owner);
    const token = Symbol('open');
    scope.hold(token);
    scope.announceRefusal();
    expect(told.mock.calls).toEqual([['topology'], []]);
  });

  it('takes the page for heavy work in the same check that takes it for a file, and says which held it', () => {
    const scope = createOpenPhysicalScope();
    const told = vi.fn();
    scope.watchRefusals({}, told);
    const release = scope.holdHeavy('composition');
    expect(release).not.toBeNull();
    expect(scope.heavyHeld()).toBe(true);
    // A file cannot be taken while it runs, a question registered for it is asked, and the refusal names it.
    expect(scope.hold(Symbol('open'))).toBe(false);
    expect(scope.memoryUnconfirmed()).toBe(true);
    scope.announceRefusal();
    expect(told).toHaveBeenLastCalledWith('heavy');
    release?.();
    release?.();
    expect(scope.heavyHeld()).toBe(false);
    expect(scope.memoryUnconfirmed()).toBe(false);
    const token = Symbol('open');
    expect(scope.hold(token)).toBe(true);
    // And heavy work cannot be taken while a file holds the page, except inside that file's own publication.
    expect(scope.holdHeavy('late composition')).toBeNull();
    scope.startDecoding(token, 'x.png');
    expect(scope.holdHeavy('late composition')).toBeNull();
    let inside: (() => void) | null = null;
    scope.delegate(
      token,
      () => true,
      () => {
        inside = scope.holdHeavy('own publication');
      }
    );
    expect(inside).not.toBeNull();
    (inside as unknown as () => void)();
    scope.release(token);
    const owner = {};
    scope.beginTopology(owner);
    expect(scope.holdHeavy('during a switch')).toBeNull();
    scope.endTopology(owner);
  });
});

it('refuses heavy admission until a failed-retirement question settles, including a reentrant probe', () => {
  const scope = createOpenPhysicalScope();
  let unresolved = true;
  const reentrant: Array<(() => void) | null> = [];
  const end = scope.registerQuestion('failed frame retirement', () => {
    reentrant.push(scope.holdHeavy('reentrant producer'));
    return unresolved;
  });
  expect(scope.holdHeavy('durable composition')).toBeNull();
  unresolved = false;
  const release = scope.holdHeavy('durable composition');
  expect(release).not.toBeNull();
  expect(scope.memoryUnconfirmed()).toBe(true);
  release?.();
  end();
  expect(reentrant).toEqual([null, null, null]);
  expect(scope.memoryUnconfirmed()).toBe(false);
});

it('takes heavy work once: a second is refused, so is a topology command, and the lanes are told exactly once when it ends (PEWORK-1908)', () => {
  const scope = createOpenPhysicalScope();
  const told = vi.fn();
  scope.watchIdle({}, told);
  const first = scope.holdHeavy('composition');
  expect(first).not.toBeNull();
  expect(scope.holdHeavy('another composition')).toBeNull();
  const switching = {};
  expect(scope.beginTopology(switching)).toBe(false);
  expect(scope.beginTopology(switching, 'release-only')).toBe(false);
  expect(scope.hold(Symbol('open'))).toBe(false);
  expect(scope.heavyHeld()).toBe(true);
  expect(told).not.toHaveBeenCalled();
  first?.();
  first?.();
  expect(told).toHaveBeenCalledTimes(1);
  expect(scope.heavyHeld()).toBe(false);
  expect(scope.beginTopology(switching)).toBe(true);
  scope.endTopology(switching);
});
