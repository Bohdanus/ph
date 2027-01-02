/**
 * PEWORK-1672 (P6.5 S4d): the one History command runner of a mounted Store, over the REAL Store, workspace, page scope and editor
 * authority. It is built in the setup of a layout effect, persists across renders, is disposed in that effect's cleanup (a remount
 * makes a fresh one), takes the page here and nowhere else, and seals the ask at the event: a panel of another photo, revision or
 * activation is refused with one notice before the page is taken.
 *
 * Fails if: the runner is built in render, rebuilt by a render, or survives its cleanup; a second setup reuses the first; a press
 * after the cleanup starts anything or says anything; a stale panel event takes the page, flushes Text or moves the timeline; the
 * notices and the redraw mark are read from an old render; or the consumer is handed the operation.
 */
import { act, cleanup, render } from '@testing-library/react';
import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import * as durableCompositor from '../durable-compositor.ts';
import type { DurableComposite } from '../durable-compositor.ts';
import type { EditorAuthority } from '../editor-authority.ts';
import { deriveSetDocumentFrameEntry } from '../history-adapter.ts';
import type { HistoryCommandEnd } from '../history-command.ts';
import { useHistoryCommands } from '../HistoryCommandsContext.tsx';
import type { HistoryCommandsFacade, HistoryCommandUi } from '../HistoryCommandsContext.tsx';
import type { HistoryAsk } from '../history-intent.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { MaterializedLayer } from '../materialization.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { presentationUnavailable } from '../painted-document.ts';
import { HistoryCommandsProvider, StoreProvider, useStore } from '../StoreContext.tsx';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';

