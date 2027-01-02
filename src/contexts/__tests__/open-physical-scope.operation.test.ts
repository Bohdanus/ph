/**
 * An operation holds the page for one semantic command (PEWORK-1672, PEMSG-10964, PEMSG-10978): it is taken before the command does
 * anything, it waits for an optional background holder without queueing behind anything else, and it ends on its own without ever
 * releasing the holder it waited for. Nothing here calls a History command: this is the page's contract, and the editor authority's
 * ownership of the one operation of a Store. No production code takes an operation yet.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEditorAuthority } from '../editor-authority.ts';
import {
  beginHeavyResource,
  createOpenPhysicalScope,
  openPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type HeldOperation,
  type OperationOutcome,
  type OperationRefusal,
  type OperationResult,
} from '../open-physical-scope.ts';

afterEach(() => {
  resetOpenPhysicalScopeForTests();
});

/** Enough turns for the page's microtask notices, which are two deep (the promotion, then the notice to the waiter). */
async function settle() {
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
}

function held(result: OperationResult | { refused: string }): HeldOperation {
  if (!('held' in result)) throw new Error(`the operation was refused: ${result.refused}`);
  return result.held;
}

function refusal(result: OperationResult | { refused: string }): string {
  if (!('refused' in result)) throw new Error('the operation was held');
  return result.refused;
}

function waiter(operation: HeldOperation) {
  const told: OperationOutcome[] = [];
  operation.whenReady((outcome) => told.push(outcome));
  return told;
}

