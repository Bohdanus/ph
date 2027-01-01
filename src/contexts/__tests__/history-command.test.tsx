/**
 * PEWORK-1672 (P6.5b), the History command of the host over the REAL Store, the real page scope and the real editor authority: admit
 * synchronously, wait for an earlier holder, look at debt before anything is written, flush Text once, plan, publish once with the
 * host's paint, and settle: the canvas is put back while the page is still held, then the page is released, then what it could not
 * do while held is retried. A refusal ends the intent; the next command is a fresh one.
 */
import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import * as durableCompositor from '../durable-compositor.ts';
import type { DurableComposite } from '../durable-compositor.ts';
import type { EditorAuthority, EditorOperation } from '../editor-authority.ts';
import { deriveSetDocumentFrameEntry } from '../history-adapter.ts';
import { createHistoryCommands, type HistoryCommandEnd, type HistoryCommandPorts } from '../history-command.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { MaterializedLayer } from '../materialization.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { StoreProvider, useStore, type HistoryPlan, type StoreData } from '../StoreContext.tsx';

const created = vi.hoisted(() => ({ authorities: [] as unknown[] }));
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  return {
    ...actual,
    createEditorAuthority: (...args: Parameters<typeof actual.createEditorAuthority>) => {
      const authority = actual.createEditorAuthority(...args);
      created.authorities.push(authority);
      return authority;
    },
  };
});

/** The one port of the replay the Store calls: it delegates to the real builder and records that it was asked. */
const replayProbe = vi.hoisted(() => ({ calls: 0, fail: undefined as unknown }));
vi.mock('../history-replay-build.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-replay-build.ts')>();
  return {
    ...actual,
    buildHistoryReplay: (input: Parameters<typeof actual.buildHistoryReplay>[0]) => {
      replayProbe.calls += 1;
      if (replayProbe.fail !== undefined) throw replayProbe.fail;
      return actual.buildHistoryReplay(input);
    },
  };
});

const layerId = 'layer-1';
const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x: 20, y: 10, width: 200, height: 150 };
const pos = { x: 0, y: 0, width: 100, height: 80 };

function layer(): Layer {
  return {
    ...createMockLayer({ id: layerId, pos, order: 0 }),
    bitmap: createMockImageBitmap(pos.width, pos.height),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
  };
}

/** What a click captures: the row to go to. It reaches `plan` as it was captured, whatever a later click does. */
type Intent = Readonly<{ historyId: string }>;
const toBaseline: Intent = { historyId: 'baseline' };

type Mounted = {
  store: () => StoreData;
  rendered: () => ReturnType<typeof useStore>[0];
  authority: EditorAuthority;
  unmount: () => void;
};

/** A mounted real Store with one document open and one accepted crop (the cursor is on it). */
function mountOpen(documentId = 'command-doc'): Mounted {
  const before = created.authorities.length;
  const ref: { current: ReturnType<typeof useStore> | null } = { current: null };
  const Probe = () => {
    const [store, dispatch] = useStore();
    useEffect(() => {
      ref.current = [store, dispatch];
    }, [store, dispatch]);
    return null;
  };
  const { unmount } = render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  const layers: LayersRecord = { [layerId]: layer() };
  const baseline: HistoryItem = {
    id: 'baseline',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: { layers, size, frame },
  };
  act(() => {
    ref.current![1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [baseline],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame },
      },
    });
  });
  const crop: HistoryItem = {
    id: `${documentId}-crop`,
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: frame, nextFrame: cropped },
  };
  act(() => {
    ref.current![1]({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { documentFrame: cropped, totalSize: { width: cropped.width, height: cropped.height } },
        historyItem: crop,
        durableEntry: deriveSetDocumentFrameEntry(crop, frame),
      },
    });
  });
  return {
    store: () => ref.current![0].getCurrentState(),
    rendered: () => ref.current![0],
    authority: created.authorities[before] as EditorAuthority,
    unmount,
  };
}