const created = vi.hoisted(() => ({
  authorities: [] as unknown[],
  runners: [] as { disposed: number; stamp: () => object }[],
  stamps: [] as (() => object)[],
}));
/** The renders of the provider, and the Text commits that were asked of the leaf, each with the render whose closure it was. */
const layerProbe = vi.hoisted(() => ({
  renders: 0,
  commits: [] as { render: number; args: unknown[]; admitted: boolean }[],
}));
vi.mock('../useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../useLayer.ts')>();
  const authority = await import('../editor-authority.ts');
  return {
    ...actual,
    useLayers: () => {
      const real = actual.useLayers();
      const renderNumber = ++layerProbe.renders;
      // The leaf of THIS render: it records which render's closure was asked, and refuses, so nothing is committed.
      return {
        ...real,
        commitDirtyTool: (...args: unknown[]) => {
          // Whether the operation it was handed is the command's own, at the time it is handed over (it ends with the command).
          const owned = (args[2] as { owned?: unknown } | undefined)?.owned;
          layerProbe.commits.push({ render: renderNumber, args, admitted: authority.isAdmittedOperation(owned) });
          return null;
        },
      };
    },
  };
});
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
vi.mock('../history-command.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-command.ts')>();
  return {
    ...actual,
    createHistoryCommands: (...args: Parameters<typeof actual.createHistoryCommands>) => {
      const record = { disposed: 0, stamp: () => args[0].paint.stamp() as object };
      created.runners.push(record);
      const commands = actual.createHistoryCommands(...args);
      return {
        ...commands,
        dispose: () => {
          record.disposed += 1;
          commands.dispose();
        },
      };
    },
  };
});
vi.mock('../history-paint-host.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-paint-host.ts')>();
  return {
    ...actual,
    createHistoryPaint: (...args: Parameters<typeof actual.createHistoryPaint>) => {
      created.stamps.push(args[0].stamp as () => object);
      return actual.createHistoryPaint(...args);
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

type Rendered = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  facade: HistoryCommandsFacade;
};

/**
 * A canvas whose width setter takes the first `after` writes and ignores the rest (as a native port may), and whose first write owes
 * memory to the page: the paint that writes it leaves a debt, so the Store refuses the publication after the paint, and the
 * putting back that follows is not confirmed. Reads stay honest.
 */
function canvasThatCannotBePutBack() {
  const canvas = document.createElement('canvas');
  canvas.width = cropped.width;
  canvas.height = cropped.height;
  const fault = { after: Infinity, taken: 0, settle: () => undefined as void };
  const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  Object.defineProperty(canvas, 'width', {
    configurable: true,
    get: () => real.get!.call(canvas),
    set: (value: number) => {
      if (fault.taken >= fault.after) return;
      fault.taken += 1;
      real.set!.call(canvas, value);
      if (fault.taken === 1 && fault.after !== Infinity) {
        let settled = false;
        fault.settle = () => {
          settled = true;
          pageView().retryUnsettledMemory();
        };
        pageView().retire({ receipt: 'an earlier command' }, () => settled);
      }
    },
  });
  return { canvas, fault };
}

/** A mounted real Store with the workspace, one document open with one accepted crop (the cursor is on it), and the runner. */
function mount(options: { ui?: HistoryCommandUi; strict?: boolean; switchable?: boolean; documentId?: string } = {}) {
  const documentId = options.documentId ?? 'host-doc';
  const ui: HistoryCommandUi = options.ui ?? { notify: vi.fn(), requestRedraw: vi.fn() };
  const seen: { current: Rendered | null } = { current: null };
  const Probe = () => {
    const [store, dispatch] = useStore();
    const facade = useHistoryCommands();
    useEffect(() => {
      seen.current = { store, dispatch, facade };
    });
    return null;
  };
  // A switch in front of the provider, for the test that ends the provider's lifetime alone while the Store stays.
  const control: { drop: () => void } = { drop: () => undefined };
  const Switch = ({ currentUi, children }: { currentUi: HistoryCommandUi; children: ReactNode }) => {
    const [on, setOn] = useState(true);
    control.drop = () => setOn(false);
    return on ? <HistoryCommandsProvider ui={currentUi}>{children}</HistoryCommandsProvider> : null;
  };
  const tree = (currentUi: HistoryCommandUi): ReactNode => {
    const inner = (
      <StoreProvider>
        <WorkspaceProvider>
          {options.switchable ? (
            <Switch currentUi={currentUi}>
              <Probe />
            </Switch>
          ) : (
            <HistoryCommandsProvider ui={currentUi}>
              <Probe />
            </HistoryCommandsProvider>
          )}
        </WorkspaceProvider>
      </StoreProvider>
    );
    return options.strict ? <StrictMode>{inner}</StrictMode> : inner;
  };
  const view = render(tree(ui));
  const visible = document.createElement('canvas');
  visible.width = cropped.width;
  visible.height = cropped.height;
  const layers: LayersRecord = { [layerId]: layer() };
  const baseline: HistoryItem = {
    id: 'baseline',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: { layers, size, frame },
  };
  const { dispatch, store } = seen.current!;
  (store.canvasRef as { current: HTMLCanvasElement | null }).current = visible;
  act(() => {
    dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [baseline],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame },
      },
    });
  });
  act(() => {
    dispatch({ type: 'SET_HAS_IMAGE', payload: true });
  });
  const crop: HistoryItem = {
    id: `${documentId}-crop`,
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: frame, nextFrame: cropped },
  };
  act(() => {
    seen.current!.dispatch({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: { documentFrame: cropped, totalSize: { width: cropped.width, height: cropped.height } },
        historyItem: crop,
        durableEntry: deriveSetDocumentFrameEntry(crop, frame),
      },
    });
  });
  return {
    ui,
    visible,
    documentId,
    rendered: () => seen.current!,
    state: () => seen.current!.store.getCurrentState(),
    rerender: (next: HistoryCommandUi = ui) => view.rerender(tree(next)),
    dropProvider: () => control.drop(),
    unmount: () => view.unmount(),
    authority: () => created.authorities[created.authorities.length - 1] as EditorAuthority,
  };
}

