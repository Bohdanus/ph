import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../../../contexts/editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { SmudgeToolArea } from '../SmudgeToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import type { Layer, LayerPreviewRecord, LayersRecord } from '../../../contexts/layer-types.ts';
import { layersDifferOnlyByPresentation } from '../../../contexts/layer-presentation.ts';
import type { SmudgeToolArgs } from '../../../tools/smudge.ts';
import { toolProcessors } from '../../../tools/toolProcessors.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { LOCK_LAYER_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../../util/constants.ts';

/**
 * Cases the independent review of PEWORK-1047 found unpinned. Harness copied verbatim from
 * SmudgeToolArea.heldFence.store.test.tsx; only the layer-presentation wrapper and the cases below are new.
 *
 * PEWORK-1047: a large Smudge is held behind the "Large smudge" dialog at pointer-up and committed by "Wait" after
 * one paint yield (PEWORK-448). These cases run the REAL store, reducer, `useLayers` and `useHistory` around the real
 * component and hold the paint yield, so each change to the document or to its target lands in a chosen window:
 *
 * - DIALOG-OPEN: the stroke is held and the user has not answered when the store changes. The component re-renders,
 *   so the `updateLayerByTool` that "Wait" then reaches is a FRESH closure, and its render-snapshot check compares
 *   the changed store with itself.
 * - POST-WAIT: "Wait" was clicked and the paint yield is pending when the store changes. The closure is the click's.
 *
 * The tool area here is NOT keyed by document the way `Main` keys it (`documentId:documentRevision`, which remounts it
 * on any replacement or switch and so drops a held stroke through the unmount cleanup). The document-scope cases
 * therefore test the component's own fence, the defence that holds even without that remount.
 *
 * Every case asserts the same three things: no write (no Smudge render of the held stroke, no history append, no
 * document switch), no clearing of a preview the stroke does not own (a sentinel record in the new scope), and, for
 * a change inside the same document, that the stroke's own frozen preview does not outlive the refusal.
 *
 * Doubles, and why none is the thing under test: the pointer mapping (jsdom has no layout; `SmudgeToolArea.test.tsx`
 * explains the same double), the canvas renderer (no pixels in jsdom), the Smudge pixel processor (a recording stub:
 * what is fenced is the target, not the pixels), `useCurrentTool` (the toolbar provider is irrelevant here), and
 * `requestAnimationFrame` (the paint yield, held until the test releases it).
 */

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

/**
 * Pass-through wrapper over `sameLayerExceptPresentation`. When armed with a layer record, the first call whose FIRST
 * argument is that record (the component's `heldScopeIsCurrent` passes `scope.layer`, the record read at hold time)
 * queues `run` as a microtask. That puts a store change exactly between "the check returned" and "the first await
 * after it", deterministically and without any timer.
 */
const presentationHook = vi.hoisted(() => ({ armed: null as null | { layer: unknown; run: () => void } }));
vi.mock('../../../contexts/layer-presentation.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-presentation.ts')>();
  return {
    ...actual,
    sameLayerExceptPresentation: (previous: Layer | undefined, candidate: Layer | undefined) => {
      const armed = presentationHook.armed;
      if (armed && previous === armed.layer) {
        presentationHook.armed = null;
        queueMicrotask(armed.run);
      }
      return actual.sameLayerExceptPresentation(previous, candidate);
    },
  };
});

const toolState = vi.hoisted((): { toolArgs: SmudgeToolArgs | null } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) };
});

const pointerState = vi.hoisted(() => ({ isMouseDown: { current: false }, activePointer: null as number | null }));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointer !== null) return false;
      pointerState.activePointer = event.pointerId;
      pointerState.isMouseDown.current = true;
      return true;
    },
    isPointerMoveValid: () => pointerState.activePointer !== null && pointerState.isMouseDown.current,
    isPointerUpValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointer !== event.pointerId) return false;
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;
      return true;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    releasePointer: () => {
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;
    },
    isMouseDown: pointerState.isMouseDown,
  }),
}));