function composed() {
  const bitmap = createMockImageBitmap(pos.width, pos.height);
  const layers: Record<string, MaterializedLayer> = {
    [layerId]: {
      layerId,
      bitmap,
      bounds: pos,
      visible: true,
      opacity: 1,
      blendMode: 'source-over',
      lease: {
        key: `lease-${Math.random()}`,
        bitmap,
        byteSize: pos.width * pos.height * 4,
        metadata: pos,
        release: vi.fn(),
      },
    },
  };
  const composite: DurableComposite = {
    bitmap,
    frame,
    layers,
    takeLayers: vi.fn(() => ({ layers, release: vi.fn() })),
    release: vi.fn(),
  };
  return composite;
}

/** Memory an earlier command owes, as the page knows it; `settle` ends it. */
const forgiven: (() => void)[] = [];
function oweMemory() {
  let settled = false;
  forgiven.push(() => {
    settled = true;
  });
  pageView().retire({ receipt: 'an earlier command' }, () => settled);
  expect(pageView().hasUnsettledMemory(), 'the page owes memory').toBe(true);
  return {
    settle() {
      settled = true;
      pageView().retryUnsettledMemory();
      expect(pageView().hasUnsettledMemory(), 'the debt is settled').toBe(false);
    },
  };
}

/** A canvas whose width setter ignores writes after the first `after` that took (as a native port may); reads stay honest. */
function canvasWithWidthFault() {
  const canvas = document.createElement('canvas');
  canvas.width = cropped.width;
  canvas.height = cropped.height;
  const fault = { after: Infinity, taken: 0 };
  const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  Object.defineProperty(canvas, 'width', {
    configurable: true,
    get: () => real.get!.call(canvas),
    set: (value: number) => {
      if (fault.taken >= fault.after) return;
      fault.taken += 1;
      real.set!.call(canvas, value);
    },
  });
  return { canvas, fault };
}

function harness(overrides: Partial<HistoryCommandPorts<Intent>> = {}, canvas?: HTMLCanvasElement) {
  vi.spyOn(durableCompositor, 'composeDurableDocument').mockResolvedValue(composed());
  const mounted = mountOpen();
  const visible = canvas ?? document.createElement('canvas');
  if (!canvas) {
    visible.width = cropped.width;
    visible.height = cropped.height;
  }
  const calls = {
    flush: vi.fn((_operation: EditorOperation) => true),
    retryDisplayBacking: vi.fn(),
    requestRedraw: vi.fn(),
    notify: vi.fn(),
    afterPublished: vi.fn(),
    plan: vi.fn((intent: Readonly<Intent>): HistoryPlan => {
      const state = mounted.store();
      // The five things the plan was made against, copied: the state object itself is live and would follow a later write.
      const { documentId, documentRevision, branchRevision, historyIndex, history } = state;
      return {
        base: { documentId, documentRevision, branchRevision, historyIndex, history },
        request: { kind: 'jump', historyId: intent.historyId },
      };
    }),
    showWaiting: vi.fn(() => vi.fn()),
  };
  const ports: HistoryCommandPorts<Intent> = {
    hold: (label) => mounted.authority.holdOperation(label),
    owesMemory: () => pageView().hasUnsettledMemory(),
    flushText: calls.flush,
    plan: calls.plan,
    stillPlanned: (plan) => {
      const now = mounted.store();
      return (
        now.documentId === plan.base.documentId &&
        now.documentRevision === plan.base.documentRevision &&
        now.branchRevision === plan.base.branchRevision &&
        now.historyIndex === plan.base.historyIndex
      );
    },
    publish: (plan, operation, paint) => mounted.rendered().publishHistoryPlan(plan, operation, paint),
    paint: { canvas: () => visible, devicePixelRatio: () => 1 },
    showWaiting: calls.showWaiting,
    retryDisplayBacking: calls.retryDisplayBacking,
    requestRedraw: calls.requestRedraw,
    notify: calls.notify,
    afterPublished: calls.afterPublished,
    ...overrides,
  };
  const commands = createHistoryCommands<Intent>(ports);
  const press = async (label = 'Undo', intent: Intent = toBaseline): Promise<HistoryCommandEnd> => {
    let end: HistoryCommandEnd | undefined;
    await act(async () => {
      end = await commands.run(label, intent).done;
    });
    return end!;
  };
  return { mounted, visible, calls, commands, press, ports };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  replayProbe.calls = 0;
  replayProbe.fail = undefined;
});

