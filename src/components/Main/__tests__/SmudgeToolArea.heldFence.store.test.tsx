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
import { captureDocumentSlice } from '../../../contexts/document-slice.ts';
import type { Layer, LayerPreviewRecord, LayersRecord } from '../../../contexts/layer-types.ts';
import { layersDifferOnlyByPresentation } from '../../../contexts/layer-presentation.ts';
import type { ToolArgs } from '../../../contexts/tool-types.ts';
import type { SmudgeToolArgs } from '../../../tools/smudge.ts';
import { toolProcessors } from '../../../tools/toolProcessors.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import {
  discardFilterGalleryDraftsBeforeLayerCommand,
  hasFilterGalleryDraftOwners,
} from '../../../hooks/filter-gallery-draft.ts';
import { LOCK_LAYER_ACTION, OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../../util/constants.ts';

/**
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

/** A committed edit to the target, made through the real writer, to give undo/redo something to move. */
const commitEarlierEdit = async () => {
  await act(async () => {
    const ok = await P().layers.updateLayerByTool({
      id: 'target',
      toolArgs: { ...hugeArgs(), size: 3, points: [{ x: 1, y: 1 }] } as ToolArgs,
    });
    expect(ok).toBe(true);
  });
};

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

let twinB: ReturnType<typeof captureDocumentSlice> | null = null;

/** The last sentinel placed: a change that unmounts reads it from here, since the map may have lost it. */
let placedSentinel: LayerPreviewRecord | null = null;
const placeSentinel = (id: string) => {
  const record = sentinelRecord(id);
  previews()[id] = record;
  placedSentinel = record;
  return record;
};

const scenarios: Scenario[] = [
  {
    name: 'switch to a new document (fresh layer ids)',
    change: () => openDocument('D2', documentLayers('D2', 'd2-layer'), 'd2-layer'),
    scope: 'other-document',
    sentinelId: 'd2-layer',
  },
  {
    name: 'switch to a parked-style document that reuses the target layer id',
    change: () => openDocument('D2', documentLayers('D2'), 'target', true),
    scope: 'other-document',
    sentinelId: 'target',
  },
  {
    // The same id with a fresh timeline: index, branch and the (logically identical) target all match the hold, and
    // only the document revision says it is another document.
    name: 'replace the document under the same id (only the revision moves)',
    change: () => openDocument('D1', documentLayers('D1'), 'target'),
    scope: 'other-document',
    sentinelId: 'target',
  },
  {
    // Two parked photos with the same revision, timeline and layers: only the document id tells them apart.
    name: 'switch to a parked twin document with the same revision',
    before: async () => {
      const d1 = captureDocumentSlice(live());
      openDocument('twin-B', documentLayers('twin'), 'target', true);
      twinB = captureDocumentSlice(live());
      act(() => P().dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: d1 } }));
      openDocument('twin-C', documentLayers('twin'), 'target', true);
      expect(live().documentRevision).toBe(twinB.documentRevision);
    },
    change: () => {
      act(() => P().dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: twinB! } }));
      expect(live().documentId).toBe('twin-B');
    },
    scope: 'other-document',
    sentinelId: 'target',
  },
  {
    name: 'delete the target',
    change: () => act(() => P().layers.removeLayer('target')),
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    name: 'lock the target',
    change: () => act(() => P().layers.updateLayer('target', { locked: true }, LOCK_LAYER_ACTION)),
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    name: 'undo an earlier edit to the target',
    before: commitEarlierEdit,
    change: () =>
      act(async () => {
        await P().history.undo();
      }),
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    // The target is untouched, so only the cursor says the timeline moved: a commit here would truncate the redo tail.
    name: 'undo an edit to ANOTHER layer (target unchanged)',
    before: async () => {
      act(() => P().layers.updateLayer('other', { locked: true }, LOCK_LAYER_ACTION));
    },
    change: () =>
      act(async () => {
        await P().history.undo();
      }),
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    // A disabled-step toggle moves only `branchRevision`: the cursor and the target record stay put.
    name: 'toggle an earlier history step disabled (only the branch revision moves)',
    before: async () => {
      act(() => P().layers.updateLayer('other', { locked: true }, LOCK_LAYER_ACTION));
    },
    change: async () => {
      const held = live();
      await act(async () => {
        await P().history.toggleDisabled(live().history.at(-1)!.id);
      });
      expect(live().historyIndex).toBe(held.historyIndex);
      expect(live().branchRevision).not.toBe(held.branchRevision);
    },
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    name: 'redo an edit to the target',
    before: async () => {
      await commitEarlierEdit();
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
    name: 'replace the target source with another committed edit',
    change: commitEarlierEdit,
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    name: 'delete the target, then undo: the SAME layer id is back',
    change: async () => {
      act(() => P().layers.removeLayer('target'));
      await act(async () => {
        await P().history.undo();
      });
      expect(live().layers.target).toBeDefined();
    },
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    // Not a production writer (BATCH_UPDATES is metadata-only there): the seam for a target change that leaves the
    // timeline alone, which only the layer-record comparison can see.
    name: 'change the target record outside the timeline',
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
    sentinelId: 'base',
  },
  {
    name: 'unmount the surface',
    change: hideSurface,
    scope: 'same-document',
    sentinelId: 'base',
  },
  {
    name: 'switch to a document reusing the target id, then unmount the surface',
    change: () => {
      openDocument('D2', documentLayers('D2'), 'target', true);
      placeSentinel('target');
      hideSurface();
    },
    scope: 'other-document',
    sentinelId: 'target',
    placesSentinel: true,
  },
];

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
  twinB = null;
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