describe('an operation that holds the page', () => {
  it('holds it at once when nothing else does: nothing else is admitted, and it lets go with one idle notice', async () => {
    const scope = createOpenPhysicalScope();
    const idle = vi.fn();
    scope.watchIdle({}, idle);
    const operation = held(scope.holdOperation('undo'));
    const told = waiter(operation);

    expect(operation.isHeld()).toBe(true);
    expect(operation.pending()).toBe(false);
    expect(operation.ready(), 'judged at its acquisition: nothing was earlier').toBe(true);
    expect(scope.heavyHeld()).toBe(true);
    expect(scope.holdHeavy('another producer')).toBeNull();
    expect(scope.hold(Symbol('open'))).toBe(false);
    expect(scope.beginTopology({}, 'release-only')).toBe(false);
    await settle();
    expect(told, 'told once that it may proceed').toEqual(['ready']);

    operation.release();
    expect(scope.heavyHeld()).toBe(false);
    expect(idle).toHaveBeenCalledTimes(1);
    operation.release();
    expect(idle, 'releasing twice is harmless').toHaveBeenCalledTimes(1);
    expect(operation.isHeld()).toBe(false);
  });

  it('says that an operation holds the page while it does, waiting or not, and not for other heavy work or after it ended', () => {
    const scope = createOpenPhysicalScope();
    expect(scope.operationHeld()).toBe(false);
    const earlier = scope.holdHeavy('background presentation', { optional: true });
    expect(scope.operationHeld(), 'heavy work is not an operation').toBe(false);
    const operation = held(scope.holdOperation('undo'));
    expect(operation.pending()).toBe(true);
    expect(scope.operationHeld(), 'a waiting operation holds the page').toBe(true);
    earlier?.();
    expect(operation.pending()).toBe(false);
    expect(scope.operationHeld()).toBe(true);
    operation.release();
    expect(scope.operationHeld()).toBe(false);
  });

  it("keeps saying it while a released operation still drains a child, and stops at the child's last finish", () => {
    const scope = openPhysicalScope();
    const operation = held(scope.holdOperation('undo'));
    const child = beginHeavyResource(operation.owner);
    expect(child).not.toBeNull();
    child?.start();

    operation.release();
    expect(operation.isHeld(), 'it has no authority left').toBe(false);
    expect(operation.ready()).toBe(false);
    expect(operation.pending()).toBe(false);
    expect(scope.operationHeld(), 'the page is not free while its child works').toBe(true);
    expect(scope.heavyHeld()).toBe(true);
    expect(refusal(scope.holdOperation('redo')), 'no second command meanwhile').toBe('operation');
    expect(scope.holdHeavy('export'), 'no producer meanwhile').toBeNull();
    expect(beginHeavyResource(operation.owner), 'no new child for the old command').toBeNull();
    expect(child?.current(), 'the child it has is no longer current').toBe(false);

    child?.finish();
    expect(scope.operationHeld()).toBe(false);
    expect(scope.heavyHeld()).toBe(false);
    expect(held(scope.holdOperation('redo')).ready(), 'a fresh command succeeds').toBe(true);
  });

  it('leaves the page at once when a waiting operation is released before any child, the earlier holder unchanged', () => {
    const scope = openPhysicalScope();
    const earlier = scope.holdHeavy('background presentation', { optional: true });
    const operation = held(scope.holdOperation('undo'));
    expect(operation.pending()).toBe(true);
    operation.release();
    expect(scope.operationHeld(), 'no child was ever attached: nothing drains').toBe(false);
    expect(scope.heavyHeld(), 'the earlier holder continues').toBe(true);
    earlier?.();
    expect(scope.heavyHeld()).toBe(false);
  });

  it('says it no more after a reset of the page', () => {
    const scope = createOpenPhysicalScope();
    held(scope.holdOperation('undo'));
    expect(scope.operationHeld()).toBe(true);
    resetOpenPhysicalScopeForTests(scope);
    expect(scope.operationHeld()).toBe(false);
  });

  it('attaches the children of a composer to its owner while it is active', () => {
    const scope = openPhysicalScope();
    const operation = held(scope.holdOperation('undo'));
    const child = beginHeavyResource(operation.owner);
    expect(child).not.toBeNull();
    child?.finish();
    operation.release();
    expect(beginHeavyResource(operation.owner), 'nothing is attached to a released operation').toBeNull();
  });

  it.each<[string, OperationRefusal, (scope: ReturnType<typeof createOpenPhysicalScope>) => void]>([
    ['another operation exists', 'operation', (scope) => void held(scope.holdOperation('first'))],
    ['heavy work that is not optional runs', 'heavy', (scope) => void scope.holdHeavy('export')],
    ['a topology command holds the page', 'topology', (scope) => void scope.beginTopology({}, 'release-only')],
    [
      'a file decodes',
      'custody',
      (scope) => {
        const token = Symbol('open');
        scope.hold(token);
        scope.startDecoding(token, 'photo.png');
      },
    ],
    ['unsettled memory is owed', 'debt', (scope) => void scope.retire({}, () => false)],
  ])('is refused, with its reason, while %s', (_what, reason, arrange) => {
    const scope = createOpenPhysicalScope();
    arrange(scope);
    expect(refusal(scope.holdOperation('undo'))).toBe(reason);
  });

  it('retries owed memory once before it refuses, and is not refused by a debt that settles', () => {
    const scope = createOpenPhysicalScope();
    let settles = false;
    scope.retire({}, () => settles);
    expect(refusal(scope.holdOperation('undo'))).toBe('debt');
    settles = true;
    const operation = held(scope.holdOperation('undo'));
    expect(operation.isHeld()).toBe(true);
  });

  it("is not refused by a release phase: that refusal is the Store's to make, it never starts a command inside one", () => {
    const scope = createOpenPhysicalScope();
    const end = scope.beginRelease();
    // A release phase is the Store's refusal to make (it never starts a command inside one); the page only answers for memory.
    expect(held(scope.holdOperation('undo')).isHeld()).toBe(true);
    end();
  });
});