afterEach(() => {
  cleanup();
  for (const forgive of forgiven.splice(0)) forgive();
  for (let i = 0; i < 3 && pageView().hasUnsettledMemory(); i++) pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  resetOpenPhysicalScopeForTests();
  created.authorities.length = 0;
});

describe('a command that publishes', () => {
  it('shows the target, releases the page, and then does what the page could not while it was held', async () => {
    const heldWhenRetried: boolean[] = [];
    const h = harness({
      retryDisplayBacking: () => {
        heldWhenRetried.push(pageView().operationHeld());
      },
    });
    const before = h.mounted.store();

    const end = await h.press();

    expect(end).toMatchObject({ status: 'published', paint: { state: 'accepted', copyGivenBack: true } });
    expect(h.mounted.store()).not.toBe(before);
    expect(h.mounted.store().historyIndex).toBe(0);
    expect([h.visible.width, h.visible.height], 'the canvas shows the first row').toEqual([frame.width, frame.height]);
    expect(pageView().operationHeld(), 'the page is free').toBe(false);
    expect(heldWhenRetried, 'the page is retried once, and only after it was released').toEqual([false]);
    expect(h.calls.flush, 'one Text flush').toHaveBeenCalledTimes(1);
    expect(h.calls.afterPublished).toHaveBeenCalledTimes(1);
    expect(h.calls.notify, 'a published command says nothing').not.toHaveBeenCalled();
    expect(h.calls.requestRedraw).not.toHaveBeenCalled();
    expect(replayProbe.calls).toBe(1);
    h.mounted.unmount();
  });

  it('does not show a waiting notice when nothing was earlier', async () => {
    const h = harness();
    await h.press();
    expect(h.calls.showWaiting).not.toHaveBeenCalled();
    h.mounted.unmount();
  });
});

describe('a command the Store refuses after the paint', () => {
  it('puts the canvas back while it still holds the page, then releases it, and says so once', async () => {
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness({
      // The drawing has drawn, and leaves memory owing: the Store refuses the publication after it.
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          const drawn = paint(layers, shown);
          expect([h.visible.width, h.visible.height], 'it did paint the target').toEqual([frame.width, frame.height]);
          debt = oweMemory();
          return drawn;
        }),
    });
    const before = h.mounted.store();

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'memory', paint: { state: 'restored' } });
    expect(h.mounted.store(), 'nothing was installed').toBe(before);
    expect([h.visible.width, h.visible.height], 'the canvas shows the accepted state again').toEqual([
      cropped.width,
      cropped.height,
    ]);
    expect(pageView().operationHeld()).toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    expect(h.calls.notify).toHaveBeenCalledTimes(1);
    expect(h.calls.notify).toHaveBeenCalledWith('memory');
    expect(h.calls.afterPublished).not.toHaveBeenCalled();
    debt?.settle();
    h.mounted.unmount();
  });

  it('leaves the canvas alone and asks for one redraw when the command ended inside the drawing', async () => {
    const h = harness({
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          const drawn = paint(layers, shown);
          operation.release();
          return drawn;
        }),
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'operation', paint: { state: 'left' } });
    expect([h.visible.width, h.visible.height], 'not written over').toEqual([frame.width, frame.height]);
    expect(h.calls.requestRedraw, 'the accepted state is drawn again, once').toHaveBeenCalledTimes(1);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    expect(h.calls.notify).toHaveBeenCalledWith('operation');
    h.mounted.unmount();
  });

  it('keeps the page and the copy when the canvas cannot be put back, refuses new commands, and recovers on request', async () => {
    const { canvas, fault } = canvasWithWidthFault();
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness(
      {
        publish: (plan, operation, paint) =>
          h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            // The width takes this paint's write and no other: putting back is not confirmed.
            fault.after = 1;
            const drawn = paint(layers, shown);
            debt = oweMemory();
            return drawn;
          }),
      },
      canvas
    );

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'recovery-required', paint: { state: 'kept' } });
    expect(h.commands.recovering()).toBe(true);
    expect(pageView().operationHeld(), 'the page is kept for the way back').toBe(true);
    expect(h.calls.retryDisplayBacking, 'and nothing that needs a free page is done').not.toHaveBeenCalled();
    expect(h.calls.notify).toHaveBeenCalledWith('recovery-required');

    const second = h.commands.run('Undo', toBaseline);
    expect(await second.done).toMatchObject({ status: 'refused', reason: 'recovery-required' });
    expect(replayProbe.calls, 'the second command started nothing').toBe(1);

    expect(h.commands.recover(), 'still refused').toEqual({ state: 'kept' });
    expect(h.commands.recovering()).toBe(true);
    fault.after = Infinity;
    expect(h.commands.recover()).toEqual({ state: 'restored' });
    expect([canvas.width, canvas.height]).toEqual([cropped.width, cropped.height]);
    expect(h.commands.recovering()).toBe(false);
    expect(pageView().operationHeld()).toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    expect(h.commands.recover(), 'nothing left to recover').toBeNull();
    debt?.settle();
    h.mounted.unmount();
  });

  it('still puts the canvas back and releases the page when the publication throws, and the throw is not swallowed', async () => {
    const h = harness({
      publish: async (_plan, _operation, paint) => {
        paint({ [layerId]: layer() }, frame);
        throw new Error('the publication failed');
      },
    });
    let failure: unknown;
    await act(async () => {
      await h.commands.run('Undo', toBaseline).done.catch((error: unknown) => (failure = error));
    });
    expect(failure).toEqual(new Error('the publication failed'));
    expect([h.visible.width, h.visible.height], 'the canvas is back').toEqual([cropped.width, cropped.height]);
    expect(pageView().operationHeld()).toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    h.mounted.unmount();
  });
});