describe('SmudgeToolArea held large stroke against the real store (PEWORK-1047)', () => {
  describe('the unchanged control', () => {
    it.each(['dialog-open', 'post-wait'] as const)(
      'commits exactly once, on the original target, with the whole stroke (%s window)',
      async () => {
        const { surface } = mount();
        holdHugeStroke(surface);
        const before = live();

        clickWait();
        expect(heldStrokeRenders()).toEqual([]);
        await releasePaint();

        const now = live();
        expect(now.documentId).toBe('D1');
        expect(now.history).toHaveLength(before.history.length + 1);
        expect(now.history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
        expect(heldStrokeRenders().length).toBeGreaterThan(0);
        expect((now.history.at(-1)!.args as SmudgeToolArgs).points).toHaveLength(4);
        expect(previews().target).toBeUndefined();
        expect(screen.queryByRole('dialog')).toBeNull();
      }
    );

    it('still commits once when only a presentation cache of the target is republished while the dialog is open', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      const held = live();
      act(() => {
        const current = live();
        P().store.publishRuntimePresentation({
          ...current.layers,
          target: { ...current.layers.target!, bitmap: { width: 200, height: 120 } as ImageBitmap },
        });
      });
      const republished = live();
      // A cache publication only: the target record changed, the timeline did not.
      expect(republished.layers.target).not.toBe(held.layers.target);
      expect(republished.history).toBe(held.history);
      expect(republished.branchRevision).toBe(held.branchRevision);

      clickWait();
      await releasePaint();

      expect(live().history).toHaveLength(republished.history.length + 1);
      expect(live().history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
      expect(heldStrokeRenders().length).toBeGreaterThan(0);
      // The row has its pixels: the stroke was rendered over the republished cache, not left out of its own commit.
      expect(live().layers.target!.bitmap).not.toBe(republished.layers.target!.bitmap);
    });

    it('commits once on the original target after a switch away and back to the same unchanged document', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      const d1 = captureDocumentSlice(live());
      openDocument('D2', documentLayers('D2'), 'target', true);
      act(() => P().dispatch({ type: 'SWITCH_DOCUMENT', payload: { incoming: d1 } }));
      expect(live().documentId).toBe('D1');

      clickWait();
      await releasePaint();

      expect(live().documentId).toBe('D1');
      expect(live().history).toHaveLength(d1.history.length + 1);
      expect(live().history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
      expect(heldStrokeRenders().length).toBeGreaterThan(0);
    });

    it('commits once on the held target when only the active layer changed while the dialog was open', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      act(() => P().layers.setActiveLayer('other'));
      const before = live();
      expect(before.activeLayerId).toBe('other');

      clickWait();
      await releasePaint();

      // Selecting a layer is not an edit (no history): the stroke still belongs to the layer it was drawn on.
      expect(live().history).toHaveLength(before.history.length + 1);
      expect(live().history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
    });

    it("Cancel after a switch to a document reusing the target id leaves that document's preview alone", async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      openDocument('D2', documentLayers('D2'), 'target', true);
      const foreign = placeSentinel('target');
      const after = live();

      fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
      await releasePaint();

      expect(previews().target).toBe(foreign);
      expect(live().history).toBe(after.history);
      expect(heldStrokeRenders()).toEqual([]);
    });

    it('Cancel smudge writes nothing and drops only its own preview', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      const sentinel = placeSentinel('base');
      const before = live();

      fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
      await releasePaint();

      expect(live().history).toBe(before.history);
      expect(heldStrokeRenders()).toEqual([]);
      expect(previews().target).toBeUndefined();
      expect(previews().base).toBe(sentinel);
    });
  });

  describe.each(['dialog-open', 'post-wait'] as const)('a change in the %s window', (window) => {
    it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))(
      '%s: no write, no history, no preview clearing in the new scope',
      async (_name, scenario) => {
        await runScenario(scenario, window);
      }
    );
  });

  it('a refusal after the paint yield leaves a preview another owner put on the target alone', async () => {
    const { surface } = mount();
    holdHugeStroke(surface);
    clickWait();
    act(() => P().layers.updateLayer('target', { locked: true }, LOCK_LAYER_ACTION));
    const foreign = placeSentinel('target');
    const after = live();

    await releasePaint();

    expect(heldStrokeRenders()).toEqual([]);
    expect(live().history).toBe(after.history);
    expect(previews().target).toBe(foreign);
  });

  describe('duplicate confirmation', () => {
    it('two Wait activations before React re-renders commit once', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      const before = live();
      const button = screen.getByTestId('confirm-dialog-confirm-button');
      const propsKey = Object.keys(button).find((key) => key.startsWith('__reactProps$'))!;
      const { onClick } = (button as unknown as Record<string, { onClick: () => void }>)[propsKey]!;

      act(() => {
        onClick();
        onClick();
      });
      await releasePaint();

      expect(live().history).toHaveLength(before.history.length + 1);
      expect(heldStrokeRenders().length).toBeGreaterThan(0);
    });

    it('a press on the surface during the paint yield starts nothing', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      clickWait();
      const rendersBefore = smudgeRenders.length;
      fireEvent.pointerDown(surface, { button: 0, pointerId: 2, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(surface, { button: 0, pointerId: 2, clientX: 30, clientY: 10 });
      expect(smudgeRenders).toHaveLength(rendersBefore);
      await releasePaint();
      expect(heldStrokeRenders().length).toBeGreaterThan(0);
    });
  });

  /**
   * PEWORK-1375: the frozen preview shows only part of the stroke, so nothing but the user's answer may settle it. The
   * unscoped flush here is the real one that tool switch, export and the layer commands run.
   */
  describe('an implicit flush never publishes the frozen partial preview (PEWORK-1375)', () => {
    const smudgeRows = () =>
      live().history.filter((entry) => (entry.args as { toolName?: string } | undefined)?.toolName === 'smudge');
    const flush = () => {
      let returned: LayersRecord | null = null;
      act(() => {
        returned = P().layers.commitDirtyTool();
      });
      return returned as LayersRecord | null;
    };

    it.each(['dialog-open', 'post-wait'] as const)(
      'a flush in the %s window records nothing, and the accepted stroke then commits once, in full',
      async (window) => {
        const { surface } = mount();
        const own = holdHugeStroke(surface);
        const before = live();
        if (window === 'post-wait') clickWait();

        const flushed = flush();
        expect(flushed?.target?.tmpCanvas).toBeNull();
        expect(live().history).toBe(before.history);
        expect(live().layers.target).toBe(before.layers.target);
        expect(previews().target).toBe(own);

        if (window === 'dialog-open') clickWait();
        await releasePaint();

        expect(live().history).toHaveLength(before.history.length + 1);
        expect(smudgeRows()).toHaveLength(1);
        expect((live().history.at(-1)!.args as SmudgeToolArgs).points).toHaveLength(4);
        expect(previews().target).toBeUndefined();
      }
    );

    it('a flush and then Cancel records nothing and drops the preview', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      const before = live();
      flush();
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
      await releasePaint();
      expect(live().history).toBe(before.history);
      expect(previews().target).toBeUndefined();
    });

    it.each(['dialog-open', 'post-wait'] as const)(
      'the autosave snapshot in the %s window leaves the partial pixels out and the preview in place',
      (window) => {
        const { surface } = mount();
        const own = holdHugeStroke(surface);
        if (window === 'post-wait') clickWait();
        const snapshot = P().layers.getLayersForAutosave();
        expect(snapshot?.target?.tmpCanvas).toBeNull();
        expect(previews().target).toBe(own);
      }
    );

    it.each(['dialog-open', 'post-wait'] as const)(
      'a tool switch (flush, then unmount) in the %s window records nothing and leaves no preview or owner',
      async (window) => {
        const { surface } = mount();
        holdHugeStroke(surface);
        const before = live();
        if (window === 'post-wait') clickWait();
        flush();
        hideSurface();
        expect(previews().target).toBeUndefined();
        expect(hasFilterGalleryDraftOwners()).toBe(false);
        await releasePaint();
        expect(live().history).toBe(before.history);
        expect(heldStrokeRenders()).toEqual([]);
      }
    );

    it.each(['dialog-open', 'post-wait'] as const)(
      'New Layer in the %s window records only the new layer',
      async (window) => {
        const { surface } = mount();
        holdHugeStroke(surface);
        const before = live();
        if (window === 'post-wait') clickWait();
        act(() => {
          P().layers.createBlankLayer({ name: 'New', pos: { x: 0, y: 0, width: 200, height: 120 } } as never);
        });
        expect(live().history).toHaveLength(before.history.length + 1);
        expect(smudgeRows()).toEqual([]);
        expect(previews().target).toBeUndefined();
        expect(screen.queryByRole('dialog')).toBeNull();
        const after = live();
        await releasePaint();
        expect(live().history).toBe(after.history);
      }
    );

    it('a layer command that discards drafts after Wait drops the partial pixels but keeps the accepted stroke', async () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      const before = live();
      clickWait();
      act(() => discardFilterGalleryDraftsBeforeLayerCommand());
      expect(previews().target).toBeUndefined();
      await releasePaint();
      expect(live().history).toHaveLength(before.history.length + 1);
      expect((live().history.at(-1)!.args as SmudgeToolArgs).points).toHaveLength(4);
    });

    it("another layer's preview is still flushed, and only the held one is kept", () => {
      const { surface } = mount();
      const own = holdHugeStroke(surface);
      const before = live();
      act(() => {
        P().layers.tempUpdateLayer({ id: 'other', toolArgs: { ...hugeArgs(), size: 3, points: [{ x: 1, y: 1 }] } });
      });
      flush();
      expect(live().history).toHaveLength(before.history.length + 1);
      expect(live().history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'other' });
      expect(previews()).toEqual({ target: own });
    });

    it('a newer preview on the held layer is not the held one and is flushed', () => {
      const { surface } = mount();
      holdHugeStroke(surface);
      act(() => {
        P().layers.tempUpdateLayer({ id: 'target', toolArgs: { ...hugeArgs(), size: 3, points: [{ x: 1, y: 1 }] } });
      });
      flush();
      expect(live().history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
      expect((live().history.at(-1)!.args as SmudgeToolArgs).points).toEqual([{ x: 1, y: 1 }]);
    });

    it.each(['Wait', 'Cancel'] as const)('%s releases ownership of the preview', async (answer) => {
      const { surface } = mount();
      holdHugeStroke(surface);
      expect(hasFilterGalleryDraftOwners()).toBe(true);
      if (answer === 'Wait') clickWait();
      else fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
      await releasePaint();
      expect(hasFilterGalleryDraftOwners()).toBe(false);
    });
  });
});