describe('an operation that waits for an optional holder', () => {
  function pending() {
    const scope = openPhysicalScope();
    const idle = vi.fn();
    scope.watchIdle({}, idle);
    const optional = scope.holdHeavy('background presentation', { optional: true });
    if (!optional) throw new Error('the optional holder was refused');
    const operation = held(scope.holdOperation('undo'));
    const told = waiter(operation);
    return { scope, idle, optional, operation, told };
  }

  it('holds the page and is pending: no producer is admitted and no child is attached', async () => {
    const { scope, operation, told, optional } = pending();
    expect(operation.pending()).toBe(true);
    expect(scope.heavyHeld()).toBe(true);
    expect(scope.holdHeavy('another producer')).toBeNull();
    expect(scope.beginTopology({}, 'allocating')).toBe(false);
    expect(beginHeavyResource(operation.owner), 'a pending operation starts no native work').toBeNull();
    await settle();
    expect(told).toEqual([]);
    optional();
    operation.release();
  });

  it('is promoted when the holder lets go, told from a microtask, with no idle notice because the page is not idle', async () => {
    const { operation, told, optional, idle } = pending();
    optional();

    expect(operation.pending(), 'promoted at once').toBe(false);
    expect(told, 'but not told from inside the release of the holder').toEqual([]);
    await settle();
    expect(told).toEqual(['ready']);
    expect(idle, 'the page is still held').not.toHaveBeenCalled();
    const child = beginHeavyResource(operation.owner);
    expect(child).not.toBeNull();
    child?.finish();

    operation.release();
    expect(idle, 'it is idle when the operation lets go').toHaveBeenCalledTimes(1);
  });

  it('is cancelled by releasing it: only itself is removed, the holder it waited for stays, and its waiter is told', async () => {
    const { scope, operation, told, optional, idle } = pending();
    operation.release();

    expect(scope.heavyHeld(), 'the earlier holder is untouched').toBe(true);
    expect(idle).not.toHaveBeenCalled();
    await settle();
    expect(told).toEqual(['ended']);
    expect(scope.holdHeavy('another producer'), 'and still refuses others').toBeNull();
    optional();
    expect(idle).toHaveBeenCalledTimes(1);
    expect(held(scope.holdOperation('again')).isHeld(), 'a fresh operation may be taken afterwards').toBe(true);
  });

  it('is ended, and its waiter told, by a reset of the page', async () => {
    const { operation, told } = pending();
    resetOpenPhysicalScopeForTests();
    await settle();
    expect(told).toEqual(['ended']);
    expect(operation.isHeld()).toBe(false);
  });

  it('says so when unsettled memory is owed at promotion, and holds the page until it is released', async () => {
    const { scope, operation, told, optional } = pending();
    let settles = false;
    scope.retire({}, () => settles);
    optional();
    await settle();

    expect(told).toEqual(['debt']);
    expect(operation.isHeld()).toBe(true);
    expect(scope.heavyHeld()).toBe(true);
    operation.release();
    settles = true;
    scope.retryUnsettledMemory();
  });

  it('waits for a release callback that runs at promotion to end, then tells its waiter', async () => {
    const { scope, operation, told, optional } = pending();
    const end = scope.beginRelease();
    optional();
    await settle();
    expect(told, 'not while a release callback runs').toEqual([]);
    end();
    await settle();
    expect(told).toEqual(['ready']);
    operation.release();
  });

  it('is not ready while it waits, admits no child, and is ready only once the promotion was judged', async () => {
    const { operation, told, optional } = pending();
    expect(operation.ready()).toBe(false);
    expect(beginHeavyResource(operation.owner), 'no child while it waits').toBeNull();
    optional();
    // Promoted, and not yet judged: the debt is judged from a microtask.
    expect(operation.pending()).toBe(false);
    expect(operation.ready(), 'promoted is not judged').toBe(false);
    expect(beginHeavyResource(operation.owner), 'no child between the holder letting go and the judgement').toBeNull();
    await settle();

    expect(told).toEqual(['ready']);
    expect(operation.ready()).toBe(true);
    const child = beginHeavyResource(operation.owner);
    expect(child, 'a child once it was judged healthy').not.toBeNull();
    child?.finish();
    operation.release();
    expect(operation.ready()).toBe(false);
  });

  it('is never ready after a promotion that failed on a debt, not even once the debt has settled; a fresh command is', async () => {
    const { scope, operation, told, optional } = pending();
    let settles = false;
    scope.retire({}, () => settles);
    optional();
    await settle();
    expect(told).toEqual(['debt']);
    expect(operation.ready()).toBe(false);
    expect(beginHeavyResource(operation.owner), 'no child on a failed intent').toBeNull();

    settles = true;
    expect(scope.retryUnsettledMemory(), 'the debt has settled since').toBe(false);
    expect(operation.ready(), 'the intent that failed stays failed').toBe(false);
    expect(beginHeavyResource(operation.owner), 'a physical drain does not revive it').toBeNull();
    expect(operation.isHeld(), 'it holds the page until its command releases it').toBe(true);

    operation.release();
    const fresh = held(scope.holdOperation('undo again'));
    expect(fresh.ready()).toBe(true);
    const child = beginHeavyResource(fresh.owner);
    expect(child, 'a fresh command is explicit and may begin').not.toBeNull();
    child?.finish();
    fresh.release();
  });

  it('admits no child while a release callback runs after the promotion, and admits one when it is judged after it', async () => {
    const { scope, operation, optional } = pending();
    const end = scope.beginRelease();
    optional();
    await settle();
    expect(operation.ready(), 'not judged while a release runs').toBe(false);
    expect(beginHeavyResource(operation.owner)).toBeNull();

    end();
    await settle();
    expect(operation.ready()).toBe(true);
    beginHeavyResource(operation.owner)?.finish();
    operation.release();
  });

  it('does not keep a child that was admitted when the page was reset: the resource says it is no longer current', async () => {
    const { scope, operation, optional } = pending();
    optional();
    await settle();
    const child = beginHeavyResource(operation.owner);
    expect(child?.current()).toBe(true);
    resetOpenPhysicalScopeForTests(scope);
    expect(child?.current()).toBe(false);
    expect(operation.ready()).toBe(false);
  });

  it('refuses a second operation while the first one waits: there is one waiter, not a queue', () => {
    const { scope, operation, optional } = pending();
    expect(refusal(scope.holdOperation('second'))).toBe('operation');
    operation.release();
    optional();
  });

  it('tells a waiter that was added after it became ready, once, and a waiter of an ended operation that it ended', async () => {
    const scope = createOpenPhysicalScope();
    const operation = held(scope.holdOperation('undo'));
    const late = waiter(operation);
    await settle();
    expect(late).toEqual(['ready']);
    operation.release();
    const after = waiter(operation);
    await settle();
    expect(after).toEqual(['ended']);
    expect(late).toEqual(['ready']);
  });

  it('tells every waiter although one of them throws', async () => {
    const scope = createOpenPhysicalScope();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const operation = held(scope.holdOperation('undo'));
    const second = vi.fn();
    operation.whenReady(() => {
      throw new Error('a waiter failed');
    });
    operation.whenReady(second);
    await settle();
    expect(second).toHaveBeenCalledWith('ready');
    operation.release();
  });

  it('tells a waiter that the operation ended when it was released after the notice was queued, not that it may proceed', async () => {
    const { operation, told, optional } = pending();
    optional();
    // Queued behind the promotion, ahead of the notice that the promotion sends.
    queueMicrotask(() => operation.release());
    await settle();

    expect(operation.isHeld()).toBe(false);
    expect(told, 'a stale ready is not a grant').toEqual(['ended']);
  });

  it('tells a waiter that came after the debt was reported the same debt: a failed promotion does not become ready', async () => {
    const { scope, operation, told, optional } = pending();
    let settles = false;
    scope.retire({}, () => settles);
    optional();
    await settle();
    expect(told).toEqual(['debt']);

    const stillOwed = waiter(operation);
    await settle();
    expect(stillOwed, 'the debt is still owed').toEqual(['debt']);

    settles = true;
    expect(scope.retryUnsettledMemory(), 'the debt has settled since').toBe(false);
    const afterwards = waiter(operation);
    await settle();
    expect(afterwards, 'the promotion was judged once and is not judged again by a later observer').toEqual(['debt']);
    expect(told, 'and the first one is not told again').toEqual(['debt']);
    operation.release();
  });

  it('is not an optional holder: only a holder that said so is waited for', () => {
    const scope = createOpenPhysicalScope();
    scope.holdHeavy('background presentation');
    expect(refusal(scope.holdOperation('undo'))).toBe('heavy');
  });
});

