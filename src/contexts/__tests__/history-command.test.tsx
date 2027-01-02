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
import { beginHeavyResource, pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { markPaintedDocument, paintedDocument, presentationUnavailable } from '../painted-document.ts';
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
  /** Whether the Store of this mount is still mounted: what the wiring's `stillPlanned` asks beside the accepted state. */
  live: () => boolean;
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
  let live = true;
  return {
    live: () => live,
    store: () => ref.current![0].getCurrentState(),
    rendered: () => ref.current![0],
    authority: created.authorities[before] as EditorAuthority,
    unmount: () => {
      live = false;
      unmount();
    },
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
        mounted.live() &&
        now.documentId === plan.base.documentId &&
        now.documentRevision === plan.base.documentRevision &&
        now.branchRevision === plan.base.branchRevision &&
        now.historyIndex === plan.base.historyIndex
      );
    },
    attach: (operation) => beginHeavyResource(operation.owner),
    publish: (plan, operation, paint) => mounted.rendered().publishHistoryPlan(plan, operation, paint),
    paint: { canvas: () => visible, devicePixelRatio: () => 1, stamp: () => ({}) },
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

  it('puts the canvas back, from the rollback authority alone, when the command ended inside the drawing', async () => {
    const h = harness({
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          const drawn = paint(layers, shown);
          operation.release();
          return drawn;
        }),
    });

    const end = await h.press();

    // The command's own authority ended, the page did not: the child keeps the way back, and nothing forward is done.
    expect(end).toMatchObject({ status: 'refused', reason: 'operation', paint: { state: 'restored' } });
    expect([h.visible.width, h.visible.height], 'the old pixels are back').toEqual([cropped.width, cropped.height]);
    expect(h.calls.requestRedraw, 'nothing to draw again').not.toHaveBeenCalled();
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    expect(h.calls.notify).toHaveBeenCalledWith('operation');
    expect(pageView().operationHeld(), 'the page is free').toBe(false);
    h.mounted.unmount();
  });

  it('leaves the canvas alone and asks for one redraw when the accepted state moved on inside the drawing', async () => {
    let moved = false;
    const h = harness({
      stillPlanned: () => !moved,
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          const drawn = paint(layers, shown);
          // After the host's own look: the command ended and the Store lifetime, the activation or the state the plan was made
          // against is gone, so the Store refuses and the way back has nothing left to put back on.
          operation.release();
          moved = true;
          return drawn;
        }),
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', paint: { state: 'left', restore: 'not-current' } });
    expect([h.visible.width, h.visible.height], 'not written over').toEqual([frame.width, frame.height]);
    expect(h.calls.requestRedraw, 'the accepted state is drawn again, once').toHaveBeenCalledTimes(1);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    expect(pageView().operationHeld(), 'the page is free').toBe(false);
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

  it('ends with the reason the plan gives, one for each, and leaves an accepted Text flush accepted', async () => {
    for (const reason of ['missing', 'unchanged', 'protected', 'incoherent'] as const) {
      const h = harness({ plan: () => ({ refused: reason }) });

      const end = await h.press();

      expect(end, reason).toMatchObject({ status: 'refused', reason });
      expect(
        h.calls.flush,
        'the flush ran once, and is not undone by a navigation that was refused'
      ).toHaveBeenCalledTimes(1);
      expect(h.calls.notify).toHaveBeenCalledTimes(1);
      expect(h.calls.notify).toHaveBeenCalledWith(reason);
      expect(replayProbe.calls).toBe(0);
      expect(pageView().operationHeld()).toBe(false);
      h.mounted.unmount();
      cleanup();
    }
  });

  it('judges the intent before the Text flush, and a refusal there touches no draft', async () => {
    const preflight = vi.fn((): 'unchanged' | null => 'unchanged');
    const h = harness({ preflight });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'unchanged' });
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(preflight.mock.calls[0]).toEqual([toBaseline]);
    expect(h.calls.flush, 'no Text effect for a click that is not a command').not.toHaveBeenCalled();
    expect(h.calls.plan).not.toHaveBeenCalled();
    expect(h.calls.notify).toHaveBeenCalledWith('unchanged');
    expect(replayProbe.calls).toBe(0);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('goes on to the flush and the plan when the preflight has nothing to say, each once', async () => {
    const preflight = vi.fn((): null => null);
    const h = harness({ preflight });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'published' });
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(h.calls.flush).toHaveBeenCalledTimes(1);
    expect(h.calls.plan).toHaveBeenCalledTimes(1);
    h.mounted.unmount();
  });

  it('asks the lifetime again after the preflight: a dispose inside it starts no flush', async () => {
    const h = harness({
      preflight: () => {
        h.commands.dispose();
        return null;
      },
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
    expect(h.calls.flush).not.toHaveBeenCalled();
    expect(h.calls.plan).not.toHaveBeenCalled();
    expect(h.calls.notify).not.toHaveBeenCalled();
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

  it('ends a command that lost the canvas inside the drawing with its own answer when the redraw mark cannot be made', async () => {
    let moved = false;
    const h = harness({
      stillPlanned: () => !moved,
      requestRedraw: () => {
        throw new Error('the mark could not be made');
      },
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          const drawn = paint(layers, shown);
          operation.release();
          moved = true;
          return drawn;
        }),
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', paint: { state: 'left' } });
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
    const h = harness({ paint: { canvas: () => surface.canvas, devicePixelRatio: () => 1, stamp: () => ({}) } });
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

describe('the way back outlives the command that made the paint', () => {
  /**
   * A command whose paint the Store then refuses (memory is owed after the drawing) and whose putting back cannot be confirmed: the
   * width of the canvas takes the paint's write and no other, until the fault is lifted.
   */
  function kept(overrides: Partial<HistoryCommandPorts<Intent>> = {}) {
    const { canvas, fault } = canvasWithWidthFault();
    const state = {
      canvas,
      operation: undefined as EditorOperation | undefined,
      debt: undefined as ReturnType<typeof oweMemory> | undefined,
      armed: true,
      moved: false,
      /** What the canvas is meant to show: the owner's stamp, asked before the paint. */
      stamp: { meant: 'the accepted state before the command' } as object,
    };
    const h = harness(
      {
        paint: { canvas: () => state.canvas, devicePixelRatio: () => 1, stamp: () => state.stamp },
        stillPlanned: (plan) =>
          !state.moved &&
          h.mounted.live() &&
          h.mounted.store().documentId === plan.base.documentId &&
          h.mounted.store().historyIndex === plan.base.historyIndex,
        publish: (plan, operation, paint) => {
          state.operation = operation;
          return h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            if (state.armed) fault.after = 1;
            const drawn = paint(layers, shown);
            if (state.armed) state.debt = oweMemory();
            return drawn;
          });
        },
        ...overrides,
      },
      canvas
    );
    const geometry = (target: HTMLCanvasElement) => [target.width, target.height];
    return { h, fault, state, geometry };
  }

  it('ends its own operation when the canvas cannot be put back, and the child alone keeps the page', async () => {
    const { h, state } = kept();

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'recovery-required', paint: { state: 'kept' } });
    expect(state.operation?.isHeld(), 'the command has no authority left').toBe(false);
    expect(state.operation?.admits()).toBe(false);
    expect(state.operation?.ready()).toBe(false);
    expect(pageView().operationHeld(), 'but the page is not free').toBe(true);
    expect(h.mounted.authority.holdOperation('another')).toMatchObject({ refused: 'operation' });
    expect(h.commands.recovering()).toBe(true);
    expect(await h.commands.run('Undo', toBaseline).done).toMatchObject({ reason: 'recovery-required' });
    expect(replayProbe.calls, 'nothing else started').toBe(1);
    state.debt?.settle();
    h.mounted.unmount();
  });

  it('retries from the rollback authority alone: no new surface, the command never admitted again, and the page let go once', async () => {
    const { h, fault, state, geometry } = kept();
    await h.press();
    const made = vi.spyOn(document, 'createElement');

    expect(h.commands.recover(), 'still refused').toEqual({ state: 'kept' });
    expect(h.commands.recovering()).toBe(true);
    expect(pageView().operationHeld()).toBe(true);
    fault.after = Infinity;
    expect(h.commands.recover()).toEqual({ state: 'restored' });

    expect(
      made.mock.calls.filter(([tag]) => tag === 'canvas'),
      'nothing was allocated to put it back'
    ).toHaveLength(0);
    expect(geometry(state.canvas)).toEqual([cropped.width, cropped.height]);
    expect(state.operation?.admits(), 'the ended command was never asked to write again').toBe(false);
    expect(pageView().operationHeld()).toBe(false);
    expect(h.commands.recovering()).toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    expect(h.calls.requestRedraw, 'the old pixels are back: nothing to draw').not.toHaveBeenCalled();
    expect(h.commands.recover(), 'nothing left to recover').toBeNull();
    state.debt?.settle();
    h.mounted.unmount();
  });

  it('lets a fresh command run after the recovery, with its own owner', async () => {
    const { h, fault, state } = kept();
    await h.press();
    fault.after = Infinity;
    expect(h.commands.recover()).toEqual({ state: 'restored' });
    state.debt?.settle();
    state.armed = false;

    const end = await h.press();

    expect(end).toMatchObject({ status: 'published' });
    expect(pageView().operationHeld()).toBe(false);
    expect(h.mounted.store().historyIndex).toBe(0);
    h.mounted.unmount();
  });

  it.each([
    ['its Store was unmounted', (k: ReturnType<typeof kept>) => k.h.mounted.unmount()],
    [
      'the page was reset',
      () => {
        resetOpenPhysicalScopeForTests();
      },
    ],
    [
      'the accepted state moved on',
      (k: ReturnType<typeof kept>) => {
        k.state.moved = true;
      },
    ],
    [
      'the visible canvas is another one',
      (k: ReturnType<typeof kept>) => {
        const other = document.createElement('canvas');
        other.width = 7;
        other.height = 5;
        k.state.canvas = other;
      },
    ],
  ])("never writes over what is no longer the command's: %s", async (_name, end) => {
    const k = kept();
    const { h, fault, state, geometry } = k;
    const original = state.canvas;
    await h.press();
    const after = geometry(original);
    end(k);
    fault.after = Infinity;

    expect(h.commands.recover(), 'a write would have succeeded, and none is made').toEqual({
      state: 'left',
      restore: 'not-current',
    });

    expect(geometry(original), 'the canvas of the command is as the failed paint left it').toEqual(after);
    expect(presentationUnavailable(original)?.expected, 'and it still says it is not the accepted presentation').toBe(
      state.stamp
    );
    if (state.canvas !== original) {
      expect(geometry(state.canvas), 'the other canvas is untouched').toEqual([7, 5]);
      expect(presentationUnavailable(state.canvas), 'and is not marked').toBeNull();
    }
    expect(h.calls.requestRedraw, 'the accepted state is drawn again, once').toHaveBeenCalledTimes(1);
    expect(pageView().operationHeld()).toBe(false);
    expect(h.commands.recovering()).toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    state.debt?.settle();
  });

  it('allows one attempt at a time: a report made during the attempt that asks again is told it is kept', async () => {
    const { h, state } = kept();
    await h.press();
    const inner: unknown[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {
      inner.push(h.commands.recover());
    });

    expect(h.commands.recover()).toEqual({ state: 'kept' });

    expect(inner.length, 'the attempt reported').toBeGreaterThan(0);
    expect(inner.every((answer) => JSON.stringify(answer) === JSON.stringify({ state: 'kept' }))).toBe(true);
    expect(inner.length, 'and the reports did not cascade').toBeLessThan(4);
    expect(h.commands.recovering()).toBe(true);
    state.debt?.settle();
    h.commands.dispose();
    h.mounted.unmount();
  });

  it('says the canvas is unavailable before the command ends, and the rollback that puts the old pixels back ends it', async () => {
    let issued: EditorOperation | undefined;
    let atRelease: unknown = 'not released';
    const k: ReturnType<typeof kept> = kept({
      hold: (label) => {
        const result = k.h.mounted.authority.holdOperation(label);
        if (!('held' in result)) return result;
        const real = result.held;
        issued = real;
        return {
          held: {
            ...real,
            release: () => {
              atRelease = presentationUnavailable(k.state.canvas);
              real.release();
            },
          },
        };
      },
      publish: (plan, _operation, paint) => {
        k.state.operation = issued;
        return k.h.mounted.rendered().publishHistoryPlan(plan, issued!, (layers, shown) => {
          k.fault.after = 1;
          const drawn = paint(layers, shown);
          k.state.debt = oweMemory();
          return drawn;
        });
      },
    });
    markPaintedDocument(k.state.canvas, 'command-doc');
    const before = paintedDocument(k.state.canvas);

    const end = await k.h.press();

    expect(end).toMatchObject({ reason: 'recovery-required', paint: { state: 'kept' } });
    expect(atRelease, 'marked before the rejected owner ended').toMatchObject({
      unavailable: true,
      expected: k.state.stamp,
    });
    expect(presentationUnavailable(k.state.canvas)?.expected).toBe(k.state.stamp);
    expect(paintedDocument(k.state.canvas), 'no paint is believed').toBeNull();

    k.fault.after = Infinity;
    expect(k.h.commands.recover()).toEqual({ state: 'restored' });

    expect(presentationUnavailable(k.state.canvas), 'the exact preceding record is back').toBeNull();
    expect(paintedDocument(k.state.canvas)).toBe(before);
    k.state.debt?.settle();
    k.h.mounted.unmount();
  });

  it('marks nothing on a command that published, and a dispose does not end the mark of one that was kept', async () => {
    const fine = harness();
    expect(await fine.press()).toMatchObject({ status: 'published' });
    expect(presentationUnavailable(fine.visible)).toBeNull();
    fine.mounted.unmount();
    cleanup();

    const k = kept();
    await k.h.press();
    const record = presentationUnavailable(k.state.canvas);
    expect(record).not.toBeNull();
    k.h.commands.dispose();
    expect(presentationUnavailable(k.state.canvas), 'still not the accepted presentation').toBe(record);
    k.state.debt?.settle();
    k.h.mounted.unmount();
  });

  describe("dispose: the end of the runner's lifetime", () => {
    /** The one private copy of what the canvas showed: every surface the native port makes is seen here. */
    function trackCopies() {
      const copies: { width: number; height: number }[] = [];
      const Native = globalThis.OffscreenCanvas;
      vi.stubGlobal(
        'OffscreenCanvas',
        class extends Native {
          constructor(width: number, height: number) {
            super(width, height);
            copies.push(this);
          }
        }
      );
      return copies;
    }
    // A copy that was made and is now empty: an empty list proves nothing, so it is not "retired".
    const retired = (copies: { width: number; height: number }[]) =>
      copies.length > 0 && copies.every((copy) => copy.width === 0 && copy.height === 0);

    it('gives up what cannot be put back and lets the page go, saying, drawing and retrying nothing on a lifetime that is over', async () => {
      const copies = trackCopies();
      try {
        const { h, state } = kept();
        await h.press();
        expect(
          copies.some((copy) => copy.width > 0),
          'the copy is held until the owner goes'
        ).toBe(true);
        const said = h.calls.notify.mock.calls.length;

        h.commands.dispose();

        expect(retired(copies), 'the copy of the canvas is retired').toBe(true);
        expect(h.commands.recovering()).toBe(false);
        expect(h.commands.recover(), 'the copy is given up: nothing to recover').toBeNull();
        expect(pageView().operationHeld()).toBe(false);
        expect(h.calls.requestRedraw, "the canvas is not the new lifetime's to draw").not.toHaveBeenCalled();
        expect(h.calls.retryDisplayBacking).not.toHaveBeenCalled();
        expect(h.calls.notify.mock.calls.length).toBe(said);
        expect(
          presentationUnavailable(state.canvas),
          'and it still says it is not the accepted presentation'
        ).not.toBeNull();
        h.commands.dispose();
        state.debt?.settle();
        h.mounted.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('never puts the canvas back at the end of the lifetime, even where a write would succeed', async () => {
      const copies = trackCopies();
      try {
        const { h, fault, state, geometry } = kept();
        await h.press();
        const after = geometry(state.canvas);
        fault.after = Infinity;

        h.commands.dispose();

        expect(geometry(state.canvas), 'nothing was written').toEqual(after);
        expect(retired(copies)).toBe(true);
        expect(pageView().operationHeld()).toBe(false);
        state.debt?.settle();
        h.mounted.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('is refused for good afterwards: a later run says unmounted, without a notice, a hold, a plan or anything native', async () => {
      const { h, state } = kept();
      await h.press();
      h.commands.dispose();
      const said = h.calls.notify.mock.calls.length;
      const planned = h.calls.plan.mock.calls.length;
      const composedBefore = replayProbe.calls;
      state.debt?.settle();

      expect(await h.commands.run('Undo', toBaseline).done).toMatchObject({ status: 'refused', reason: 'unmounted' });

      expect(h.calls.notify.mock.calls.length).toBe(said);
      expect(h.calls.plan.mock.calls.length).toBe(planned);
      expect(replayProbe.calls).toBe(composedBefore);
      expect(pageView().operationHeld()).toBe(false);
      h.mounted.unmount();
    });

    it('also ends a runner that had nothing to give up', async () => {
      const h = harness();
      h.commands.dispose();

      expect(await h.commands.run('Undo', toBaseline).done).toMatchObject({ reason: 'unmounted' });

      expect(h.calls.notify).not.toHaveBeenCalled();
      expect(pageView().operationHeld()).toBe(false);
      h.mounted.unmount();
    });

    it('writes nothing once the Store has gone, and lets the page go', async () => {
      const { h, fault, state, geometry } = kept();
      await h.press();
      const after = geometry(state.canvas);
      h.mounted.unmount();
      fault.after = Infinity;

      h.commands.dispose();

      expect(geometry(state.canvas)).toEqual(after);
      expect(h.calls.requestRedraw).not.toHaveBeenCalled();
      expect(pageView().operationHeld()).toBe(false);
      state.debt?.settle();
    });

    it('gives up at once a putting back that a running command could not make, and keeps no recovery nobody can ask for', async () => {
      const copies = trackCopies();
      try {
        const { canvas, fault } = canvasWithWidthFault();
        let debt: ReturnType<typeof oweMemory> | undefined;
        const h = harness(
          {
            publish: (plan, operation, paint) =>
              h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
                fault.after = 1;
                const drawn = paint(layers, shown);
                debt = oweMemory();
                // The lifetime ends while the drawing is being made.
                h.commands.dispose();
                return drawn;
              }),
          },
          canvas
        );

        const end = await h.press();

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted', paint: { state: 'left' } });
        expect(h.commands.recovering(), 'no recovery nobody can ask for').toBe(false);
        expect(retired(copies), 'the copy is given up').toBe(true);
        expect(pageView().operationHeld(), 'and the page is let go').toBe(false);
        expect(h.calls.notify, 'nothing is said on a lifetime that is over').not.toHaveBeenCalled();
        expect(h.calls.requestRedraw).not.toHaveBeenCalled();
        expect(h.calls.retryDisplayBacking).not.toHaveBeenCalled();
        debt?.settle();
        h.mounted.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    /** The page's own child, seen by what it finds when it is let go: were the copies already given up? One entry per `finish`. */
    const childSeenBy =
      (copies: { width: number; height: number }[], seen: boolean[]) => (operation: { owner: unknown }) => {
        const real = beginHeavyResource(operation.owner as Parameters<typeof beginHeavyResource>[0]);
        return real
          ? {
              start: () => real.start(),
              current: () => real.current(),
              settlementCurrent: () => real.settlementCurrent(),
              finish: () => {
                seen.push(retired(copies));
                real.finish();
              },
            }
          : null;
      };

    it('lets the page go once, and only after the copy has been given up', async () => {
      const copies = trackCopies();
      try {
        const seen: boolean[] = [];
        const { h, state } = kept({ attach: childSeenBy(copies, seen) });
        await h.press();
        expect(seen, 'the child is kept while the recovery waits').toEqual([]);

        h.commands.dispose();
        h.commands.dispose();

        expect(seen, 'let go of once, with the copy already retired').toEqual([true]);
        state.debt?.settle();
        h.mounted.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("gives up a running command's putting back before the page is let go, when the publication then throws", async () => {
      const copies = trackCopies();
      try {
        const seen: boolean[] = [];
        const { canvas, fault } = canvasWithWidthFault();
        let debt: ReturnType<typeof oweMemory> | undefined;
        const h = harness(
          {
            attach: childSeenBy(copies, seen),
            publish: async (_plan, _operation, paint) => {
              fault.after = 1;
              paint({ [layerId]: layer() }, frame);
              debt = oweMemory();
              h.commands.dispose();
              throw new Error('the publication failed');
            },
          },
          canvas
        );
        let failure: unknown;
        await act(async () => {
          await h.commands.run('Undo', toBaseline).done.catch((error: unknown) => (failure = error));
        });

        expect(failure, 'the primary error is not swallowed').toEqual(new Error('the publication failed'));
        expect(h.commands.recovering(), 'no recovery nobody can ask for').toBe(false);
        expect(retired(copies)).toBe(true);
        expect(seen, 'the page let go once, after the copy').toEqual([true]);
        expect(pageView().operationHeld()).toBe(false);
        expect(h.calls.requestRedraw).not.toHaveBeenCalled();
        expect(h.calls.retryDisplayBacking).not.toHaveBeenCalled();
        debt?.settle();
        h.mounted.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('draws nothing again and says nothing when the canvas was left on a lifetime that is over: its successor paints its own', async () => {
      let moved = false;
      const h = harness({
        stillPlanned: () => !moved,
        publish: (plan, operation, paint) =>
          h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            const drawn = paint(layers, shown);
            operation.release();
            moved = true;
            h.commands.dispose();
            return drawn;
          }),
      });

      const end = await h.press();

      expect(end).toMatchObject({ status: 'refused', paint: { state: 'left', restore: 'not-current' } });
      expect(h.calls.requestRedraw, 'the redraw mark belongs to the successor').not.toHaveBeenCalled();
      expect(h.calls.retryDisplayBacking).not.toHaveBeenCalled();
      expect(h.calls.notify).not.toHaveBeenCalled();
      expect(pageView().operationHeld()).toBe(false);
      h.mounted.unmount();
    });

    it('keeps a paint that the Store had not accepted yet from being accepted: the lifetime ends inside the drawing', async () => {
      const h = harness({
        publish: (plan, operation, paint) =>
          h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            const drawn = paint(layers, shown);
            // After the drawing, before the Store accepts: the end of the lifetime revokes the operation itself.
            h.commands.dispose();
            return drawn;
          }),
      });
      const before = h.mounted.store();

      const end = await h.press();

      expect(end).toMatchObject({ status: 'refused', paint: { state: 'restored' } });
      expect(h.mounted.store().historyIndex, 'the accepted state did not move').toBe(before.historyIndex);
      expect(h.mounted.store().history).toBe(before.history);
      expect([h.visible.width, h.visible.height], "the old pixels are back: the canvas is still the Store's").toEqual([
        cropped.width,
        cropped.height,
      ]);
      expect(h.calls.afterPublished).not.toHaveBeenCalled();
      expect(h.calls.notify, 'nothing is said on a lifetime that is over').not.toHaveBeenCalled();
      expect(h.calls.requestRedraw).not.toHaveBeenCalled();
      expect(pageView().operationHeld()).toBe(false);
      h.mounted.unmount();
    });

    it('keeps a result that was accepted before the lifetime ended, and leaves what belongs to the published state to its successor', async () => {
      const h = harness({
        publish: async (plan, operation, paint) => {
          const answer = await h.mounted.rendered().publishHistoryPlan(plan, operation, paint);
          // Truly after the Store installed and accepted it.
          expect(h.mounted.store().historyIndex, 'the cursor is already installed').toBe(0);
          h.commands.dispose();
          return answer;
        },
      });

      const end = await h.press();

      expect(end, 'an accepted result is never rolled back').toMatchObject({ status: 'published' });
      expect(h.mounted.store().historyIndex).toBe(0);
      expect(h.calls.afterPublished).not.toHaveBeenCalled();
      expect(h.calls.retryDisplayBacking).not.toHaveBeenCalled();
      expect(h.calls.notify).not.toHaveBeenCalled();
      expect(pageView().operationHeld()).toBe(false);
      h.mounted.unmount();
    });

    describe('starts nothing new at any stage once it is over, whether or not the Store has revoked the operation', () => {
      /** The ports a stage must not reach after the end of the lifetime. */
      function watched(overrides: Partial<HistoryCommandPorts<Intent>> = {}) {
        const attach = vi.fn((operation: EditorOperation) => beginHeavyResource(operation.owner));
        const publish = vi.fn(
          (
            plan: HistoryPlan,
            operation: EditorOperation,
            paint: Parameters<HistoryCommandPorts<Intent>['publish']>[2]
          ) => h.mounted.rendered().publishHistoryPlan(plan, operation, paint)
        );
        const h = harness({ attach, publish, ...overrides });
        return { h, attach, publish };
      }
      const untouched = (h: ReturnType<typeof harness>) => {
        expect(h.mounted.store().historyIndex, 'no photo moved').not.toBe(0);
        expect(replayProbe.calls, 'nothing was replayed').toBe(0);
        expect(pageView().operationHeld(), 'the page is free').toBe(false);
        expect(h.calls.notify).not.toHaveBeenCalled();
      };

      it('while it waits for an earlier holder, which is never taken over, and a fresh runner then succeeds', async () => {
        const hide = vi.fn();
        const { h, attach, publish } = watched({ showWaiting: () => hide });
        const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
        let run!: ReturnType<typeof h.commands.run>;
        act(() => {
          run = h.commands.run('Undo', toBaseline);
        });
        expect(hide).not.toHaveBeenCalled();

        act(() => h.commands.dispose());
        const end = await run.done;

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
        expect(hide, 'the notice of this command is taken down').toHaveBeenCalledTimes(1);
        expect(h.calls.flush).not.toHaveBeenCalled();
        expect(h.calls.plan).not.toHaveBeenCalled();
        expect(attach).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        untouched(h);
        earlier();
        await act(async () => Promise.resolve());
        expect(h.calls.flush, 'the earlier holder letting go never resumes it').not.toHaveBeenCalled();

        const fresh = createHistoryCommands<Intent>(h.ports);
        let freshEnd: HistoryCommandEnd | undefined;
        await act(async () => {
          freshEnd = await fresh.run('Undo', toBaseline).done;
        });
        expect(freshEnd).toMatchObject({ status: 'published' });
        expect(h.mounted.store().historyIndex).toBe(0);
        h.mounted.unmount();
      });

      it('during the Text flush it had already started, after which nothing is planned, attached or published', async () => {
        let finishFlush!: (accepted: boolean) => void;
        const { h, attach, publish } = watched({
          flushText: () =>
            new Promise<boolean>((resolve) => {
              finishFlush = resolve;
            }),
        });
        let run!: ReturnType<typeof h.commands.run>;
        act(() => {
          run = h.commands.run('Undo', toBaseline);
        });
        await act(async () => Promise.resolve());
        expect(finishFlush).toBeDefined();

        act(() => h.commands.dispose());
        await act(async () => finishFlush(true));
        const end = await run.done;

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
        expect(h.calls.plan).not.toHaveBeenCalled();
        expect(attach).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        untouched(h);
        h.mounted.unmount();
      });

      it('inside the plan, before the child is attached', async () => {
        const { h, attach, publish } = watched({
          plan: (intent) => {
            h.commands.dispose();
            return h.calls.plan(intent);
          },
        });

        const end = await h.press();

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
        expect(attach).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        untouched(h);
        h.mounted.unmount();
      });

      it('inside the attachment, which is let go of without starting or publishing', async () => {
        const finish = vi.fn();
        const start = vi.fn();
        const { h, publish } = watched({
          attach: () => {
            h.commands.dispose();
            return { start, current: () => true, settlementCurrent: () => true, finish };
          },
        });

        const end = await h.press();

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
        expect(start, 'never started').not.toHaveBeenCalled();
        expect(finish, 'let go of once').toHaveBeenCalledTimes(1);
        expect(publish).not.toHaveBeenCalled();
        untouched(h);
        h.mounted.unmount();
      });

      it('inside the start of the child, before anything is offered to the Store', async () => {
        const finish = vi.fn();
        const { h, publish } = watched({
          attach: () => ({
            start: () => h.commands.dispose(),
            current: () => true,
            settlementCurrent: () => true,
            finish,
          }),
        });

        const end = await h.press();

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
        expect(finish).toHaveBeenCalledTimes(1);
        expect(publish).not.toHaveBeenCalled();
        untouched(h);
        h.mounted.unmount();
      });

      it('between the hold and the command: the handle that was returned is let go of without beginning anything', async () => {
        const { h, attach } = watched({
          hold: (label) => {
            const result = h.mounted.authority.holdOperation(label);
            h.commands.dispose();
            return result;
          },
        });

        const end = await h.press();

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
        expect(h.calls.flush).not.toHaveBeenCalled();
        expect(attach).not.toHaveBeenCalled();
        untouched(h);
        h.mounted.unmount();
      });

      it('between the hold and the command, with an earlier holder: no waiting notice is shown for a lifetime that is over', async () => {
        const { h } = watched({
          hold: (label) => {
            const result = h.mounted.authority.holdOperation(label);
            h.commands.dispose();
            return result;
          },
        });
        const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;

        const end = await h.press();

        expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
        expect(h.calls.showWaiting).not.toHaveBeenCalled();
        earlier();
        untouched(h);
        h.mounted.unmount();
      });

      it("closes the host's forward authority with the lifetime even while the Store's operation still admits (its revocation is not synchronous)", async () => {
        let issued: EditorOperation | undefined;
        const { h } = watched({
          // The command holds an operation whose release has no effect yet; the Store knows the one it issued, which still admits.
          publish: (plan, _operation, paint) => {
            h.commands.dispose();
            return h.mounted.rendered().publishHistoryPlan(plan, issued!, paint);
          },
          hold: (label) => {
            const result = h.mounted.authority.holdOperation(label);
            if (!('held' in result)) return result;
            issued = result.held;
            return { held: { ...result.held, release: () => undefined } };
          },
        });

        const end = await h.press();

        expect(end, 'the Store refused the drawing that the host would not make').toMatchObject({ status: 'refused' });
        expect([h.visible.width, h.visible.height], 'nothing was drawn').toEqual([cropped.width, cropped.height]);
        expect(h.mounted.store().historyIndex, 'the accepted state did not move').not.toBe(0);
        expect(replayProbe.calls).toBe(1);
        issued!.release();
        expect(pageView().operationHeld()).toBe(false);
        h.mounted.unmount();
      });

      it('at the offer itself, before anything is drawn: the host refuses and the canvas is untouched', async () => {
        const { h } = watched({
          publish: (plan, operation, paint) => {
            h.commands.dispose();
            return h.mounted.rendered().publishHistoryPlan(plan, operation, paint);
          },
        });

        const end = await h.press();

        expect(end).toMatchObject({ status: 'refused' });
        expect([h.visible.width, h.visible.height], 'nothing was drawn').toEqual([cropped.width, cropped.height]);
        untouched(h);
        h.mounted.unmount();
      });
    });
  });
});

describe('the command attaches its child before anything is written, and lets go of it on every ending', () => {
  it('ends with "heavy" when the page admits no child, before anything is painted or published', async () => {
    const h = harness({ attach: () => null });
    const made = vi.spyOn(document, 'createElement');

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'heavy', paint: { state: 'nothing-painted' } });
    expect(made.mock.calls.filter(([tag]) => tag === 'canvas')).toHaveLength(0);
    expect(replayProbe.calls).toBe(0);
    expect(h.calls.notify).toHaveBeenCalledWith('heavy');
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('ends with "debt" when memory is owed at the moment of the attachment', async () => {
    let debt: ReturnType<typeof oweMemory> | undefined;
    const h = harness({
      attach: (operation) => {
        debt = oweMemory();
        return beginHeavyResource(operation.owner);
      },
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'debt' });
    expect(replayProbe.calls).toBe(0);
    expect(pageView().operationHeld()).toBe(false);
    debt?.settle();
    h.mounted.unmount();
  });

  it('lets go of a child that could not start, and ends before anything is painted', async () => {
    const finish = vi.fn();
    const h = harness({
      attach: () => ({
        start: () => {
          throw new Error('no authority');
        },
        current: () => false,
        settlementCurrent: () => false,
        finish,
      }),
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused', reason: 'heavy' });
    expect(finish, 'the child is let go of once').toHaveBeenCalledTimes(1);
    expect(replayProbe.calls).toBe(0);
    expect(pageView().operationHeld()).toBe(false);
    h.mounted.unmount();
  });

  it('starts nothing native when memory is owed at the paint, or when the operation ended, and the command ends with "paint"', async () => {
    for (const spoil of ['debt', 'release'] as const) {
      let debt: ReturnType<typeof oweMemory> | undefined;
      const h = harness({
        publish: (plan, operation, paint) =>
          h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            if (spoil === 'debt') debt = oweMemory();
            else operation.release();
            return paint(layers, shown);
          }),
      });
      const made = vi.spyOn(document, 'createElement');

      const end = await h.press();

      expect(end, spoil).toMatchObject({ status: 'refused' });
      expect(
        made.mock.calls.filter(([tag]) => tag === 'canvas'),
        spoil
      ).toHaveLength(0);
      expect([h.visible.width, h.visible.height], spoil).toEqual([cropped.width, cropped.height]);
      expect(pageView().operationHeld(), spoil).toBe(false);
      made.mockRestore();
      debt?.settle();
      h.mounted.unmount();
      cleanup();
    }
  });

  it('asks the operation itself before every start, whatever its child says', async () => {
    const h = harness({
      attach: () => ({ start() {}, current: () => true, settlementCurrent: () => true, finish() {} }),
      publish: (plan, operation, paint) =>
        h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
          operation.release();
          return paint(layers, shown);
        }),
    });
    const made = vi.spyOn(document, 'createElement');

    const end = await h.press();

    expect(end).toMatchObject({ status: 'refused' });
    expect(
      made.mock.calls.filter(([tag]) => tag === 'canvas'),
      'nothing was made'
    ).toHaveLength(0);
    expect([h.visible.width, h.visible.height]).toEqual([cropped.width, cropped.height]);
    h.mounted.unmount();
  });

  it('lets the page go after a published command and after a publication that threw', async () => {
    const published = harness();
    expect(await published.press()).toMatchObject({ status: 'published' });
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().operationHeld()).toBe(false);
    published.mounted.unmount();
    cleanup();

    const threw = harness({
      publish: async (_plan, _operation, paint) => {
        paint({ [layerId]: layer() }, frame);
        throw new Error('the publication failed');
      },
    });
    await act(async () => {
      await threw.commands.run('Undo', toBaseline).done.catch(() => undefined);
    });
    expect(pageView().heavyHeld()).toBe(false);
    threw.mounted.unmount();
  });
});

describe('the owner going inside an attempt, and a release that fails', () => {
  it('gives up, when the attempt that was made leaves the copy kept, what a dispose asked inside it could not', async () => {
    const copies: { width: number; height: number }[] = [];
    const Native = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Native {
        constructor(width: number, height: number) {
          super(width, height);
          copies.push(this);
        }
      }
    );
    try {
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
        },
        canvas
      );
      await h.press();
      const report = vi.spyOn(console, 'error').mockImplementation(() => {
        h.commands.dispose();
      });

      expect(h.commands.recover(), 'the attempt itself was still refused').toEqual({ state: 'kept' });

      expect(h.commands.recovering(), 'but the lifetime was over: the copy is given up').toBe(false);
      expect(copies.every((copy) => copy.width === 0 && copy.height === 0)).toBe(true);
      expect(pageView().operationHeld(), 'and the page is not held for ever').toBe(false);
      expect(h.calls.requestRedraw).not.toHaveBeenCalled();
      expect(h.calls.retryDisplayBacking).not.toHaveBeenCalled();
      report.mockImplementation(() => undefined);
      expect(await h.commands.run('Undo', toBaseline).done, 'and the runner is over').toMatchObject({
        reason: 'unmounted',
      });
      debt?.settle();
      h.mounted.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets an attempt that puts the canvas back finish when the lifetime ends inside it, and leaves nothing to give up', async () => {
    const first = canvasWithWidthFault();
    let debt: ReturnType<typeof oweMemory> | undefined;
    let askDispose = false;
    const h = harness(
      {
        paint: { canvas: () => first.canvas, devicePixelRatio: () => 1, stamp: () => ({}) },
        // The rollback authority is asked by the attempt itself: the lifetime ends while the canvas is being put back.
        stillPlanned: () => {
          if (askDispose) h.commands.dispose();
          return true;
        },
        publish: (plan, operation, paint) =>
          h.mounted.rendered().publishHistoryPlan(plan, operation, (layers, shown) => {
            first.fault.after = 1;
            const drawn = paint(layers, shown);
            debt = oweMemory();
            return drawn;
          }),
      },
      first.canvas
    );
    await h.press();
    expect(h.commands.recovering()).toBe(true);
    askDispose = true;
    first.fault.after = Infinity;

    expect(h.commands.recover(), 'the attempt was not aborted: the canvas is back').toEqual({ state: 'restored' });

    expect([first.canvas.width, first.canvas.height]).toEqual([cropped.width, cropped.height]);
    expect(h.commands.recovering()).toBe(false);
    expect(pageView().operationHeld()).toBe(false);
    askDispose = false;
    debt?.settle();
    expect(await h.commands.run('Undo', toBaseline).done, 'the runner is over for good').toMatchObject({
      reason: 'unmounted',
    });
    h.mounted.unmount();
  });

  it("lets go of the child when the operation's release throws after it took effect, and reports it", async () => {
    let issued: EditorOperation | undefined;
    const h = harness({
      // The Store knows the operation it issued; the command is handed one whose release reports a failure after it took effect.
      publish: (plan, _operation, paint) => h.mounted.rendered().publishHistoryPlan(plan, issued!, paint),
      hold: (label) => {
        const result = h.mounted.authority.holdOperation(label);
        if (!('held' in result)) return result;
        const real = result.held;
        issued = real;
        return {
          held: {
            ...real,
            release: () => {
              real.release();
              throw new Error('the release threw');
            },
          },
        };
      },
    });

    const end = await h.press();

    expect(end).toMatchObject({ status: 'published' });
    expect(console.error).toHaveBeenCalledWith('A History command could not release the page', expect.any(Error));
    expect(pageView().heavyHeld(), 'the child does not keep the page').toBe(false);
    expect(h.calls.retryDisplayBacking).toHaveBeenCalledTimes(1);
    h.mounted.unmount();
  });
});
