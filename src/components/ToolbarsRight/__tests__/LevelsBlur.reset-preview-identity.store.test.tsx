/**
 * PEWORK-2390: the Levels and Blur bars' Reset cancel whatever preview the layer id they were rendered with now holds,
 * drop any queued slider input and put the default values back. A click meant for one preview can discard another. The
 * same defect the Colors bar has (PEWORK-2283), on the same pattern of witness.
 *
 * `it.fails` marks what Reset does not do yet: it passes while the defect is there and fails once it is fixed, when it
 * becomes an ordinary test. The other tests are controls that must hold before and after the fix. A stale click is the
 * button's own handler, kept from an earlier render. Whether a pointer can really deliver such a click late is not
 * established here.
 *
 * The REAL StoreProvider, CurrentToolProvider and useLayers with the real bars. Stubs: a hand-stepped
 * requestAnimationFrame, createImageBitmap, and the layer renderer, which records what the canvas would show.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { type FC, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { documentFrameFromSize, type DocumentFrame } from '../../../contexts/document-frame.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import { overrideCanvasFilterSupport } from '../../../util/canvas-filter.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import Blur from '../Blur/Blur.tsx';
import Levels from '../Levels/Levels.tsx';

const draw = vi.hoisted(() =>
  vi.fn<(canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean>()
);
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: draw };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

const makeLayer = (id: string, order: number): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: new OffscreenCanvas(40, 20),
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, width: 40, height: 20 },
  presentationBounds: null,
  operations: [],
  source: { kind: 'blank', color: '#aa0000', opacity: 1, pos: { x: 0, y: 0, width: 40, height: 20 } },
});

type Live = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  tool: ReturnType<typeof useCurrentTool>;
};
type Panel = {
  name: string;
  tool: 'levels' | 'blur';
  Bar: FC;
  slider: RegExp;
  /** The value the panel's first tool setting holds. */
  value: () => number;
  /** Two slider positions inside the control's range. */
  first: string;
  second: string;
  /** A preview another tool stages on the same layer. */
  other: () => object;
};
const PANELS: Panel[] = [
  {
    name: 'Levels',
    tool: 'levels',
    Bar: Levels,
    slider: /brightness/i,
    value: () => (probe.tool.toolArgs as { brightness: number }).brightness,
    first: '40',
    second: '70',
    other: () => ({ ...defaultSettings.blur, radius: 3 }),
  },
  {
    name: 'Blur',
    tool: 'blur',
    Bar: Blur,
    slider: /blur/i,
    value: () => (probe.tool.toolArgs as { radius: number }).radius,
    first: '4',
    second: '7',
    other: () => ({ ...defaultSettings.color, grayscale: 40 }),
  },
];
let panel: Panel;
let probe: Live;
function Probe() {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const tool = useCurrentTool();
  useLayoutEffect(() => {
    probe = { store, dispatch, layers, tool };
  });
  return null;
}

/** A requestAnimationFrame the test steps by hand, whose cancel really cancels. */
function controlledFrames() {
  const queued = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queued.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void queued.delete(id));
  return {
    pending: () => queued.size,
    run: () =>
      act(() => {
        const due = [...queued.values()];
        queued.clear();
        due.forEach((callback) => callback(0));
      }),
  };
}
let frames: ReturnType<typeof controlledFrames>;

/**
 * Two layers, `A` below `B`; `B` is active. Every photo uses the same layer ids. The outgoing preview records are dropped
 * first, as the product's new-document path does.
 */
function openDocument(documentId: string) {
  const layers: LayersRecord = { A: makeLayer('A', 0), B: makeLayer('B', 1) };
  probe.store.previewLayers.current = {};
  act(() =>
    probe.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `${documentId}-open`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'A',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, activeLayerId: 'B' },
      },
    })
  );
  frames.run();
}

function mount() {
  render(
    <StoreProvider>
      <CurrentToolProvider>
        <Probe />
        <panel.Bar />
      </CurrentToolProvider>
    </StoreProvider>
  );
  act(() => {
    probe.store.canvasRef.current = document.createElement('canvas');
    probe.store.toolOverlayRef.current = document.createElement('canvas');
  });
  openDocument('one');
  act(() => probe.dispatch({ type: 'SET_TOOL_NAME', payload: panel.tool }));
  frames.run();
}

const move = (value: string) =>
  act(() => void fireEvent.change(screen.getByRole('slider', { name: panel.slider }), { target: { value } }));
/** A slider move taken as far as its preview. */
const adjust = (value: string) => {
  move(value);
  frames.run();
};
const resetButton = () => screen.getByTestId<HTMLButtonElement>('undo-button-reset');
const clickReset = () => act(() => void fireEvent.click(resetButton()));

/** The Reset handler as this render made it: what a click delivered late still carries. */
function keptReset() {
  const node = resetButton();
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps$'))!;
  const { onClick } = (node as unknown as Record<string, { onClick: () => void }>)[key]!;
  return () => act(() => void onClick());
}