const jumpToBaseline = (extra: Partial<HistoryAsk> = {}): HistoryAsk => ({
  kind: 'jump',
  historyId: 'baseline',
  ...extra,
});

async function press(facade: HistoryCommandsFacade, ask: HistoryAsk, label = 'Undo'): Promise<HistoryCommandEnd> {
  let end: HistoryCommandEnd | undefined;
  await act(async () => {
    end = await facade.press(label, ask).done;
  });
  return end!;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(durableCompositor, 'composeDurableDocument').mockImplementation(async () => composed());
});

afterEach(() => {
  cleanup();
  for (let i = 0; i < 3 && pageView().hasUnsettledMemory(); i++) pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  resetOpenPhysicalScopeForTests();
  created.authorities.length = 0;
  created.runners.length = 0;
  created.stamps.length = 0;
  layerProbe.renders = 0;
  layerProbe.commits.length = 0;
});

describe('the runner of a mounted Store', () => {
  it('hands a consumer the commands and nothing else: never the operation or the authority', () => {
    const m = mount();

    expect(Object.keys(m.rendered().facade).sort()).toEqual(['press', 'recover', 'recovering']);
    m.unmount();
  });

  it('is built once in the setup of the effect, and a render does not rebuild it', () => {
    const m = mount();
    expect(created.runners, 'one runner for one mounted Store').toHaveLength(1);

    m.rerender();
    m.rerender({ notify: vi.fn(), requestRedraw: vi.fn() });
    act(() => {
      m.rendered().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true });
    });

    expect(created.runners, 'renders do not make another').toHaveLength(1);
    expect(created.runners[0]!.disposed).toBe(0);
    m.unmount();
  });

  it('is disposed in the cleanup of the effect, once, and a press after it is refused without a notice', async () => {
    const m = mount();
    const facade = m.rendered().facade;

    m.unmount();

    expect(created.runners[0]!.disposed, 'the lifetime of the runner ended with the Store').toBe(1);
    const end = await facade.press('Undo', jumpToBaseline()).done;
    expect(end).toMatchObject({ status: 'refused', reason: 'unmounted' });
    expect(m.ui.notify, 'the runner of an ended lifetime says nothing').not.toHaveBeenCalled();
    expect(facade.recovering()).toBe(false);
    expect(facade.recover()).toBeNull();
    expect(pageView().operationHeld()).toBe(false);
  });

  it('says nothing to a press of an ended lifetime, whatever the ask, even one that would be refused', async () => {
    const m = mount();
    const facade = m.rendered().facade;
    m.unmount();

    const stale = await facade.press('Undo', jumpToBaseline({ seenDocumentId: 'another-photo' })).done;
    const nonsense = await facade.press('Undo', { kind: 'redo', historyId: 'x' } as unknown as HistoryAsk).done;

    expect(stale).toMatchObject({ status: 'refused', reason: 'unmounted' });
    expect(nonsense).toMatchObject({ status: 'refused', reason: 'unmounted' });
    expect(m.ui.notify).not.toHaveBeenCalled();
  });

  it('is built again for the second setup of the same Store (StrictMode), and the first, disposed, is never the one that answers', async () => {
    const m = mount({ strict: true });

    // A setup, a cleanup and a second setup: two runners, the first ended for good.
    expect(created.runners.length).toBeGreaterThanOrEqual(2);
    const disposed = created.runners.filter((runner) => runner.disposed > 0).length;
    expect(disposed, 'all but the runner of the live setup').toBe(created.runners.length - 1);
    expect(created.runners[created.runners.length - 1]!.disposed).toBe(0);

    // The Store the live runner belongs to is one of the authorities StrictMode built: the page is taken from whichever it is.
    const holds = (created.authorities as EditorAuthority[]).map((authority) => vi.spyOn(authority, 'holdOperation'));

    const end = await press(m.rendered().facade, jumpToBaseline());

    // The live runner ran the command: it took the page once and let it go. What the Store then decides is the Store's (its
    // presentation scope stays disposed after StrictMode's simulated unmount, which production never runs), so the end is not pinned.
    expect(
      holds.reduce((taken, hold) => taken + hold.mock.calls.length, 0),
      'the page was taken once'
    ).toBe(1);
    expect(end.status === 'refused' ? end.reason : 'published', 'not the answer of an ended runner').not.toBe(
      'unmounted'
    );
    expect(pageView().operationHeld(), 'and let go').toBe(false);
    m.unmount();
    expect(created.runners.filter((runner) => runner.disposed > 0)).toHaveLength(created.runners.length);
  });
});

