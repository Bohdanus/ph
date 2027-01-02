import { describe, expect, it, vi } from 'vitest';

import type { SessionObservation } from '../../engine/workspace/session-identity.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../util/constants.ts';
import type { EditorOperation } from '../editor-authority.ts';
import { sealHistoryIntent, type HistoryIntent } from '../history-intent.ts';
import {
  createHistoryCommandPorts,
  type HistoryCommandDeps,
  type HistoryWiringState,
} from '../history-command-ports.ts';
import { createHistoryItem } from '../history-utils.ts';
import type { ToolArgs } from '../tool-types.ts';

const opening = createHistoryItem({ actionName: OPEN_DOCUMENT_ACTION, layerId: 'layer-1' }, 'open');
const row = (id: string) =>
  createHistoryItem({ actionName: RENAME_LAYER_ACTION, layerId: 'layer-1', args: { name: id } }, id);

const textLayer = { id: 'text-1', source: { kind: 'tool', args: { toolName: 'text', text: 'hi' } } };
const draft = (extra: Record<string, unknown> = {}) =>
  ({ toolName: 'text', text: 'draft', rect: { x: 0, y: 0, width: 10, height: 10 }, ...extra }) as unknown as ToolArgs;

const stateOf = (overrides: Partial<HistoryWiringState> = {}): HistoryWiringState => ({
  documentId: 'doc-a',
  documentRevision: 4,
  branchRevision: 9,
  historyIndex: 3,
  history: [opening, row('a'), row('b'), row('c')],
  toolName: 'text',
  layers: { 'text-1': textLayer } as unknown as HistoryWiringState['layers'],
  ...overrides,
});

const observing = (overrides: Partial<SessionObservation> = {}): SessionObservation => ({
  sessionId: 'doc-a',
  revision: 4,
  branchRevision: 9,
  closed: false,
  active: true,
  activationEpoch: 7,
  ...overrides,
});

const operation = { owner: 'the operation' } as unknown as EditorOperation;

/** The dependencies over a mutable world: what the test changes is what each port then reads. */
function world(
  initial: { state?: HistoryWiringState; observation?: SessionObservation | null; args?: ToolArgs | null } = {}
) {
  const now = {
    state: initial.state ?? stateOf(),
    observation: initial.observation === undefined ? observing() : initial.observation,
    args: initial.args === undefined ? null : initial.args,
    mounted: true,
  };
  const commitText = vi.fn<HistoryCommandDeps['commitText']>(() => {
    now.args = null;
    return {} as HistoryWiringState['layers'];
  });
  const deps: HistoryCommandDeps = {
    hold: vi.fn(),
    owesMemory: vi.fn(() => false),
    attach: vi.fn(() => null),
    publish: vi.fn(),
    paint: { canvas: () => null, devicePixelRatio: () => 1, stamp: () => ({}) } as never,
    retryDisplayBacking: vi.fn(),
    requestRedraw: vi.fn(),
    notify: vi.fn(),
    showWaiting: vi.fn(),
    afterPublished: vi.fn(),
    waitOptions: { deadlineMs: 1000 } as never,
    isMounted: () => now.mounted,
    getCurrentState: () => now.state,
    observeLive: () => now.observation,
    currentArgs: () => now.args,
    commitText,
  };
  return { now, deps, commitText, ports: createHistoryCommandPorts(deps) };
}

/** The plan of the ports, or null when they refused: the reason is what the tests of the refusals look at. */
const planOf = (w: ReturnType<typeof world>, intent: HistoryIntent) => {
  const planned = w.ports.plan(intent);
  return planned === null || 'refused' in planned ? null : planned;
};

const intentFor = (w: ReturnType<typeof world>, ask: Parameters<typeof sealHistoryIntent>[0]): HistoryIntent => {
  const sealed = sealHistoryIntent(ask, w.now.state, w.now.observation);
  if (!sealed.ok) throw new Error(`not sealed: ${sealed.reason}`);
  return sealed.intent;
};