describe('debt is looked at before anything is written, and a refusal ends the intent', () => {
  it('refuses at the hold when debt is owed, before any native work, and says so once', async () => {
    const h = harness();
    const debt = oweMemory();

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'debt' });
    expect(replayProbe.calls).toBe(0);
    expect(h.calls.flush).not.toHaveBeenCalled();
    expect(h.calls.plan).not.toHaveBeenCalled();
    expect(h.calls.notify).toHaveBeenCalledTimes(1);
    expect(pageView().operationHeld()).toBe(false);
    debt.settle();
    h.mounted.unmount();
  });

  it('refuses before the Text flush when debt appears after the page was granted: ready is not a grant', async () => {
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness({
      hold: (label) => {
        const result = h.mounted.authority.holdOperation(label);
        debt = oweMemory();
        return result;
      },
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'debt' });
    expect(h.calls.flush, 'no owned write follows debt').not.toHaveBeenCalled();
    expect(h.calls.plan).not.toHaveBeenCalled();
    expect(replayProbe.calls).toBe(0);
    expect(pageView().operationHeld(), 'the intent ended and released the page').toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    debt?.settle();
    h.mounted.unmount();
  });

  it('refuses before planning when debt appears during the Text flush', async () => {
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness({
      flushText: () => {
        debt = oweMemory();
        return true;
      },
    });
    const end = await h.press();
    expect(end).toMatchObject({ status: 'refused', reason: 'debt' });
    expect(h.calls.plan).not.toHaveBeenCalled();
    expect(replayProbe.calls).toBe(0);
    debt?.settle();
    h.mounted.unmount();
  });

  it('is three presses: the first is refused and keeps the state, the second meets the debt before any native work, the third navigates once', async () => {
    const h = harness();
    const before = h.mounted.store();
    replayProbe.fail = new Error('the comparison failed');

    const first = await h.press();
    expect(first).toMatchObject({ status: 'refused', reason: 'replay' });
    expect(first, 'it says what the replay failed of').toHaveProperty('failure', expect.anything());
    expect(h.mounted.store(), 'the current state is retained').toBe(before);
    expect(replayProbe.calls).toBe(1);
    expect([h.visible.width, h.visible.height]).toEqual([cropped.width, cropped.height]);

    // Memory is owed from here on, as an unsettled comparison leaves it, and it persists.
    replayProbe.fail = undefined;
    const debt = oweMemory();
    const second = await h.press();
    expect(second).toMatchObject({ status: 'refused', reason: 'debt' });
    expect(replayProbe.calls, 'no native work before the refusal').toBe(1);
    expect(h.mounted.store()).toBe(before);

    // An external or explicit retry settles it; the intent that was refused is not resumed by it.
    debt.settle();
    await act(async () => Promise.resolve());
    expect(replayProbe.calls).toBe(1);
    expect(h.mounted.store()).toBe(before);
    expect(pageView().operationHeld()).toBe(false);

    const third = await h.press();
    expect(third).toMatchObject({ status: 'published' });
    expect(replayProbe.calls, 'the third press is a fresh intent, and navigates once').toBe(2);
    expect(h.mounted.store().historyIndex).toBe(0);
    h.mounted.unmount();
  });

  it('ends with the Text flush refusing, before anything is planned', async () => {
    const h = harness({ flushText: () => false });
    const end = await h.press();
    expect(end).toMatchObject({ status: 'refused', reason: 'text' });
    expect(h.calls.plan).not.toHaveBeenCalled();
    expect(replayProbe.calls).toBe(0);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('ends with nothing to plan for: a target that is no longer there', async () => {
    const h = harness({ plan: () => null });
    const end = await h.press();
    expect(end).toMatchObject({ status: 'refused', reason: 'stale' });
    expect(replayProbe.calls).toBe(0);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });
});