describe('a press', () => {
  it('takes the page for the command, moves the timeline once over the real Store and paints the canvas, and releases the page', async () => {
    const m = mount();
    const authority = m.authority();
    const hold = vi.spyOn(authority, 'holdOperation');

    const end = await press(m.rendered().facade, jumpToBaseline());

    expect(end).toMatchObject({ status: 'published', paint: { state: 'accepted' } });
    expect(hold, 'the page was taken here').toHaveBeenCalledTimes(1);
    expect(m.state().historyIndex).toBe(0);
    expect([m.visible.width, m.visible.height], 'the canvas shows the first row').toEqual([frame.width, frame.height]);
    expect(pageView().operationHeld(), 'the page is free').toBe(false);
    expect(m.ui.notify, 'a published command says nothing').not.toHaveBeenCalled();
    m.unmount();
  });

  it('seals a panel ask against the photo, revision and activation it was rendered for, and refuses a stale one before the page is taken', async () => {
    const m = mount();
    const hold = vi.spyOn(m.authority(), 'holdOperation');
    const before = m.state();
    const { documentRevision, branchRevision } = before;

    const stalePhoto = await press(m.rendered().facade, jumpToBaseline({ seenDocumentId: 'another-photo' }));
    const staleRevision = await press(
      m.rendered().facade,
      jumpToBaseline({ seenDocumentRevision: documentRevision + 1 })
    );
    const staleActivation = await press(m.rendered().facade, jumpToBaseline({ seenActivationEpoch: 999 }));
    const staleBranch = await press(m.rendered().facade, jumpToBaseline({ seenBranchRevision: branchRevision + 1 }));

    for (const end of [stalePhoto, staleRevision, staleActivation, staleBranch]) {
      expect(end).toMatchObject({ status: 'refused', reason: 'stale', paint: { state: 'nothing-painted' } });
    }
    expect(m.ui.notify, 'one notice for each').toHaveBeenCalledTimes(4);
    expect(m.ui.notify).toHaveBeenCalledWith('stale');
    expect(hold, 'no page was taken for an event of another photo').not.toHaveBeenCalled();
    expect(m.state(), 'the timeline did not move').toBe(before);
    expect(pageView().operationHeld()).toBe(false);
    m.unmount();
  });

  it('accepts a panel ask that carries exactly what is rendered now', async () => {
    const m = mount();
    const { documentId, documentRevision, branchRevision } = m.state();

    const end = await press(
      m.rendered().facade,
      jumpToBaseline({
        seenDocumentId: documentId,
        seenDocumentRevision: documentRevision,
        seenBranchRevision: branchRevision,
      })
    );

    expect(end).toMatchObject({ status: 'published' });
    m.unmount();
  });

  it('refuses a click on the row that is the cursor before anything is taken: a no-op is no command', async () => {
    const m = mount();
    const hold = vi.spyOn(m.authority(), 'holdOperation');
    const onCursor = m.state().history[m.state().historyIndex]!.id;
    const before = m.state();

    const end = await press(m.rendered().facade, { kind: 'jump', historyId: onCursor });

    expect(end).toMatchObject({ status: 'refused', reason: 'unchanged' });
    expect(m.ui.notify).toHaveBeenCalledTimes(1);
    expect(m.ui.notify).toHaveBeenCalledWith('unchanged');
    expect(hold).not.toHaveBeenCalled();
    expect(m.state()).toBe(before);
    m.unmount();
  });

  it('refuses a row that is not in the timeline, and an ask that is not one, each with its notice', async () => {
    const m = mount();

    const gone = await press(m.rendered().facade, { kind: 'jump', historyId: 'pruned-long-ago' });
    const nonsense = await press(m.rendered().facade, { kind: 'redo', historyId: 'baseline' } as unknown as HistoryAsk);

    expect(gone).toMatchObject({ status: 'refused', reason: 'missing' });
    expect(nonsense).toMatchObject({ status: 'refused', reason: 'incoherent' });
    expect(vi.mocked(m.ui.notify).mock.calls).toEqual([['missing'], ['incoherent']]);
    expect(pageView().operationHeld()).toBe(false);
    m.unmount();
  });

  it('says what it says through the notices of the latest commit, never through the render it was built in', async () => {
    const m = mount();
    const later: HistoryCommandUi = { notify: vi.fn(), requestRedraw: vi.fn() };
    m.rerender(later);

    await press(m.rendered().facade, { kind: 'jump', historyId: 'pruned-long-ago' });

    expect(later.notify).toHaveBeenCalledWith('missing');
    expect(m.ui.notify, 'the first render is not asked any more').not.toHaveBeenCalled();
    m.unmount();
  });

  it('is not stopped by a notice that throws: the decision was made, the failure is reported', async () => {
    const m = mount({
      ui: {
        notify: vi.fn(() => {
          throw new Error('the notice failed');
        }),
        requestRedraw: vi.fn(),
      },
    });

    const end = await press(m.rendered().facade, { kind: 'jump', historyId: 'pruned-long-ago' });

    expect(end).toMatchObject({ status: 'refused', reason: 'missing' });
    expect(console.error).toHaveBeenCalled();
    m.unmount();
  });
});