describe('the Text flush of a History command', () => {
  it('is nothing to do when there is no draft: true, and the owned leaf is never asked', () => {
    const w = world({ args: null });

    expect(w.ports.flushText(operation)).toBe(true);
    expect(w.commitText).not.toHaveBeenCalled();

    w.now.args = { toolName: 'text', text: '' } as unknown as ToolArgs;
    expect(w.ports.flushText(operation), 'a text tool without a rectangle is no draft').toBe(true);
    w.now.args = { toolName: 'brush' } as unknown as ToolArgs;
    expect(w.ports.flushText(operation), 'another tool is no Text draft').toBe(true);
    expect(w.commitText).not.toHaveBeenCalled();
  });

  it('commits the draft once through the owned leaf, as the exact operation and against the accepted layers it read', () => {
    const w = world({ args: draft() });

    expect(w.ports.flushText(operation)).toBe(true);

    expect(w.commitText).toHaveBeenCalledTimes(1);
    expect(w.commitText.mock.calls[0]![0], 'the exact operation, not an ambient one').toBe(operation);
    expect(w.commitText.mock.calls[0]![1], 'the accepted layers of the state it read').toBe(w.now.state.layers);
  });

  it('leaves a Text draft under another tool intact and ends the command', () => {
    const w = world({ args: draft(), state: stateOf({ toolName: 'brush' as HistoryWiringState['toolName'] }) });

    expect(w.ports.flushText(operation)).toBe(false);
    expect(w.commitText).not.toHaveBeenCalled();
  });

  it('leaves a draft whose layer is gone or is not a Text layer intact, because the commit would clear it', () => {
    const missing = world({ args: draft({ editingLayerId: 'gone' }) });
    const notText = world({
      args: draft({ editingLayerId: 'blank-1' }),
      state: stateOf({
        layers: { 'blank-1': { id: 'blank-1', source: { kind: 'blank' } } } as unknown as HistoryWiringState['layers'],
      }),
    });
    const otherSource = world({
      args: draft({ editingLayerId: 'text-1' }),
      state: stateOf({
        layers: {
          'text-1': { id: 'text-1', source: { kind: 'blank', args: { toolName: 'text' } } },
        } as unknown as HistoryWiringState['layers'],
      }),
    });
    const otherTool = world({
      args: draft({ editingLayerId: 'text-1' }),
      state: stateOf({
        layers: {
          'text-1': { id: 'text-1', source: { kind: 'tool', args: { toolName: 'brush' } } },
        } as unknown as HistoryWiringState['layers'],
      }),
    });
    const editing = world({ args: draft({ editingLayerId: 'text-1' }) });

    expect(missing.ports.flushText(operation)).toBe(false);
    expect(notText.ports.flushText(operation)).toBe(false);
    expect(
      otherSource.ports.flushText(operation),
      'a layer that merely has Text-shaped arguments is not a Text layer'
    ).toBe(false);
    expect(otherSource.commitText).not.toHaveBeenCalled();
    expect(otherTool.ports.flushText(operation), 'a tool layer of another tool is not a Text layer').toBe(false);
    expect(otherTool.commitText).not.toHaveBeenCalled();
    expect(missing.commitText).not.toHaveBeenCalled();
    expect(notText.commitText).not.toHaveBeenCalled();
    expect(editing.ports.flushText(operation), 'a Text layer that is being edited is committed').toBe(true);
    expect(editing.commitText).toHaveBeenCalledTimes(1);
  });

  it('ends the command when the owned leaf wrote nothing, or returned without consuming the draft', () => {
    const refused = world({ args: draft() });
    // It wrote nothing, but the draft is gone from the reading: only the answer of the leaf says it was refused.
    refused.commitText.mockImplementationOnce(() => {
      refused.now.args = null;
      return null;
    });
    const unconsumed = world({ args: draft() });
    unconsumed.commitText.mockImplementationOnce(() => ({}) as HistoryWiringState['layers']);

    expect(refused.ports.flushText(operation)).toBe(false);
    expect(unconsumed.ports.flushText(operation), 'the Text session is still active').toBe(false);
    expect(unconsumed.commitText).toHaveBeenCalledTimes(1);
  });

  it('does not swallow what the owned leaf throws', () => {
    const w = world({ args: draft() });
    w.commitText.mockImplementationOnce(() => {
      throw new Error('the commit threw');
    });

    expect(() => w.ports.flushText(operation)).toThrow('the commit threw');
  });
});

