import { describe, expect, it, vi } from 'vitest';
import { createEditorAuthority } from '../editor-authority.ts';
import { createOpenPhysicalScope } from '../open-physical-scope.ts';
import type { Action, StoreData } from '../StoreContext.tsx';

const state = (documentId: string): StoreData => ({ documentId }) as StoreData;
const add = (outgoing: StoreData, incomingId = 'b') => ({ kind: 'add' as const, outgoing, incomingId });

/** An authority and the page it shares with the others: one scope, as the app has, so nothing is a second lock. */
function pageWith(...count: number[]) {
  const scope = createOpenPhysicalScope();
  return { scope, authorities: count.map(() => createEditorAuthority(undefined, () => scope)) };
}

describe('one page, one holder: a topology command and an Open exclude each other (PEMSG-7995)', () => {
  it('refuses allocating topology during a retirement and until it drains, but admits a release-only parked Close', () => {
    const { scope, authorities } = pageWith(0, 1);
    const outgoing = state('a');
    const close = { kind: 'close' as const, outgoing, targetId: 'parked', transition: 'parked' as const };
    let ready = false;
    const receipt = {};
    expect(
      scope.retire(receipt, () => {
        expect(authorities[0].acquire(add(outgoing))).toBeNull();
        expect(authorities[1].acquire(close)).toBeNull();
        return ready;
      })
    ).toBe(false);
    expect(authorities[0].acquire(add(outgoing))).toBeNull();
    const retiring = authorities[1].acquire(close);
    expect(retiring).not.toBeNull();
    retiring?.release();
    ready = true;
    const next = authorities[0].acquire(add(outgoing));
    expect(next).not.toBeNull();
    next?.release();
  });

  it('refuses an Open hold while a topology command holds, and takes it again once that is released', () => {
    const { scope, authorities } = pageWith(0);
    const owner = authorities[0].acquire(add(state('a')))!;
    expect(scope.hold(Symbol('open'))).toBe(false);
    owner.release();
    expect(scope.hold(Symbol('open'))).toBe(true);
  });

  it('refuses a topology command while an Open reserves or decodes, whichever Store asks', () => {
    const { scope, authorities } = pageWith(0, 1);
    const token = Symbol('open');
    expect(scope.hold(token)).toBe(true);
    expect(authorities[0].acquire(add(state('a')))).toBeNull();
    expect(authorities[1].idle()).toBe(true);
    scope.startDecoding(token, 'x.png');
    expect(authorities[1].acquire(add(state('a')))).toBeNull();
    scope.release(token);
    expect(authorities[1].acquire(add(state('a')))).not.toBeNull();
  });

  it("lets the decoding custody's own publication take the page for the photo it produced, and nobody else", () => {
    const { scope, authorities } = pageWith(0);
    const token = Symbol('open');
    scope.hold(token);
    scope.startDecoding(token, 'x.png');
    let inside: unknown;
    scope.delegate(
      token,
      () => true,
      () => {
        inside = authorities[0].acquire(add(state('a')));
      }
    );
    expect(inside).not.toBeNull();
    expect(scope.hold(Symbol('second'))).toBe(false);
  });

  it('refuses a revoked or foreign section the page', () => {
    const { scope, authorities } = pageWith(0);
    const token = Symbol('open');
    scope.hold(token);
    scope.startDecoding(token, 'x.png');
    let revoked: unknown = 'unset';
    let foreign: unknown = 'unset';
    scope.delegate(
      token,
      () => false,
      () => {
        revoked = authorities[0].acquire(add(state('a')));
      }
    );
    scope.delegate(
      Symbol('forged'),
      () => true,
      () => {
        foreign = authorities[0].acquire(add(state('a')));
      }
    );
    expect([revoked, foreign]).toEqual([null, null]);
  });

  it('keeps two Stores of one page from both holding, and gives the page back when the holder unmounts', () => {
    const { scope, authorities } = pageWith(0, 1);
    authorities[0].acquire(add(state('a')));
    expect(authorities[1].acquire(add(state('a')))).toBeNull();
    expect(authorities[1].idle()).toBe(false);
    authorities[0].unmount();
    expect(scope.topologyHeld()).toBe(false);
    expect(authorities[1].acquire(add(state('a')))).not.toBeNull();
  });

  it('a stale release of an earlier owner does not give back a later one', () => {
    const { scope, authorities } = pageWith(0);
    const first = authorities[0].acquire(add(state('a')))!;
    first.release();
    const second = authorities[0].acquire(add(state('a')))!;
    first.release();
    expect(scope.topologyHeld()).toBe(true);
    second.release();
    expect(scope.topologyHeld()).toBe(false);
  });

  it('tells a lane that was refused for want of the page when the topology command gives it back', () => {
    const { scope, authorities } = pageWith(0);
    const told = vi.fn();
    scope.watchIdle({}, told);
    const owner = authorities[0].acquire(add(state('a')))!;
    expect(scope.hold(Symbol('refused'))).toBe(false);
    owner.release();
    owner.release();
    expect(told).toHaveBeenCalledTimes(1);
  });

  it("refuses another Store's independent write while a topology command holds the page, and admits the holder's own action (PEMSG-8103)", () => {
    const { authorities } = pageWith(0, 1);
    const before = state('a');
    const owner = authorities[0].acquire(add(before))!;
    const edit: Action = { type: 'SET_FILE_NAME', payload: 'x' };
    expect(authorities[1].admit(edit, state('b'), true)).toBe(false);
    // Read-only and cleanup (non-owner) writes of the other Store are not independent edits.
    expect(authorities[1].admit(edit, state('b'), false)).toBe(true);
    const action: Action = {
      type: 'REPLACE_DOCUMENT',
      payload: { documentId: 'b', retainOutgoing: true, updates: {}, history: [] },
    };
    expect(owner.delegate(action, before)).toBe(true);
    expect(authorities[0].admit(action, before, true)).toBe(true);
    owner.release();
    expect(authorities[1].admit(edit, state('b'), true)).toBe(true);
  });

  it("a reservation's own publication cannot take the page for a topology command, only a decoding custody's can", () => {
    const { scope, authorities } = pageWith(0);
    const token = Symbol('new');
    scope.hold(token);
    let reserved: unknown = 'unset';
    scope.delegate(
      token,
      () => true,
      () => {
        reserved = authorities[0].acquire(add(state('a')));
      }
    );
    expect(reserved).toBeNull();
    scope.startDecoding(token, 'x.png');
    let decoding: unknown = 'unset';
    scope.delegate(
      token,
      () => true,
      () => {
        decoding = authorities[0].acquire(add(state('a')));
      }
    );
    expect(decoding).not.toBeNull();
  });
});