describe('what the runner asks of the latest commit, when it asks', () => {
  it('says a refusal of its own, and what follows a publication, through the notices of the latest commit', async () => {
    const m = mount();
    const later: HistoryCommandUi = { notify: vi.fn(), requestRedraw: vi.fn(), afterPublished: vi.fn() };
    m.rerender(later);
    let settled = false;
    pageView().retire({ receipt: 'an earlier command' }, () => settled);

    const refused = await press(m.rendered().facade, jumpToBaseline());

    expect(refused).toMatchObject({ status: 'refused', reason: 'debt' });
    expect(later.notify, 'the runner says it through the latest commit').toHaveBeenCalledWith('debt');
    expect(m.ui.notify, 'and not through the render it was built in').not.toHaveBeenCalled();
    settled = true;
    pageView().retryUnsettledMemory();

    const published = await press(m.rendered().facade, jumpToBaseline());

    expect(published).toMatchObject({ status: 'published' });
    expect(later.afterPublished).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it('shows the waiting notice of the latest commit while an earlier holder keeps the page, and Cancel ends only this command', async () => {
    const m = mount();
    const hide = vi.fn();
    const later: HistoryCommandUi = {
      notify: vi.fn(),
      requestRedraw: vi.fn(),
      showWaiting: vi.fn(() => hide),
    };
    m.rerender(later);
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    expect(earlier).toBeTruthy();

    let run!: ReturnType<HistoryCommandsFacade['press']>;
    act(() => {
      run = m.rendered().facade.press('Undo', jumpToBaseline());
    });
    expect(later.showWaiting, 'shown by the latest commit').toHaveBeenCalledTimes(1);

    act(() => run.cancel());
    expect(await run.done).toMatchObject({ status: 'refused', reason: 'cancelled' });
    expect(later.notify).toHaveBeenCalledWith('cancelled');
    expect(hide, 'the notice is hidden when the wait is over').toHaveBeenCalledTimes(1);
    earlier();
    m.unmount();
  });

  it('paints at the display ratio of the moment of the paint, not the one of a render', async () => {
    const m = mount();
    const ratio = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2);

    const end = await press(m.rendered().facade, jumpToBaseline());

    expect(end).toMatchObject({ status: 'published' });
    expect([m.visible.width, m.visible.height], 'the canvas is backed at the ratio of the paint').toEqual([
      frame.width * 2,
      frame.height * 2,
    ]);
    ratio.mockRestore();
    m.unmount();
  });
});

describe('a Store that goes away while a command paints', () => {
  it('does not write the old pixels over a canvas of an ended lifetime: its way back is not current', async () => {
    const m = mount();
    const { canvas, fault } = canvasThatCannotBePutBack();
    (m.rendered().store.canvasRef as { current: HTMLCanvasElement | null }).current = canvas;
    // The first write of the paint ends the lifetime of the Store (and with it of the runner), in the middle of the command.
    const write = Object.getOwnPropertyDescriptor(canvas, 'width')!;
    let unmounted = false;
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: write.get,
      set: (value: number) => {
        write.set!.call(canvas, value);
        if (!unmounted) {
          unmounted = true;
          m.unmount();
        }
      },
    });
    const facade = m.rendered().facade;

    const end = await press(facade, jumpToBaseline());

    expect(unmounted, 'the Store went away during the paint').toBe(true);
    expect(end).toMatchObject({ status: 'refused' });
    expect(end.status === 'refused' && end.paint.state, 'the canvas was left, not written over').toBe('left');
    expect(canvas.width, 'the target stays: an ended lifetime restores nothing').toBe(frame.width);
    expect(fault.taken, 'the paint wrote once, and no way back wrote after it').toBe(1);
    expect(pageView().operationHeld()).toBe(false);
  });
});