describe('the wait for an earlier holder', () => {
  it('shows the waiting notice with Cancel, and Cancel ends only this command: the earlier holder and a fresh command are untouched', async () => {
    const h = harness();
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    expect(earlier).toBeTruthy();

    let run!: ReturnType<typeof h.commands.run>;
    act(() => {
      run = h.commands.run('Undo', toBaseline);
    });
    expect(h.calls.showWaiting).toHaveBeenCalledTimes(1);
    expect(h.calls.flush).not.toHaveBeenCalled();

    act(() => run.cancel());
    expect(await run.done).toMatchObject({ status: 'refused', reason: 'cancelled' });
    expect(h.calls.notify).toHaveBeenCalledWith('cancelled');
    expect(replayProbe.calls).toBe(0);

    // A late release of the earlier holder never resumes the cancelled command.
    earlier();
    await act(async () => Promise.resolve());
    expect(replayProbe.calls).toBe(0);
    expect(h.calls.flush).not.toHaveBeenCalled();

    const fresh = await h.press();
    expect(fresh).toMatchObject({ status: 'published' });
    expect(replayProbe.calls).toBe(1);
    h.mounted.unmount();
  });

  it('hides the waiting notice when the wait is over, and the command then runs under the same owner', async () => {
    const hide = vi.fn();
    const h = harness({ showWaiting: vi.fn(() => hide) });
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    let run!: ReturnType<typeof h.commands.run>;
    act(() => {
      run = h.commands.run('Undo', toBaseline);
    });
    expect(hide).not.toHaveBeenCalled();
    await act(async () => {
      earlier();
      await run.done;
    });
    expect(hide).toHaveBeenCalledTimes(1);
    expect(h.mounted.store().historyIndex).toBe(0);
    expect(replayProbe.calls).toBe(1);
    h.mounted.unmount();
  });

  it('ends with a deadline when the wait is not over in time, releasing only its own operation', async () => {
    let fire: (() => void) | undefined;
    const h = harness({
      waitOptions: {
        deadlineMs: 30_000,
        schedule: (_ms, fn) => {
          fire = fn;
          return () => undefined;
        },
      },
    });
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    let run!: ReturnType<typeof h.commands.run>;
    act(() => {
      run = h.commands.run('Undo', toBaseline);
    });
    act(() => fire!());
    expect(await run.done).toMatchObject({ status: 'refused', reason: 'deadline' });
    expect(replayProbe.calls).toBe(0);
    expect(h.calls.flush).not.toHaveBeenCalled();
    earlier();
    await act(async () => Promise.resolve());
    expect(replayProbe.calls, 'the earlier holder letting go does not resume it').toBe(0);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('ends with ended when the Store goes away while the command waits, and starts nothing', async () => {
    const h = harness();
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    let run!: ReturnType<typeof h.commands.run>;
    act(() => {
      run = h.commands.run('Undo', toBaseline);
    });
    act(() => h.mounted.unmount());
    const end = await run.done;
    expect(end).toMatchObject({ status: 'refused', reason: 'ended' });
    expect(h.calls.notify).toHaveBeenCalledWith('ended');
    expect(replayProbe.calls).toBe(0);
    expect(h.calls.flush).not.toHaveBeenCalled();
    earlier();
  });

  it('drops a second command while one runs, with a notice, and the first keeps exactly the intent it was given', async () => {
    const h = harness();
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    const intentA: Intent = { historyId: 'baseline' };
    const intentB: Intent = { historyId: 'command-doc-crop' };
    let first!: ReturnType<typeof h.commands.run>;
    act(() => {
      first = h.commands.run('Undo', intentA);
    });

    const second = h.commands.run('Redo', intentB);

    expect(await second.done).toMatchObject({ status: 'refused', reason: 'busy' });
    expect(h.calls.notify).toHaveBeenCalledWith('busy');
    expect(h.calls.plan, 'the dropped click planned nothing').not.toHaveBeenCalled();
    await act(async () => {
      earlier();
      await first.done;
    });
    expect(replayProbe.calls, 'only the first ran').toBe(1);
    expect(h.calls.plan).toHaveBeenCalledTimes(1);
    expect(h.calls.plan).toHaveBeenCalledWith(intentA);
    expect(
      h.mounted.store().historyIndex,
      'the first click went to its own row, not the one the dropped click asked for'
    ).toBe(0);
    h.mounted.unmount();
  });
});

describe('a port that throws does not leave the page or the command stuck', () => {
  it('keeps a published command published when the page cannot do what it retries after the release, reports it once, and lets the next command run', async () => {
    let failing = true;
    const h = harness({
      retryDisplayBacking: () => {
        if (failing) throw new Error('the display backing could not grow');
      },
    });

    const end = await h.press();

    expect(end, 'the accepted result is the result').toMatchObject({ status: 'published' });
    expect(h.mounted.store().historyIndex).toBe(0);
    expect(console.error).toHaveBeenCalledWith(
      'A History command could not retry the display backing',
      expect.any(Error)
    );
    expect(pageView().operationHeld(), 'the page was released first').toBe(false);

    failing = false;
    const next = await h.press('Redo', { historyId: 'command-doc-crop' });
    expect(next, 'not busy: the flag came back').toMatchObject({ status: 'published' });
    expect(h.mounted.store().historyIndex, 'one navigation').toBe(1);
    h.mounted.unmount();
  });

  it("keeps the Store's refusal when the display retry throws after it", async () => {
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness({
      retryDisplayBacking: () => {
        throw new Error('the display backing could not grow');
      },
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          const drawn = paint(layers, shown);
          debt = oweMemory();
          return drawn;
        }),
    });
    const before = h.mounted.store();

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'memory', paint: { state: 'restored' } });
    expect(h.mounted.store()).toBe(before);
    expect(pageView().operationHeld()).toBe(false);
    debt?.settle();
    h.mounted.unmount();
  });

  it('keeps the primary error of a publication that threw when the display retry throws too', async () => {
    const primary = new Error('the publication failed');
    const h = harness({
      retryDisplayBacking: () => {
        throw new Error('the display backing could not grow');
      },
      publish: async () => {
        throw primary;
      },
    });
    let failure: unknown;
    await act(async () => {
      await h.commands.run('Undo', toBaseline).done.catch((error: unknown) => (failure = error));
    });
    expect(failure, 'the identity of the primary error').toBe(primary);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('keeps the reason of a refusal when the notice that says it cannot be made', async () => {
    const h = harness({
      notify: () => {
        throw new Error('the notice could not be shown');
      },
    });
    const debt = oweMemory();

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'debt' });
    expect(console.error).toHaveBeenCalledWith('A History command could not say why it ended', expect.any(Error));
    debt.settle();
    h.mounted.unmount();
  });

  it('does not let a waiting notice that cannot be shown or hidden change how the wait ended', async () => {
    const shows = harness({
      showWaiting: () => {
        throw new Error('the notice could not be shown');
      },
    });
    const earlierShown = pageView().holdHeavy('a background presentation', { optional: true })!;
    let runShown!: ReturnType<typeof shows.commands.run>;
    act(() => {
      runShown = shows.commands.run('Undo', toBaseline);
    });
    await act(async () => {
      earlierShown();
      await runShown.done;
    });
    expect(await runShown.done).toMatchObject({ status: 'published' });
    shows.mounted.unmount();
    resetOpenPhysicalScopeForTests();

    const hides = harness({
      showWaiting: () => () => {
        throw new Error('the notice could not be hidden');
      },
    });
    const earlierHidden = pageView().holdHeavy('a background presentation', { optional: true })!;
    let runHidden!: ReturnType<typeof hides.commands.run>;
    act(() => {
      runHidden = hides.commands.run('Undo', toBaseline);
    });
    await act(async () => {
      earlierHidden();
      await runHidden.done;
    });
    expect(await runHidden.done).toMatchObject({ status: 'published' });
    expect(console.error).toHaveBeenCalledWith(
      'A History command could not hide the waiting notice',
      expect.any(Error)
    );
    hides.mounted.unmount();
  });

  it('still releases the page and puts the canvas back in recover() when the display retry throws', async () => {
    const { canvas, fault } = canvasWithWidthFault();
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness(
      {
        retryDisplayBacking: () => {
          throw new Error('the display backing could not grow');
        },
        publish: (plan, operation, paint) =>
          h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            fault.after = 1;
            const drawn = paint(layers, shown);
            debt = oweMemory();
            return drawn;
          }),
      },
      canvas
    );
    expect(await h.press()).toMatchObject({ reason: 'recovery-required' });
    fault.after = Infinity;

    expect(h.commands.recover(), 'the disposition survives the retry').toEqual({ state: 'restored' });

    expect([canvas.width, canvas.height]).toEqual([cropped.width, cropped.height]);
    expect(h.commands.recovering()).toBe(false);
    expect(pageView().operationHeld()).toBe(false);
    debt?.settle();
    h.mounted.unmount();
  });

  it('asks the owner again before the Text flush when it was revoked after the wait was ready', async () => {
    const h = harness({
      showWaiting: () => () => {
        // The Store goes away as the notice is hidden: after the ready notice, before the continuation that would flush.
        h.mounted.unmount();
      },
    });
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    let run!: ReturnType<typeof h.commands.run>;
    act(() => {
      run = h.commands.run('Undo', toBaseline);
    });
    await act(async () => {
      earlier();
      await run.done;
    });

    expect(await run.done).toMatchObject({ status: 'refused', reason: 'operation' });
    expect(h.calls.flush, 'no owned write with a revoked owner').not.toHaveBeenCalled();
    expect(h.calls.plan).not.toHaveBeenCalled();
    expect(replayProbe.calls).toBe(0);
  });

  it('hands the exact operation to the Text flush', async () => {
    let heldOperation: EditorOperation | undefined;
    const h = harness({
      hold: (label) => {
        const result = h.mounted.authority.holdOperation(label);
        if ('held' in result) heldOperation = result.held;
        return result;
      },
    });
    await h.press();
    expect(heldOperation).toBeDefined();
    expect(h.calls.flush).toHaveBeenCalledWith(heldOperation);
    h.mounted.unmount();
  });

  it("does not let the published state's own cleanup failing reject a published command, and reports it", async () => {
    const h = harness({
      afterPublished: () => {
        throw new Error('the preview layers could not be cleared');
      },
    });
    const end = await h.press();
    expect(end).toMatchObject({ status: 'published' });
    expect(console.error).toHaveBeenCalledWith(
      'A History command could not finish what belongs to the published state',
      expect.any(Error)
    );
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('ends a command that ended inside the drawing with its own answer when the redraw mark cannot be made', async () => {
    const h = harness({
      requestRedraw: () => {
        throw new Error('the mark could not be made');
      },
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          const drawn = paint(layers, shown);
          operation.release();
          return drawn;
        }),
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'operation', paint: { state: 'left' } });
    expect(console.error).toHaveBeenCalledWith(
      'A History command could not mark the accepted state to be drawn again',
      expect.any(Error)
    );
    expect(h.calls.notify).toHaveBeenCalledWith('operation');
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('asks for one redraw when the publication throws, whichever state the throw left', async () => {
    const h = harness({
      publish: async (_plan, _operation, paint) => {
        paint({ [layerId]: layer() }, frame);
        throw new Error('the publication failed');
      },
    });
    await act(async () => {
      await h.commands.run('Undo', toBaseline).done.catch(() => undefined);
    });
    expect(h.calls.requestRedraw).toHaveBeenCalledTimes(1);
    expect([h.visible.width, h.visible.height]).toEqual([cropped.width, cropped.height]);
    h.mounted.unmount();
  });

  it('releases the page in recover() when the redraw mark throws on a canvas the command no longer held', async () => {
    const { canvas, fault } = canvasWithWidthFault();
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness(
      {
        publish: (plan, operation, paint) =>
          h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            fault.after = 1;
            const drawn = paint(layers, shown);
            debt = oweMemory();
            return drawn;
          }),
        requestRedraw: () => {
          throw new Error('the mark could not be made');
        },
      },
      canvas
    );
    const end = await h.press();
    expect(end).toMatchObject({ reason: 'recovery-required' });
    expect(pageView().operationHeld()).toBe(true);

    // The operation ended by itself while the command kept it: the canvas is no longer the command's, and the mark throws.
    h.mounted.unmount();
    fault.after = Infinity;
    const recovered = h.commands.recover();

    expect(recovered).toMatchObject({ state: 'left' });
    expect(pageView().operationHeld(), 'the page is free').toBe(false);
    expect(h.commands.recovering()).toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    debt?.settle();
  });
});