describe('the editor authority and the operation of its Store', () => {
  function authorityOver() {
    const scope = createOpenPhysicalScope();
    return { scope, authority: createEditorAuthority(undefined, () => scope) };
  }

  it('gives a Store one operation at a time, whether it waits or not, and a new one once it ended', () => {
    const { authority } = authorityOver();
    const first = held(authority.holdOperation('undo'));
    expect(refusal(authority.holdOperation('redo'))).toBe('operation');
    first.release();
    expect(held(authority.holdOperation('redo')).isHeld()).toBe(true);
  });

  it('ends the operation when the Store unmounts: a waiter is told, the earlier holder is not released, and no new one is given', async () => {
    const { scope, authority } = authorityOver();
    const optional = scope.holdHeavy('background presentation', { optional: true });
    const operation = held(authority.holdOperation('undo'));
    const told = waiter(operation);
    expect(operation.pending()).toBe(true);

    authority.unmount();
    await settle();

    expect(told).toEqual(['ended']);
    expect(operation.isHeld()).toBe(false);
    expect(scope.heavyHeld(), 'the optional holder is still there').toBe(true);
    expect(refusal(authority.holdOperation('redo'))).toBe('unmounted');
    optional?.();
    expect(scope.heavyHeld()).toBe(false);
  });

  it('answers with the page: a heavy holder that is not optional refuses it, a topology command too', () => {
    const { scope, authority } = authorityOver();
    scope.holdHeavy('export');
    expect(refusal(authority.holdOperation('undo'))).toBe('heavy');
  });

  it('refuses, and keeps nothing held, when retrying owed memory unmounts the Store before the page answers', () => {
    const { scope, authority } = authorityOver();
    let tries = 0;
    scope.retire({}, () => {
      if (++tries === 1) return false;
      authority.unmount();
      return true;
    });

    expect(refusal(authority.holdOperation('undo'))).toBe('unmounted');
    expect(tries, 'the retry ran inside the acquisition').toBe(2);
    expect(scope.heavyHeld(), 'the operation that was just taken is not left holding the page').toBe(false);
    const another = scope.holdHeavy('another producer');
    expect(another, 'and another producer is admitted').not.toBeNull();
    another?.();
  });

  it('refuses when the Store was unmounted and mounted again meanwhile: the command belongs to the lifetime it began in', () => {
    const { scope, authority } = authorityOver();
    let tries = 0;
    scope.retire({}, () => {
      if (++tries === 1) return false;
      authority.unmount();
      authority.mount();
      return true;
    });

    expect(refusal(authority.holdOperation('undo'))).toBe('unmounted');
    expect(scope.heavyHeld()).toBe(false);
    expect(held(authority.holdOperation('undo')).isHeld(), 'a command of the new lifetime is granted').toBe(true);
  });
});