describe('a canvas that cannot be put back', () => {
  it('keeps the page for the way back, is recovered by the facade on request, and only then lets the page go', async () => {
    const m = mount();
    const { canvas, fault } = canvasThatCannotBePutBack();
    (m.rendered().store.canvasRef as { current: HTMLCanvasElement | null }).current = canvas;
    fault.after = 1;

    const end = await press(m.rendered().facade, jumpToBaseline());

    expect(end).toMatchObject({ status: 'refused', reason: 'recovery-required', paint: { state: 'kept' } });
    expect(m.ui.notify).toHaveBeenCalledWith('recovery-required');
    expect(m.rendered().facade.recovering()).toBe(true);
    expect(pageView().operationHeld(), 'the page is kept for the way back').toBe(true);
    expect(m.rendered().facade.recover(), 'still not confirmed').toEqual({ state: 'kept' });

    fault.after = Infinity;
    expect(m.rendered().facade.recover()).toEqual({ state: 'restored' });
    expect([canvas.width, canvas.height]).toEqual([cropped.width, cropped.height]);
    expect(m.rendered().facade.recovering()).toBe(false);
    expect(m.rendered().facade.recover(), 'nothing left to recover').toBeNull();
    expect(pageView().operationHeld()).toBe(false);
    fault.settle();
    m.unmount();
  });

  it('is given up when the Store goes away: the canvas says it cannot be read, with the stamp of what it was meant to show', async () => {
    const m = mount();
    const { canvas, fault } = canvasThatCannotBePutBack();
    (m.rendered().store.canvasRef as { current: HTMLCanvasElement | null }).current = canvas;
    fault.after = 1;
    await press(m.rendered().facade, jumpToBaseline());
    expect(m.rendered().facade.recovering()).toBe(true);
    const { documentRevision, branchRevision } = m.state();

    m.unmount();

    const unavailable = presentationUnavailable(canvas);
    expect(unavailable, 'a paint the state does not hold may be on this canvas, and it says so').not.toBeNull();
    expect(unavailable!.expected).toMatchObject({ sessionId: m.documentId, documentRevision, branchRevision });
    expect(Object.isFrozen(unavailable!.expected)).toBe(true);
    fault.settle();
  });
});