/** What the canvas shows when neither layer carries an adjustment. */
const UNADJUSTED = JSON.stringify([
  ['A', []],
  ['B', []],
]);
const recordOf = (id: string) => probe.store.previewLayers.current[id];
const setting = () => panel.value();
const state = () => ({
  previews: { ...probe.store.previewLayers.current },
  setting: setting(),
  shown: probe.store.canvasRef.current!.dataset.shown,
  queued: frames.pending(),
  history: probe.store.getCurrentState().history.length,
  dirty: probe.store.getCurrentState().hasUnsavedChanges,
});

/** Reset must have left everything as it was, down to the identity of each preview record. */
const expectUntouched = (before: ReturnType<typeof state>) => {
  const after = state();
  expect(after).toEqual(before);
  for (const [id, record] of Object.entries(before.previews)) expect(recordOf(id)).toBe(record);
};

beforeEach(() => {
  localStorage.clear();
  Object.assign(lastSavedSettings.levels, defaultSettings.levels);
  Object.assign(lastSavedSettings.blur, defaultSettings.blur);
  Object.assign(lastSavedSettings.color, defaultSettings.color);
  overrideCanvasFilterSupport(true);
  frames = controlledFrames();
  vi.spyOn(globalThis, 'createImageBitmap').mockResolvedValue({
    width: 40,
    height: 20,
    close: vi.fn(),
  } as unknown as ImageBitmap);
  draw.mockImplementation((canvas, layers) => {
    canvas.dataset.shown = JSON.stringify(
      layers.map((layer) => [
        layer.id,
        layer.operations.flatMap((operation) => ('args' in operation && operation.enabled ? [operation.args] : [])),
      ])
    );
    return true;
  });
});
afterEach(() => {
  overrideCanvasFilterSupport(null);
  draw.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(PANELS)('$name Reset', (chosen) => {
  beforeEach(() => {
    panel = chosen;
  });

  describe('controls', () => {
    it('is disabled while there is nothing to discard', () => {
      mount();

      expect(resetButton()).toBeDisabled();
    });

    it('discards its own preview and the queued input, repaints the accepted layer and leaves History alone', () => {
      mount();
      const accepted = state();
      adjust(panel.first);
      expect(state().shown).not.toBe(accepted.shown);
      move(panel.second);
      expect(frames.pending()).toBe(1);

      clickReset();
      frames.run();

      expect(state()).toEqual({ ...accepted, shown: UNADJUSTED, previews: {}, setting: 0 });
      expect(resetButton()).toBeDisabled();
    });

    it('after another photo is shown, a fresh click discards that photo preview', () => {
      mount();
      adjust(panel.first);
      openDocument('two');
      adjust(panel.second);

      clickReset();

      expect(recordOf('B')).toBeUndefined();
      expect(state()).toMatchObject({ setting: 0, shown: UNADJUSTED, queued: 0 });
    });
  });

  /** What can stand where a kept Reset click's preview was, each with the setup checks that prove it is there. */
  const REPLACEMENTS: Record<string, () => void> = {
    'the preview of another photo that uses the same layer id': () => {
      openDocument('two');
      adjust(panel.second);
      expect(recordOf('B')).toBeDefined();
    },
    'a photo that has no preview': () => {
      openDocument('two');
      expect(recordOf('B')).toBeUndefined();
    },
    'the preview of the layer selected since': () => {
      act(() => probe.layers.setActiveLayer('A'));
      frames.run();
      adjust(panel.second);
      expect(recordOf('A')).toBeDefined();
    },
    'a newer preview of the same layer': () => {
      const first = recordOf('B');
      adjust(panel.second);
      expect(recordOf('B')).not.toBe(first);
    },
    'a preview another tool staged on the same layer': () => {
      let staged: unknown;
      act(() => {
        staged = probe.layers.tempUpdateLayer({ toolArgs: panel.other() as never });
      });
      expect(staged).toBe(true);
    },
  };
  const queueForAnotherPhoto = () => {
    openDocument('two');
    move(panel.second);
    expect(frames.pending()).toBe(1);
  };

  /** A Reset click kept from a preview, then `replace` puts something else where that preview was. */
  function keptClickThen(replace: () => void) {
    mount();
    adjust(panel.first);
    const late = keptReset();
    replace();
    return { late, before: state() };
  }

  // The setups run as ordinary tests too: inside `it.fails` a broken one would pass for the defect.
  describe('a click meant for a preview that is gone', () => {
    for (const [what, replace] of Object.entries(REPLACEMENTS)) {
      it(`control: sets up ${what}`, () => {
        keptClickThen(replace);
      });

      it.fails(`(open defect) leaves ${what} alone`, () => {
        const { late, before } = keptClickThen(replace);

        late();

        expectUntouched(before);
      });
    }

    it('control: sets up slider input queued for another photo', () => {
      keptClickThen(queueForAnotherPhoto);
    });

    it('does not drop the slider input queued for another photo', () => {
      const { late } = keptClickThen(queueForAnotherPhoto);

      late();
      frames.run();

      expect(setting()).toBe(Number(panel.second));
      expect(recordOf('B')).toBeDefined();
    });
  });
});