describe('the child of an operation and the way back (PEWORK-1672, P6.5 S3b)', () => {
  it('is false before the child starts, true from its start, and survives the release of its operation and owed memory, while `current` does not', () => {
    const scope = openPhysicalScope();
    const operation = held(scope.holdOperation('undo'));
    const child = beginHeavyResource(operation.owner)!;
    expect(child.settlementCurrent(), 'a child that never started has nothing to settle').toBe(false);
    child.start();
    expect(child.settlementCurrent()).toBe(true);
    expect(child.current()).toBe(true);

    let forgiven = false;
    scope.retire({ receipt: 'owed' }, () => forgiven);
    expect(child.current(), 'owed memory ends the right to start something').toBe(false);
    expect(child.settlementCurrent(), 'and not the right to put back').toBe(true);

    operation.release();
    expect(child.current(), 'a released operation has no forward authority').toBe(false);
    expect(child.settlementCurrent(), 'the page is still held for the way back').toBe(true);
    expect(scope.operationHeld()).toBe(true);
    forgiven = true;
    scope.retryUnsettledMemory();
    expect(scope.hasUnsettledMemory()).toBe(false);
  });

  it('is false for good once the child finishes or the page is reset, and one child finishing does not end another', () => {
    const scope = openPhysicalScope();
    const operation = held(scope.holdOperation('undo'));
    const first = beginHeavyResource(operation.owner)!;
    const second = beginHeavyResource(operation.owner)!;
    first.start();
    second.start();
    operation.release();

    first.finish();
    expect(first.settlementCurrent()).toBe(false);
    expect(second.settlementCurrent(), 'the other child still keeps the page').toBe(true);
    expect(scope.operationHeld()).toBe(true);

    resetOpenPhysicalScopeForTests();
    expect(second.settlementCurrent(), 'a reset page keeps nothing').toBe(false);
    expect(scope.operationHeld()).toBe(false);
  });

  it('permits nothing forward: asking does not start, attach or release anything, and a child that was not started cannot start after its operation ended', () => {
    const scope = openPhysicalScope();
    const operation = held(scope.holdOperation('undo'));
    const child = beginHeavyResource(operation.owner)!;
    operation.release();

    expect(child.settlementCurrent()).toBe(false);
    expect(() => child.start(), 'the release ended the right to start').toThrow('no live operation authority');
    expect(child.settlementCurrent(), 'asking and failing to start changed nothing').toBe(false);
    expect(scope.operationHeld(), 'the child still drains until it finishes').toBe(true);
    expect(beginHeavyResource(operation.owner), 'no new child for the ended command').toBeNull();
    child.finish();
    expect(scope.operationHeld()).toBe(false);
  });
});