describe('the stamp of what a paint was meant to show', () => {
  it('names the Store lifetime of the runner, the activation and the accepted revisions, and each setup has its own lifetime', () => {
    const m = mount({ strict: true });
    const { documentRevision, branchRevision } = m.state();
    // StrictMode's first setup was disposed and the second is the live one: two lifetimes of one provider.
    expect(created.runners.length).toBeGreaterThanOrEqual(2);
    const first = created.runners[0]!.stamp() as Record<string, unknown>;
    const live = created.runners[created.runners.length - 1]!.stamp() as Record<string, unknown>;

    expect(live).toMatchObject({ sessionId: m.documentId, documentRevision, branchRevision });
    expect(typeof live.activationEpoch).toBe('number');
    expect(Object.isFrozen(live)).toBe(true);
    expect(live.lifetime, "the lifetime is the setup's, not the provider's").not.toBe(first.lifetime);
    expect(Object.isFrozen(live.lifetime)).toBe(true);
    m.unmount();
  });

  it('is not made without a live session: it throws, so that the paint is refused before anything is written', () => {
    const m = mount();
    const stamp = created.runners[created.runners.length - 1]!.stamp;
    expect(() => stamp(), 'with a live session').not.toThrow();

    // Not a live photo any more: the registry's session is no longer the Store's live document.
    act(() => {
      m.rendered().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: { documentId: 'uninitialized', history: [], historyIndex: 0, updates: { layers: {} } },
      });
    });

    expect(() => stamp()).toThrow('No live session');
    m.unmount();
  });
});

describe('what the runner asks of the Text draft and the leaf, when it asks', () => {
  const textDraft = () => ({ toolName: 'text', text: 'hello', rect: { x: 1, y: 2, width: 30, height: 10 } }) as never;
  const toText = (m: ReturnType<typeof mount>) => {
    act(() => {
      m.rendered().dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });
    expect(m.state().toolName, 'the Text tool is the active one').toBe('text');
  };

  it('flushes a Text draft through the leaf of the latest commit, as the operation of the command, and ends when the leaf refuses', async () => {
    const m = mount();
    toText(m);
    m.rerender({ notify: vi.fn(), requestRedraw: vi.fn() });
    (m.rendered().store.currentArgs as { current: unknown }).current = textDraft();

    const end = await press(m.rendered().facade, jumpToBaseline());

    expect(end).toMatchObject({ status: 'refused', reason: 'text' });
    expect(layerProbe.commits, 'one flush').toHaveLength(1);
    expect(
      layerProbe.commits[0]!.render,
      'the leaf of the latest commit, not of the render that built the runner'
    ).toBe(layerProbe.renders);
    const [deferred, ownedLayerId, options] = layerProbe.commits[0]!.args as [
      boolean,
      unknown,
      { owned: unknown; baseLayers: unknown },
    ];
    expect(deferred).toBe(false);
    expect(ownedLayerId).toBeUndefined();
    expect(
      layerProbe.commits[0]!.admitted,
      'as the exact operation of the command, admitted when it was handed over'
    ).toBe(true);
    expect(options.baseLayers).toBe(m.state().layers);
    expect(m.state().historyIndex, 'nothing was navigated').toBe(1);
    expect(pageView().operationHeld()).toBe(false);
    m.unmount();
  });

  it('judges the draft the leaf would commit: the committed Text arguments while a transient preview is active', async () => {
    const m = mount();
    toText(m);
    const { store } = m.rendered();
    // A tool preview of another shape is in the live arguments; the Text draft is what the leaf would commit.
    (store.currentArgs as { current: unknown }).current = {};
    (store.currentArgsForCommit as { current: unknown }).current = textDraft();
    (store.transientToolPreview as { current: boolean }).current = true;

    const previewing = await press(m.rendered().facade, jumpToBaseline());

    expect(previewing).toMatchObject({ status: 'refused', reason: 'text' });
    expect(layerProbe.commits, 'the draft of the committed arguments was flushed').toHaveLength(1);

    (store.transientToolPreview as { current: boolean }).current = false;
    const settled = await press(m.rendered().facade, jumpToBaseline());

    expect(settled, 'without a preview the live arguments are the draft: there is none').toMatchObject({
      status: 'published',
    });
    expect(layerProbe.commits, 'and nothing more was flushed').toHaveLength(1);
    m.unmount();
  });
});