describe('SmudgeToolArea at 0% Strength against the real store (PEWORK-2238)', () => {
  const drag = (surface: HTMLDivElement) => {
    const at = (clientX: number) => ({ button: 0, pointerId: 1, clientX, clientY: 20 });
    fireEvent.pointerDown(surface, at(20));
    fireEvent.pointerMove(surface, at(60));
    fireEvent.pointerUp(surface, at(100));
  };

  it('writes no preview or history, and a positive stroke afterwards appends one entry', async () => {
    toolState.toolArgs = { ...hugeArgs(), size: 3, strength: 0 };
    const { surface } = mount();
    const before = live();

    await act(async () => drag(surface));

    expect(live().history).toBe(before.history);
    expect(live().layers).toBe(before.layers);
    expect(previews()).toEqual({});
    expect(smudgeRenders).toEqual([]);

    toolState.toolArgs = { ...hugeArgs(), size: 3 };
    // Any store change re-renders the surface, which then reads the new toolbar value.
    act(() => P().layers.updateLayer('other', { locked: true }, LOCK_LAYER_ACTION));
    const ready = live();
    await act(async () => drag(surface));

    expect(live().history).toHaveLength(ready.history.length + 1);
    expect(live().history.at(-1)).toMatchObject({ actionName: TOOL_ACTION, layerId: 'target' });
  });
});