describe('the plan of a History command', () => {
  it('is the sealed intent resolved against the accepted state and the live session as they are now', () => {
    const w = world();
    const intent = intentFor(w, { kind: 'jump', historyId: 'a' });
    // A flush moved the cursor and the branch: the row is found by its id in the state as it is then.
    w.now.state = stateOf({ branchRevision: 10, historyIndex: 2, history: [opening, row('a'), row('text')] });
    w.now.observation = observing({ branchRevision: 10 });

    const made = planOf(w, intent);

    expect(made?.request).toEqual({ kind: 'jump', historyId: 'a' });
    expect(made?.base.branchRevision).toBe(10);
    expect(made?.base.history).toBe(w.now.state.history);
  });

  it('is the reason when the intent does not stand, one for each: a pruned row, a no-op, another activation, no session', () => {
    const w = world();
    const intent = intentFor(w, { kind: 'jump', historyId: 'a' });
    const toOpening = intentFor(w, { kind: 'jump', historyId: 'open' });

    w.now.state = stateOf({ history: [opening], historyIndex: 0 });
    expect(w.ports.plan(intent), 'pruned by the flush: the navigation is refused, not reinterpreted').toEqual({
      refused: 'missing',
    });
    w.now.state = stateOf({ historyIndex: 1 });
    expect(w.ports.plan(intent), 'the row is the cursor by now').toEqual({ refused: 'unchanged' });
    w.now.state = stateOf({ history: [{ ...opening, disabled: true }, row('a')], historyIndex: 1 });
    expect(w.ports.plan(toOpening), 'an opening row that was switched off').toEqual({ refused: 'protected' });
    w.now.state = stateOf();
    w.now.observation = observing({ activationEpoch: 8 });
    expect(w.ports.plan(intent), 'A to B to A').toEqual({ refused: 'stale' });
    w.now.observation = null;
    expect(w.ports.plan(intent), 'no live session').toEqual({ refused: 'stale' });
    w.now.observation = observing();
    w.now.state = stateOf({ history: [opening, row('a'), row('a')] });
    expect(w.ports.plan(intent), 'an id that is two rows is a timeline that is not coherent').toEqual({
      refused: 'incoherent',
    });
    expect(w.ports.plan({ ...intent, kind: 'redo' } as never), 'an intent that is not one').toEqual({
      refused: 'incoherent',
    });
  });
});

describe('the preflight before the Text flush', () => {
  it('is nothing while the intent stands, and writes nothing, whatever it asks', () => {
    const w = world({ args: draft() });
    const intent = intentFor(w, { kind: 'jump', historyId: 'a' });

    expect(w.ports.preflight?.(intent)).toBeNull();
    expect(w.commitText).not.toHaveBeenCalled();
    expect(w.ports.stillPlanned(planOf(w, intent)!), 'it made no plan of its own').toBe(true);
  });

  it('is the reason when the intent no longer stands, so that no draft is touched for it', () => {
    const w = world();
    const intent = intentFor(w, { kind: 'jump', historyId: 'a' });

    w.now.state = stateOf({ history: [opening], historyIndex: 0 });
    expect(w.ports.preflight?.(intent), 'gone').toBe('missing');
    w.now.state = stateOf({ historyIndex: 1 });
    expect(w.ports.preflight?.(intent), 'already the cursor: no Text draft is flushed for a redundant click').toBe(
      'unchanged'
    );
    w.now.state = stateOf();
    w.now.observation = observing({ activationEpoch: 8 });
    expect(w.ports.preflight?.(intent), 'another activation').toBe('stale');
  });
});

describe('a plan made after the own flush of the command', () => {
  it('holds against the state the flush left, and stops holding once the own publication of the command moves the accepted state', () => {
    const w = world({ args: draft() });
    const intent = intentFor(w, { kind: 'jump', historyId: 'a' });
    // The flush is the command's own accepted write: it appends a row, moves the cursor and the branch.
    w.commitText.mockImplementationOnce(() => {
      w.now.state = stateOf({
        branchRevision: 10,
        historyIndex: 4,
        history: [opening, row('a'), row('b'), row('c'), row('text')],
      });
      w.now.observation = observing({ branchRevision: 10 });
      w.now.args = null;
      return {} as HistoryWiringState['layers'];
    });
    expect(w.ports.flushText(operation)).toBe(true);

    const made = planOf(w, intent)!;

    expect(made, 'the original row, in the timeline the flush left').toBeTruthy();
    expect(w.ports.stillPlanned(made), 'the plan is made against the state after the flush').toBe(true);
    // The Store accepts the publication: the accepted state moves, and nothing may be put back over it.
    w.now.state = stateOf({ branchRevision: 11, historyIndex: 1, history: [opening, row('a')] });
    w.now.observation = observing({ branchRevision: 11 });
    expect(w.ports.stillPlanned(made)).toBe(false);
  });
});