describe('a canvas that is another one by the time the paint ends', () => {
  it('leaves the canvas alone and marks the accepted state to be drawn again, through the latest commit', async () => {
    const m = mount();
    const later: HistoryCommandUi = { notify: vi.fn(), requestRedraw: vi.fn() };
    m.rerender(later);
    const canvas = document.createElement('canvas');
    canvas.width = cropped.width;
    canvas.height = cropped.height;
    const other = document.createElement('canvas');
    const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    let swapped = false;
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: () => real.get!.call(canvas),
      set: (value: number) => {
        real.set!.call(canvas, value);
        if (!swapped) {
          swapped = true;
          (m.rendered().store.canvasRef as { current: HTMLCanvasElement | null }).current = other;
        }
      },
    });
    (m.rendered().store.canvasRef as { current: HTMLCanvasElement | null }).current = canvas;

    const end = await press(m.rendered().facade, jumpToBaseline());

    expect(swapped).toBe(true);
    expect(end).toMatchObject({ status: 'refused', paint: { state: 'left' } });
    expect(later.requestRedraw, 'asked once, of the latest commit').toHaveBeenCalledTimes(1);
    expect(m.ui.requestRedraw, 'and not of the render the runner was built in').not.toHaveBeenCalled();
    expect(pageView().operationHeld()).toBe(false);
    m.unmount();
  });
});

describe('a provider that goes away alone, while the Store stays', () => {
  it('ends a command that is waiting, as unmounted, and lets the page go while the Store lives on', async () => {
    const m = mount({ switchable: true });
    const facade = m.rendered().facade;
    const earlier = pageView().holdHeavy('a background presentation', { optional: true })!;
    expect(earlier).toBeTruthy();
    let run!: ReturnType<HistoryCommandsFacade['press']>;
    act(() => {
      run = facade.press('Undo', jumpToBaseline());
    });

    act(() => m.dropProvider());
    earlier();

    expect(await run.done).toMatchObject({ status: 'refused', reason: 'unmounted' });
    expect(pageView().operationHeld(), 'the page is free').toBe(false);
    expect(m.ui.notify, 'an ended lifetime says nothing').not.toHaveBeenCalled();
    expect(m.state().historyIndex, 'the timeline did not move').toBe(1);
    act(() => {
      m.rendered().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true });
    });
    expect(m.state().hasUnsavedChanges, 'the Store itself is still live').toBe(true);
    const after = await facade.press('Undo', jumpToBaseline()).done;
    expect(after).toMatchObject({ status: 'refused', reason: 'unmounted' });
    m.unmount();
  });

  it('gives up a kept putting back: the canvas says it cannot be read, and the runner recovers nothing any more', async () => {
    const m = mount({ switchable: true });
    const { canvas, fault } = canvasThatCannotBePutBack();
    (m.rendered().store.canvasRef as { current: HTMLCanvasElement | null }).current = canvas;
    fault.after = 1;
    await press(m.rendered().facade, jumpToBaseline());
    const facade = m.rendered().facade;
    expect(facade.recovering()).toBe(true);

    act(() => m.dropProvider());

    expect(presentationUnavailable(canvas), 'a paint the state does not hold may be on this canvas').not.toBeNull();
    expect(facade.recovering()).toBe(false);
    expect(facade.recover()).toBeNull();
    expect(m.state().documentId, 'the Store is still live').toBe(m.documentId);
    fault.settle();
    m.unmount();
  });
});