/** The paint yield: every `requestAnimationFrame` callback waits here until `releasePaint()`. */
const frames: FrameRequestCallback[] = [];
const releasePaint = async () => {
  await act(async () => {
    while (frames.length) frames.shift()!(performance.now());
    // `afterNextPaint` resolves from a `setTimeout(0)` inside the frame: let it, and the commit after it, run.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};

const size = { width: 200, height: 120 };
const frame = documentFrameFromSize(size);

const makeLayer = (id: string, order: number, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { width: 200, height: 120 } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, width: 200, height: 120 },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

const documentLayers = (tag: string, targetId = 'target'): LayersRecord => ({
  base: makeLayer('base', 0, { isBedrock: true, name: `${tag}-base` }),
  [targetId]: makeLayer(targetId, 1, { name: `${tag}-${targetId}` }),
  other: makeLayer('other', 2, { name: `${tag}-other` }),
});

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
};
const probe: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  const layers = useLayers();
  const history = useHistory();
  // Every render: the test always drives the latest closures, as a component would.
  useLayoutEffect(() => {
    probe.current = { store, dispatch, layers, history };
  });
  return null;
};
/** Unmounts the tool area alone, as a tool switch does: the store stays mounted. */
const surfaceToggle: { hide: (() => void) | null } = { hide: null };
const SurfaceHost = () => {
  const [shown, setShown] = useState(true);
  useLayoutEffect(() => {
    surfaceToggle.hide = () => setShown(false);
  });
  return shown ? <SmudgeToolArea className="smudge-surface" overlayCtxRef={{ current: null }} /> : null;
};
const hideSurface = () => act(() => surfaceToggle.hide!());
const P = () => probe.current!;
const live = () => P().store.getCurrentState();
const previews = () => P().store.previewLayers.current;

const openDocument = (documentId: string, layers: LayersRecord, activeLayerId: string, retainOutgoing = false) => {
  act(() => {
    P().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        ...(retainOutgoing ? { retainOutgoing } : {}),
        history: [
          {
            id: `baseline-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: activeLayerId,
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId, totalSize: size, documentFrame: frame, hasImage: true, toolName: 'smudge' },
      },
    });
  });
};

/** Every args object the (stubbed) Smudge processor rendered, previews and commits alike. */
const smudgeRenders: SmudgeToolArgs[] = [];
const FAR = 4000;
const hugeArgs = (): SmudgeToolArgs => ({ toolName: 'smudge', size: 500, hardness: 0.5, strength: 60, points: [] });
/** The held stroke's renders: only the full stroke reaches its release point, previews stop before it. */
const heldStrokeRenders = () => smudgeRenders.filter((args) => args.points.some((point) => point.x === FAR + 100));

const mount = () => {
  const view = render(
    <StoreProvider>
      <ProbeHost />
      <SurfaceHost />
    </StoreProvider>
  );
  act(() => {
    P().store.canvasRef.current = document.createElement('canvas');
    P().store.toolOverlayRef.current = document.createElement('canvas');
  });
  openDocument('D1', documentLayers('D1'), 'target');
  const surface = view.container.querySelector('.smudge-surface') as HTMLDivElement;
  return { view, surface };
};

/** Press, a cheap move (previewed), two slow moves (preview frozen), release: the "Large smudge" dialog opens. */
const holdHugeStroke = (surface: HTMLDivElement) => {
  const at = (x: number) => ({ button: 0, pointerId: 1, clientX: x, clientY: 20 });
  fireEvent.pointerDown(surface, at(20));
  fireEvent.pointerMove(surface, at(100));
  fireEvent.pointerMove(surface, at(FAR));
  fireEvent.pointerMove(surface, at(FAR + 100));
  fireEvent.pointerUp(surface, at(FAR + 100));
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Large smudge');
  // The frozen preview the stroke left: the only record a refusal may drop.
  const own = previews().target;
  expect(own?.toolArgs).toMatchObject({ toolName: 'smudge' });
  expect(heldStrokeRenders()).toHaveLength(0);
  return own!;
};
const clickWait = () => fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));

const sentinelRecord = (id: string): LayerPreviewRecord => ({ layer: makeLayer(id, 1, { name: 'sentinel' }) });

type Scenario = {
  name: string;
  /** Runs before the stroke, e.g. an earlier edit to undo. */
  before?: () => Promise<void>;
  change: () => Promise<void> | void;
  /** The scope the change leaves behind: the sentinel goes on this layer id there. */
  scope: 'same-document' | 'other-document';
  sentinelId: string;
  /** The change places its own sentinel (it must exist before an unmount inside the change). */
  placesSentinel?: boolean;
};

/** The last sentinel placed: a change that unmounts reads it from here, since the map may have lost it. */
let placedSentinel: LayerPreviewRecord | null = null;
const placeSentinel = (id: string) => {
  const record = sentinelRecord(id);
  previews()[id] = record;
  placedSentinel = record;
  return record;
};

const runScenario = async (scenario: Scenario, window: 'dialog-open' | 'post-wait') => {
  const { surface } = mount();
  await scenario.before?.();
  const own = holdHugeStroke(surface);
  if (window === 'post-wait') {
    clickWait();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(heldStrokeRenders()).toHaveLength(0);
  }

  await scenario.change();
  const sentinel = scenario.placesSentinel ? placedSentinel : placeSentinel(scenario.sentinelId);
  expect(sentinel).not.toBeNull();
  const after = live();

  if (window === 'dialog-open' && screen.queryByRole('dialog')) clickWait();
  await releasePaint();

  const now = live();
  // No write: the Smudge never rendered the held stroke, the timeline and the document are the ones the change left.
  expect(heldStrokeRenders()).toEqual([]);
  expect(now.documentId).toBe(after.documentId);
  expect(now.history).toBe(after.history);
  expect(now.historyIndex).toBe(after.historyIndex);
  // A presentation cache may still land (durable projection, promotion); nothing logical may.
  expect(layersDifferOnlyByPresentation(after.layers, now.layers)).toBe(true);
  // No preview clearing in the new scope.
  expect(previews()[scenario.sentinelId]).toBe(sentinel);
  // And the stroke's own frozen preview does not outlive the refusal.
  if (scenario.scope === 'same-document') expect(previews().target).not.toBe(own);
};

beforeEach(() => {
  resetDocumentGestures();
  frames.length = 0;
  smudgeRenders.length = 0;
  placedSentinel = null;
  presentationHook.armed = null;
  drawLayersToCanvas.mockClear();
  pointerState.activePointer = null;
  pointerState.isMouseDown.current = false;
  toolState.toolArgs = hugeArgs();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.spyOn(toolProcessors.smudge, 'imageProcessor').mockImplementation(
    () =>
      ((args: SmudgeToolArgs) => {
        smudgeRenders.push(args);
        return [new OffscreenCanvas(200, 120)];
      }) as never
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  probe.current = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const namesOf = (call: unknown[]) => (call[1] as Layer[]).map((layer) => layer.name);
const lockedOf = (call: unknown[], id: string) => (call[1] as Layer[]).find((layer) => layer.id === id)?.locked;
describe('held large Smudge fence, gaps found by the independent review (PEWORK-1047)', () => {
  const extra: Scenario[] = [
    {
      // Kills: `current.historyIndex === scope.historyIndex` loosened to `>=`. The existing redo case also changes the
      // target record, so the layer comparison refuses it even when the cursor comparison lets it through.
      name: 'redo an edit to ANOTHER layer (cursor moves forward, target unchanged)',
      before: async () => {
        act(() => P().layers.updateLayer('other', { locked: true }, LOCK_LAYER_ACTION));
        await act(async () => {
          await P().history.undo();
        });
      },
      change: () =>
        act(async () => {
          await P().history.redo();
        }),
      scope: 'same-document',
      sentinelId: 'base',
    },
    {
      // Kills: the target comparison reading the render closure's `layers` instead of the live store. After the paint
      // yield the closure is the click's, so only the live record shows a change made outside the timeline, and only a
      // preview another owner put on the target tells a fence refusal from the writer's own refusal clearing the slot.
      name: 'change the target record outside the timeline, with another owner preview on the target',
      change: () =>
        act(() => {
          const current = live();
          P().dispatch({
            type: 'BATCH_UPDATES',
            payload: {
              layers: {
                ...current.layers,
                target: { ...current.layers.target!, pos: { x: 7, y: 0, width: 200, height: 120 } },
              },
            },
          });
        }),
      scope: 'same-document',
      sentinelId: 'target',
    },
  ];

  describe.each(['dialog-open', 'post-wait'] as const)('a change in the %s window', (window) => {
    it.each(extra.map((scenario) => [scenario.name, scenario] as const))(
      '%s: no write, no history, no preview clearing in the new scope',
      async (_name, scenario) => {
        await runScenario(scenario, window);
      }
    );
  });

  // Kills: an `await` (a microtask is enough) between the scope check and the `updateLayerByTool` call. A store change
  // queued the instant the check returns must land AFTER the commit, because check and dispatch are one synchronous block.
  it('the scope check and the commit are one synchronous block: a change queued by the check lands after the commit', async () => {
    const { surface } = mount();
    holdHugeStroke(surface);
    const heldLayer = live().layers.target;
    const before = live();
    clickWait();
    presentationHook.armed = {
      layer: heldLayer,
      run: () => P().layers.updateLayer('other', { locked: true }, LOCK_LAYER_ACTION),
    };

    await releasePaint();

    expect(presentationHook.armed).toBeNull();
    const now = live();
    // [baseline, the held stroke, the lock]: the stroke committed first, the queued change came after it.
    expect(now.history).toHaveLength(before.history.length + 2);
    expect(now.history.at(-2)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
    expect(now.history.at(-1)).toMatchObject({ actionName: LOCK_LAYER_ACTION });
    expect(heldStrokeRenders().length).toBeGreaterThan(0);
  });

  // Kills: `dropHeldPreviewRef` frozen at the first render. The unmount cleanup repaints through it, and a repaint through
  // the first render's closure paints the layer set the document had when the tool area mounted.
  it('the unmount cleanup repaints from the latest render, not the first', async () => {
    const { surface } = mount();
    holdHugeStroke(surface);
    act(() => P().layers.updateLayer('other', { locked: true }, LOCK_LAYER_ACTION));
    expect(live().layers.other!.locked).toBe(true);
    drawLayersToCanvas.mockClear();

    hideSurface();

    expect(previews().target).toBeUndefined();
    const paints = drawLayersToCanvas.mock.calls;
    expect(paints.length).toBeGreaterThan(0);
    for (const call of paints) expect(lockedOf(call, 'other')).toBe(true);
  });

  // Kills: the own-preview check widened to also drop when the slot is EMPTY. A departing document's writer clears the
  // preview map; the refusal must then touch nothing, in particular it must not repaint the abandoned document.
  it('a refusal in a replaced document (preview map already cleared) does not repaint the abandoned document', async () => {
    const { surface } = mount();
    holdHugeStroke(surface);
    clickWait();
    openDocument('D2', documentLayers('D2', 'd2-layer'), 'd2-layer');
    act(() => P().store.clearPreviewLayers());
    drawLayersToCanvas.mockClear();

    await releasePaint();

    expect(heldStrokeRenders()).toEqual([]);
    for (const call of drawLayersToCanvas.mock.calls)
      expect(namesOf(call).some((name) => name.startsWith('D1-'))).toBe(false);
  });
});