describe('a paint that has nowhere to go, or nothing left to go for, is refused and changes nothing', () => {
  it('refuses with "paint" when there is no canvas, leaves the accepted state, history and leases as they were, and a fresh command on a canvas succeeds', async () => {
    const target = document.createElement('canvas');
    target.width = cropped.width;
    target.height = cropped.height;
    const surface: { canvas: HTMLCanvasElement | null } = { canvas: null };
    const h = harness({ paint: { canvas: () => surface.canvas, devicePixelRatio: () => 1 } });
    const before = h.mounted.store();
    const composite = vi.mocked(durableCompositor.composeDurableDocument);

    const first = await h.press();

    expect(first).toMatchObject({ status: 'refused', reason: 'paint', paint: { state: 'nothing-painted' } });
    expect(h.mounted.store(), 'the timeline did not move').toBe(before);
    expect(h.mounted.store().historyIndex).toBe(before.historyIndex);
    expect(h.calls.notify).toHaveBeenCalledWith('paint');
    expect(h.calls.afterPublished).not.toHaveBeenCalled();
    expect(pageView().operationHeld()).toBe(false);
    const composed = composite.mock.calls.length;

    // The next command is a fresh intent; the surface is there now.
    surface.canvas = target;
    const second = await h.press();
    expect(second).toMatchObject({ status: 'published' });
    expect(h.mounted.store().historyIndex).toBe(0);
    expect(composite.mock.calls.length, 'and it composed again, once').toBe(composed + 1);
    h.mounted.unmount();
  });

  it('writes nothing to a canvas when the accepted state is no longer the one the plan was made against, and asks with that plan', async () => {
    const stillPlanned = vi.fn((_plan: HistoryPlan) => false);
    const h = harness({ stillPlanned });
    const untouched = [h.visible.width, h.visible.height];
    const before = h.mounted.store();

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'paint', paint: { state: 'nothing-painted' } });
    expect(stillPlanned).toHaveBeenCalled();
    const asked = stillPlanned.mock.calls[0]![0];
    expect(asked).toBe(h.calls.plan.mock.results[0]!.value);
    expect([h.visible.width, h.visible.height], 'the canvas was never written').toEqual(untouched);
    expect(h.mounted.store()).toBe(before);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });
});