describe('whether a plan still holds: the way back is judged by it', () => {
  const planned = () => {
    const w = world();
    const made = planOf(w, intentFor(w, { kind: 'jump', historyId: 'a' }))!;
    return { w, made };
  };

  it('holds while the Store lifetime, the activation and the accepted state are the ones it was made against', () => {
    const { w, made } = planned();

    expect(w.ports.stillPlanned(made)).toBe(true);
    // Reading the state again, even as a new object of the same rows, is the same accepted state.
    w.now.state = { ...w.now.state };
    expect(w.ports.stillPlanned(made)).toBe(true);
  });

  it('does not hold once the Store lifetime ended', () => {
    const { w, made } = planned();
    w.now.mounted = false;

    expect(w.ports.stillPlanned(made)).toBe(false);
  });

  it('does not hold once the accepted state moved: another revision, branch, cursor, or other rows', () => {
    for (const moved of [
      { documentRevision: 5 },
      { branchRevision: 10 },
      { historyIndex: 2 },
      { history: [opening, row('a'), row('b'), row('c')] },
      { documentId: 'doc-b' },
    ]) {
      const { w, made } = planned();
      // The rows are the same array unless the variant is about them: one field at a time is what moved.
      w.now.state = stateOf({ history: made.base.history, ...moved });
      expect(w.ports.stillPlanned(made), JSON.stringify(Object.keys(moved))).toBe(false);
    }
  });

  it('does not hold in another activation of the same ids (A to B to A), nor without a live session', () => {
    for (const changed of [
      observing({ activationEpoch: 8 }),
      observing({ active: false }),
      observing({ closed: true }),
      observing({ sessionId: 'doc-b' }),
      null,
    ]) {
      const { w, made } = planned();
      w.now.observation = changed;
      expect(w.ports.stillPlanned(made)).toBe(false);
    }
  });

  it('does not hold when the Workspace moved on beside a Store that did not: its revision or its branch alone', () => {
    for (const changed of [observing({ revision: 5 }), observing({ branchRevision: 10 })]) {
      const { w, made } = planned();
      // The Store still says what the plan was made against: only what the Workspace observes differs.
      w.now.observation = changed;
      expect(w.ports.stillPlanned(made), JSON.stringify(changed)).toBe(false);
    }
  });

  it("holds again when what the Workspace observes is the plan's once more, and for the same observation read anew", () => {
    const { w, made } = planned();
    w.now.observation = observing({ revision: 5 });
    expect(w.ports.stillPlanned(made)).toBe(false);
    w.now.observation = observing();
    expect(w.ports.stillPlanned(made)).toBe(true);
    w.now.observation = { ...observing() };
    expect(w.ports.stillPlanned(made)).toBe(true);
  });

  it('does not hold for a plan that these ports did not make, even over the same state', () => {
    const { w } = planned();
    const foreign = { base: { ...w.now.state }, request: { kind: 'jump', historyId: 'a' } } as never;

    expect(w.ports.stillPlanned(foreign)).toBe(false);
  });
});

describe('what is not decided here', () => {
  it("is the caller's: the page, the child, the Store, the canvas and the notices are the ones it gave", () => {
    const w = world();

    expect(w.ports.showWaiting).toBe(w.deps.showWaiting);
    expect(w.ports.afterPublished).toBe(w.deps.afterPublished);
    expect(w.ports.waitOptions).toBe(w.deps.waitOptions);
    expect(w.ports.hold).toBe(w.deps.hold);
    expect(w.ports.owesMemory).toBe(w.deps.owesMemory);
    expect(w.ports.attach).toBe(w.deps.attach);
    expect(w.ports.publish).toBe(w.deps.publish);
    expect(w.ports.paint).toBe(w.deps.paint);
    expect(w.ports.retryDisplayBacking).toBe(w.deps.retryDisplayBacking);
    expect(w.ports.requestRedraw).toBe(w.deps.requestRedraw);
    expect(w.ports.notify).toBe(w.deps.notify);
  });
});
