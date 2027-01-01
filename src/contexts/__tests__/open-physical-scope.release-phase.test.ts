/**
 * The release phase of the page (PEWORK-1672, PEMSG-10872): while a release callback executes, in any Store of the page, no owner write
 * is admitted, no file takes custody and no allocating topology command begins.
 *
 * It is the page that knows, not a provider: a phase opened by one caller is seen by every other, and a retirement the scope itself
 * retries later is a phase too. Nothing here mounts a Store; the Store-level cases are in StoreContext.release-phase.test.tsx.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { finishDisposals } from '../disposal-errors.ts';
import { createEditorAuthority } from '../editor-authority.ts';
import {
  createOpenPhysicalScope,
  pageView,
  resetOpenPhysicalScopeForTests,
  type OpenPhysicalScope,
} from '../open-physical-scope.ts';
import type { Action, StoreData } from '../StoreContext.tsx';

const BOOM = new Error('release failed');

afterEach(() => {
  resetOpenPhysicalScopeForTests();
});

function scopeWithDecode(): { scope: OpenPhysicalScope; token: symbol } {
  const scope = createOpenPhysicalScope();
  const token = Symbol('decode');
  expect(scope.hold(token)).toBe(true);
  expect(scope.startDecoding(token, 'photo.png')).toBe(true);
  return { scope, token };
}

describe('a release phase', () => {
  it('is observed as a value while it is open and gone once it is closed, in any order and any number of times', () => {
    const scope = createOpenPhysicalScope();
    expect(scope.releaseExecuting()).toBe(false);
    const first = scope.beginRelease();
    const second = scope.beginRelease();
    expect(scope.releaseExecuting()).toBe(true);
    first();
    first();
    expect(scope.releaseExecuting()).toBe(true);
    second();
    expect(scope.releaseExecuting()).toBe(false);
  });

  it('refuses an owner write when nothing decodes, and admits it again when the phase ends', () => {
    const scope = createOpenPhysicalScope();
    expect(scope.admitsWrites()).toBe(true);
    const end = scope.beginRelease();
    expect(scope.admitsWrites()).toBe(false);
    end();
    expect(scope.admitsWrites()).toBe(true);
  });

  it('refuses a write made from a release that runs inside the publication of a decoding custody, whatever its delegation says', () => {
    const { scope, token } = scopeWithDecode();
    let inside: boolean | null = null;
    let outside: boolean | null = null;
    scope.delegate(
      token,
      () => true,
      () => {
        outside = scope.admitsWrites();
        scope.runRelease(() => {
          inside = scope.admitsWrites();
        });
      }
    );
    expect(outside).toBe(true);
    expect(inside).toBe(false);
  });

  it('does not refuse the heavy custody that the publication of an accepted edit takes while the edit is releasing', () => {
    // The Store takes the page for the presentation of an edit it accepted while that edit's release is still running (so that no
    // Open, Add or drop begins in between), and an Open's own publication does the same: heavy custody is physical memory, not a
    // Store write, so the phase must not take it away. The Store then starts no native work until the release has ended.
    const { scope, token } = scopeWithDecode();
    let heavy: unknown = null;
    scope.delegate(
      token,
      () => true,
      () => {
        scope.runRelease(() => {
          heavy = scope.holdHeavy('presentation of the accepted edit');
        });
      }
    );
    expect(heavy).not.toBeNull();
    (heavy as () => void)();
  });

  it('keeps a file from taking custody and an allocating topology command from beginning, and ends with the phase', () => {
    const scope = createOpenPhysicalScope();
    const end = scope.beginRelease();
    const token = Symbol('open');
    expect(scope.hold(token)).toBe(false);
    expect(scope.beginTopology({}, 'allocating')).toBe(false);
    end();
    expect(scope.hold(token)).toBe(true);
    scope.release(token);
    const owner = {};
    expect(scope.beginTopology(owner, 'allocating')).toBe(true);
    scope.endTopology(owner);
  });

  it('keeps a reservation from starting to decode while a release executes', () => {
    const scope = createOpenPhysicalScope();
    const token = Symbol('open');
    expect(scope.hold(token)).toBe(true);
    const end = scope.beginRelease();
    expect(scope.startDecoding(token, 'photo.png')).toBe(false);
    end();
    expect(scope.startDecoding(token, 'photo.png')).toBe(true);
  });

  it('lets a release-only topology command begin inside a release, as the retirement of a parked photo from one does', () => {
    const scope = createOpenPhysicalScope();
    const end = scope.beginRelease();
    const owner = {};
    expect(scope.beginTopology(owner, 'release-only')).toBe(true);
    scope.endTopology(owner);
    end();
  });

  it('is not left open by a callback that throws, and never touches what the callback was releasing', () => {
    const scope = createOpenPhysicalScope();
    expect(() =>
      scope.runRelease(() => {
        throw BOOM;
      })
    ).toThrow(BOOM);
    expect(scope.releaseExecuting()).toBe(false);
    expect(scope.admitsWrites()).toBe(true);
  });

  it('is cleared by a reset of the page, and a closer that arrives after it does nothing', () => {
    const scope = createOpenPhysicalScope();
    const stale = scope.beginRelease();
    resetOpenPhysicalScopeForTests(scope);
    expect(scope.releaseExecuting()).toBe(false);
    const fresh = scope.beginRelease();
    stale();
    expect(scope.releaseExecuting()).toBe(true);
    fresh();
    expect(scope.releaseExecuting()).toBe(false);
  });
});

describe('the notice that the page runs no release callback any more', () => {
  const flush = () =>
    new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });

  it('is given once the outermost phase has closed, from a microtask and not from inside the close', async () => {
    const scope = createOpenPhysicalScope();
    const told = vi.fn();
    scope.watchReleaseEnd(told);
    const outer = scope.beginRelease();
    const inner = scope.beginRelease();
    inner();
    await flush();
    expect(told, 'an outer phase is still open').not.toHaveBeenCalled();
    outer();
    expect(told, 'not while the caller of the close is still unwinding').not.toHaveBeenCalled();
    await flush();
    expect(told).toHaveBeenCalledTimes(1);
    expect(scope.releaseExecuting()).toBe(false);
  });

  it('is not given for a closer that has already closed, and not if a phase opened again before the microtask ran', async () => {
    const scope = createOpenPhysicalScope();
    const told = vi.fn();
    scope.watchReleaseEnd(told);
    const end = scope.beginRelease();
    end();
    end();
    const reopened = scope.beginRelease();
    await flush();
    expect(told, 'the page is busy again').not.toHaveBeenCalled();
    reopened();
    await flush();
    expect(told, 'told for the close that really ended it').toHaveBeenCalledTimes(1);
  });

  it('is given once for a closer that is closed twice', async () => {
    const scope = createOpenPhysicalScope();
    const told = vi.fn();
    scope.watchReleaseEnd(told);
    const end = scope.beginRelease();
    end();
    end();
    await flush();
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('is given when a release ends, also one that threw, and a watcher that throws does not keep the others from being told', async () => {
    const scope = createOpenPhysicalScope();
    const first = vi.fn(() => {
      throw BOOM;
    });
    const second = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    scope.watchReleaseEnd(first);
    scope.watchReleaseEnd(second);
    scope.runRelease(() => undefined);
    await flush();
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
    expect(() =>
      scope.runRelease(() => {
        throw BOOM;
      })
    ).toThrow(BOOM);
    await flush();
    expect(
      [first.mock.calls.length, second.mock.calls.length],
      'a throwing release ends its phase and is announced'
    ).toEqual([2, 2]);
  });

  it('is not given to a watcher that stopped watching, or after the page was reset', async () => {
    const scope = createOpenPhysicalScope();
    const stopped = vi.fn();
    const forgotten = vi.fn();
    scope.watchReleaseEnd(stopped)();
    scope.watchReleaseEnd(forgotten);
    scope.runRelease(() => undefined);
    resetOpenPhysicalScopeForTests();
    await flush();
    expect(stopped).not.toHaveBeenCalled();
    const page = vi.fn();
    pageView().watchReleaseEnd(page);
    pageView().runRelease(() => undefined);
    resetOpenPhysicalScopeForTests();
    await flush();
    expect(page, 'the reset forgot the watcher before the notice was due').not.toHaveBeenCalled();
  });
});

describe('the attempt of an exact retirement receipt', () => {
  it('runs as a release phase on the page: no owner write, no topology command of any kind, and none after it returns', () => {
    const scope = createOpenPhysicalScope();
    const seen: Record<string, unknown> = {};
    const receipt = {};
    expect(
      scope.retire(receipt, () => {
        seen.executing = scope.releaseExecuting();
        seen.writes = scope.admitsWrites();
        // Strict inside a receipt's own attempt, as it was before phases: not even a topology command that only releases.
        seen.releaseOnly = scope.beginTopology({}, 'release-only');
        return true;
      })
    ).toBe(true);
    expect(seen).toEqual({ executing: true, writes: false, releaseOnly: false });
    expect(scope.releaseExecuting()).toBe(false);
    expect(scope.admitsWrites()).toBe(true);
  });

  it('ends its phase when the attempt throws, and keeps the receipt owed so that a later retry may settle it', () => {
    const scope = createOpenPhysicalScope();
    const receipt = {};
    let failing = true;
    const attempt = () => {
      if (failing) throw BOOM;
      return true;
    };
    expect(scope.retire(receipt, attempt)).toBe(false);
    expect(scope.releaseExecuting()).toBe(false);
    expect(scope.admitsWrites()).toBe(true);
    // Owed, but not busy: nothing in the page stays refused for want of a completed failed attempt except what already was.
    expect(scope.hasUnsettledMemory()).toBe(true);
    failing = false;
    expect(scope.retryUnsettledMemory()).toBe(false);
    expect(scope.hasUnsettledMemory()).toBe(false);
  });

  it('refuses owner writes when a later retry runs the attempt, which is how a callback of an earlier provider reaches a new one', () => {
    const scope = createOpenPhysicalScope();
    const receipt = {};
    let calls = 0;
    let writesDuringRetry: boolean | null = null;
    expect(
      scope.retire(receipt, () => {
        calls++;
        if (calls === 1) throw BOOM;
        writesDuringRetry = scope.admitsWrites();
        return true;
      })
    ).toBe(false);
    expect(scope.admitsWrites()).toBe(true);
    expect(scope.retryUnsettledMemory()).toBe(false);
    expect(writesDuringRetry).toBe(false);
    expect(scope.admitsWrites()).toBe(true);
  });
});

describe('finishDisposals', () => {
  it('runs every step as a release phase of the page, and ends it before it throws', () => {
    const seen: boolean[] = [];
    const view = pageView();
    expect(() =>
      finishDisposals([
        () => {
          seen.push(view.releaseExecuting());
          throw BOOM;
        },
        () => {
          seen.push(view.releaseExecuting());
          seen.push(view.admitsWrites());
        },
      ])
    ).toThrow(BOOM);
    expect(seen).toEqual([true, true, false]);
    expect(view.releaseExecuting()).toBe(false);
    expect(view.admitsWrites()).toBe(true);
  });

  it('reports several failures together and still ends its phase', () => {
    expect(() =>
      finishDisposals([
        () => {
          throw BOOM;
        },
        () => {
          throw new Error('second');
        },
      ])
    ).toThrow(AggregateError);
    expect(pageView().releaseExecuting()).toBe(false);
  });
});

describe('the editor authority while a release executes', () => {
  const state = { documentId: 'doc-a' } as unknown as StoreData;
  const rename = { type: 'SET_FILE_NAME', payload: 'x.png' } as Action;
  const settle = {
    type: 'RELEASE_PARKED_DOCUMENT',
    payload: { documentId: 'doc-b', receipt: {} },
  } as unknown as Action;
  const retireParked = { kind: 'close', outgoing: state, targetId: 'doc-b', transition: 'parked' } as const;

  it('refuses an owner write that has no owner of its own, and admits a write that only gives something back', () => {
    const scope = createOpenPhysicalScope();
    const authority = createEditorAuthority(
      () => state,
      () => scope
    );
    expect(authority.admit(rename, state, true)).toBe(true);
    const end = scope.beginRelease();
    expect(authority.admit(rename, state, true)).toBe(false);
    expect(authority.admit(rename, state, false)).toBe(true);
    end();
    expect(authority.admit(rename, state, true)).toBe(true);
  });

  it('still lets a release-only settlement begin and be admitted once from a release, with the owner it delegated', () => {
    const scope = createOpenPhysicalScope();
    const authority = createEditorAuthority(
      () => state,
      () => scope
    );
    const end = scope.beginRelease();
    expect(authority.idle()).toBe(true);
    const owner = authority.acquire(retireParked);
    expect(owner).not.toBeNull();
    expect(owner!.delegate(settle, state)).toBe(true);
    expect(authority.admit(settle, state, false)).toBe(true);
    // Once: the exact action is spent, and a copy of it is not the delegation.
    expect(authority.admit(settle, state, false)).toBe(false);
    owner!.release();
    end();
  });

  it('begins no topology command at all inside the attempt of an exact retirement receipt', () => {
    const scope = createOpenPhysicalScope();
    const authority = createEditorAuthority(
      () => state,
      () => scope
    );
    let acquired: unknown = 'not asked';
    scope.retire({}, () => {
      acquired = authority.acquire(retireParked);
      return true;
    });
    expect(acquired).toBeNull();
  });
});
