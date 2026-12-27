// A model of the slider value that waits for its animation frame (Blur, Levels, Sharpen, Color), checked against
// the real StoreProvider, WorkspaceProvider, CurrentToolProvider and useLayers with a requestAnimationFrame the test
// steps by hand. The model says what a frame may do; the sequences are seeded random walks over moves, frames, photo
// and layer switches, tool and mount changes, refusals and re-renders. PH_SLIDER_FRAME_SEQUENCES raises the count.
import { act, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect, useState, type ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { overrideCanvasFilterSupport } from '../../../util/canvas-filter.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import Blur from '../Blur/Blur.tsx';
import Color from '../Colors/Color.tsx';
import Levels from '../Levels/Levels.tsx';
import Sharpen from '../Sharpen/Sharpen.tsx';

vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: () => true };
});

type ToolKey = 'blur' | 'color' | 'levels' | 'sharpen';
type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
  owner: ReturnType<typeof useEditorWorkspace>;
};
const probe: { current: Probe | null } = { current: null };
const live = (): Probe => {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
};
const ui: { setShown: (shown: boolean) => void; rerender: () => void } = { setShown: () => {}, rerender: () => {} };

function Probe() {
  const [store, dispatch] = useStore();
  const tool = useCurrentTool();
  const owner = useEditorWorkspace();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, tool, owner };
  });
  return null;
}

/** The tool area: the bar is mounted only while its tool is selected, and can be hidden and shown again. */
function ToolArea({ tool, Bar }: { tool: ToolKey; Bar: ComponentType }) {
  const [{ toolName }] = useStore();
  const [shown, setShown] = useState(true);
  const [, setCount] = useState(0);
  useLayoutEffect(() => {
    ui.setShown = setShown;
    ui.rerender = () => setCount((count) => count + 1);
  }, []);
  return <>{shown && toolName === tool ? <Bar /> : null}</>;
}

const size = { width: 80, height: 60 };

function makeLayer(id: string, order: number): Layer {
  const pos = { x: 0, y: 0, width: 40, height: 20 };
  return {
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
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#336699', opacity: 1, pos },
  };
}

/** Every photo has the same two layer ids, so only the photo itself tells them apart. */
function photoPayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers: LayersRecord = { A: makeLayer('A', 0), B: makeLayer('B', 1) };
  const frame = documentFrameFromSize(size);
  return {
    documentId,
    history: [
      {
        id: `${documentId}-baseline`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'A',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      fileName: documentId,
      hasImage: true,
      activeLayerId: 'B',
    },
  };
}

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
    /** Runs what is due without act, for a caller that is itself inside a commit. */
    drain: () => {
      const due = [...queued.values()];
      queued.clear();
      due.forEach((callback) => callback(0));
    },
  };
}
let frames: ReturnType<typeof controlledFrames>;

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bars: Record<ToolKey, { Bar: ComponentType; sliders: Array<{ id: string; field: string }> }> = {
  blur: { Bar: Blur, sliders: [{ id: 'blur-slider', field: 'radius' }] },
  levels: {
    Bar: Levels,
    sliders: [
      { id: 'brightness-slider', field: 'brightness' },
      { id: 'contrast-slider', field: 'contrast' },
    ],
  },
  sharpen: {
    Bar: Sharpen,
    sliders: [
      { id: 'sharpen-amount', field: 'amount' },
      { id: 'sharpen-radius', field: 'radius' },
    ],
  },
  color: {
    Bar: Color,
    sliders: [
      { id: 'grayscale-slider', field: 'grayscale' },
      { id: 'sepia-slider', field: 'sepia' },
      { id: 'saturation-slider', field: 'saturation' },
    ],
  },
};

type Fields = Record<string, number>;
type LayerId = 'A' | 'B';
type PhotoMemory = { layer: LayerId; locks: Record<LayerId, boolean> };
type Queue = { layer: LayerId; base: Fields; pending: Fields };

const pickFields = (args: unknown, fields: string[]): Fields =>
  Object.fromEntries(fields.map((field) => [field, (args as Record<string, number>)[field]!]));

beforeEach(() => {
  localStorage.clear();
  for (const tool of ['blur', 'color', 'levels', 'sharpen'] as const) {
    Object.assign(lastSavedSettings[tool], defaultSettings[tool]);
  }
  overrideCanvasFilterSupport(true);
  frames = controlledFrames();
});

afterEach(() => {
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * The model. After a change to a slider the bar queues ONE frame that carries the latest value of every slider moved
 * since the last frame, laid over the values published before. Leaving the photo or the layer (or hiding the bar,
 * or selecting another tool) kills the frame. A frame that runs publishes one preview on the layer the slider was
 * moved on and one settings write, unless the preview is refused (the layer is locked when the frame runs), and
 * then it does neither.
 */
async function walk(tool: ToolKey, seed: number, sequences: number, length: number): Promise<string[]> {
  const { Bar, sliders } = bars[tool];
  const fields = sliders.map((slider) => slider.field);
  const random = seeded(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const failures: string[] = [];
  let published = 0;

  for (let sequence = 0; sequence < sequences && failures.length === 0; sequence++) {
    probe.current = null;
    Object.assign(lastSavedSettings[tool], defaultSettings[tool]);
    const view = render(
      <StoreProvider>
        <WorkspaceProvider>
          <CurrentToolProvider>
            <Probe />
            <ToolArea tool={tool} Bar={Bar} />
          </CurrentToolProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    act(() => {
      live().store.canvasRef.current = document.createElement('canvas');
      live().store.toolOverlayRef.current = document.createElement('canvas');
    });
    act(() => live().dispatch({ type: 'REPLACE_DOCUMENT', payload: photoPayload('w0') }));
    act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
    frames.run();

    const model = {
      photo: 'w0',
      layer: 'B' as LayerId,
      locks: { A: false, B: false } as Record<LayerId, boolean>,
      parked: new Map<string, PhotoMemory>(),
      toolSelected: true,
      shown: true,
      published: pickFields(lastSavedSettings[tool], fields),
      queue: null as Queue | null,
    };
    let counter = 0;
    const log: string[] = [];
    const sessionOf = (id: string) =>
      live()
        .owner.workspace.getSnapshot()
        .sessions.find((session) => session.data.documentId === id)?.id;
    const observe = () => ({
      args: live().tool.toolArgs,
      sourceRevision: live().tool.toolArgsSourceRevision,
      previews: { ...live().store.previewLayers.current },
      history: live().store.history.length,
    });
    const barMounted = () => view.container.querySelector(`#${sliders[0]!.id}`) !== null;
    const remember = (): PhotoMemory => ({ layer: model.layer, locks: { ...model.locks } });
    const leave = () => {
      model.queue = null;
    };

    for (let step = 0; step < length && failures.length === 0; step++) {
      const roll = random();
      const kind =
        roll < 0.28
          ? 'move'
          : roll < 0.46
            ? 'frame'
            : roll < 0.54
              ? 'addPhoto'
              : roll < 0.62
                ? 'switchTo'
                : roll < 0.66
                  ? 'replace'
                  : roll < 0.72
                    ? 'layer'
                    : roll < 0.77
                      ? 'discard'
                      : roll < 0.8
                        ? 'toolAway'
                        : roll < 0.83
                          ? 'toolBack'
                          : roll < 0.85
                            ? 'hide'
                            : roll < 0.87
                              ? 'show'
                              : roll < 0.91
                                ? 'rerender'
                                : roll < 0.93
                                  ? 'lock'
                                  : roll < 0.95
                                    ? 'presentation'
                                    : roll < 0.97
                                      ? 'rename'
                                      : 'storeRerender';
      const before = observe();
      let expectedWrite: Fields | null = null;
      let expectedPreview: LayerId | null = null;

      if (kind === 'move') {
        if (!model.shown || !model.toolSelected || !barMounted()) continue;
        const slider = pick(sliders);
        const input = view.container.querySelector<HTMLInputElement>(`#${slider.id}`)!;
        const min = Number(input.min);
        const max = Number(input.max);
        let value = min + Math.floor(random() * (max - min + 1));
        if (String(value) === input.value) value = value === max ? value - 1 : value + 1;
        log.push(`move(${slider.field}=${value})`);
        act(() => void fireEvent.change(input, { target: { value: String(value) } }));
        model.queue ??= {
          layer: model.layer,
          base: { ...model.published },
          pending: {},
        };
        model.queue.pending[slider.field] = value;
      } else if (kind === 'frame') {
        log.push('frame');
        const queue = model.queue;
        frames.run();
        if (queue) {
          const refused = model.locks[queue.layer];
          model.queue = null;
          if (!refused) {
            expectedWrite = { ...queue.base, ...queue.pending };
            expectedPreview = queue.layer;
            model.published = expectedWrite;
            published += 1;
          }
        }
      } else if (kind === 'addPhoto') {
        const id = `w${++counter}`;
        let ok = false;
        await act(async () => {
          ok = live().owner.addPhoto({ label: id, payload: photoPayload(id) as never }).ok;
        });
        log.push(`addPhoto(${id})=${ok}`);
        if (ok) {
          model.parked.set(model.photo, remember());
          model.photo = id;
          model.layer = 'B';
          model.locks = { A: false, B: false };
          leave();
        }
      } else if (kind === 'switchTo') {
        const ids = [...model.parked.keys()];
        if (ids.length === 0) continue;
        const target = pick(ids);
        let ok = false;
        await act(async () => {
          ok = (await live().owner.workspace.switchTo(sessionOf(target)!)).ok;
        });
        log.push(`switchTo(${target})=${ok}`);
        if (ok) {
          model.parked.set(model.photo, remember());
          const memory = model.parked.get(target)!;
          model.parked.delete(target);
          model.photo = target;
          model.layer = memory.layer;
          model.locks = { ...memory.locks };
          leave();
        }
      } else if (kind === 'replace') {
        // Open or New: the live photo is replaced, under a new id or (a reload) under its own.
        const id = random() < 0.5 ? model.photo : `r${++counter}`;
        log.push(`replace(${id})`);
        act(() => live().dispatch({ type: 'REPLACE_DOCUMENT', payload: photoPayload(id) }));
        model.photo = id;
        model.layer = 'B';
        model.locks = { A: false, B: false };
        leave();
      } else if (kind === 'layer') {
        const id = pick(['A', 'B'] as const);
        log.push(`layer(${id})`);
        act(() => live().dispatch({ type: 'SET_ACTIVE_LAYER', payload: id }));
        if (id !== model.layer) {
          model.layer = id;
          leave();
        }
      } else if (kind === 'discard') {
        // What a commit or a cancel does to the live preview, which would otherwise hold the photos in place.
        log.push('discard');
        act(() => {
          for (const key of Object.keys(live().store.previewLayers.current))
            delete live().store.previewLayers.current[key];
        });
      } else if (kind === 'toolAway') {
        log.push('toolAway');
        act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'brush' }));
        if (model.toolSelected) leave();
        model.toolSelected = false;
      } else if (kind === 'toolBack') {
        log.push('toolBack');
        act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
        model.toolSelected = true;
      } else if (kind === 'hide') {
        log.push('hide');
        act(() => ui.setShown(false));
        if (model.shown && model.toolSelected) leave();
        model.shown = false;
      } else if (kind === 'show') {
        log.push('show');
        act(() => ui.setShown(true));
        model.shown = true;
      } else if (kind === 'rerender') {
        log.push('rerender');
        act(() => ui.rerender());
      } else if (kind === 'lock') {
        const next = !model.locks[model.layer];
        log.push(`lock(${model.layer}=${next})`);
        act(() => {
          const layers = live().store.layers;
          live().dispatch({
            type: 'SET_LAYERS',
            payload: { ...layers, [model.layer]: { ...layers[model.layer]!, locked: next } },
          });
        });
        model.locks[model.layer] = next;
      } else if (kind === 'presentation') {
        // A cache promotion: not an edit, so a frame waiting for it still publishes.
        log.push('presentation');
        act(() => {
          const layers = live().store.layers;
          live().dispatch({
            type: 'SET_LAYERS',
            payload: { ...layers, [model.layer]: { ...layers[model.layer]!, tmpCanvas: new OffscreenCanvas(40, 20) } },
          });
        });
      } else if (kind === 'rename') {
        // An edit of the layer the bar previews on, while a value waits: the frame still previews it on the edited layer.
        log.push('rename');
        act(() => {
          const layers = live().store.layers;
          const layer = layers[model.layer]!;
          live().dispatch({
            type: 'SET_LAYERS',
            payload: { ...layers, [model.layer]: { ...layer, name: `${layer.name}.` } },
          });
        });
      } else {
        log.push('storeRerender');
        act(() =>
          live().dispatch({
            type: 'SET_COLOR',
            payload: `#${(0x100000 + Math.floor(random() * 0xefffff)).toString(16)}`,
          })
        );
      }

      // What the store and the settings show now, against what the model allows.
      const after = observe();
      const changed = Object.keys(after.previews).filter((key) => after.previews[key] !== before.previews[key]);
      const bothTool =
        (before.args as { toolName?: string }).toolName === tool &&
        (after.args as { toolName?: string }).toolName === tool;
      const wrote = bothTool && after.args !== before.args && after.sourceRevision === before.sourceRevision;
      const problems: string[] = [];
      if (expectedPreview === null ? changed.length > 0 : changed.length !== 1 || changed[0] !== expectedPreview)
        problems.push(`previews changed on [${changed}], expected ${expectedPreview ?? 'none'}`);
      if (
        expectedWrite === null
          ? wrote
          : !wrote || JSON.stringify(pickFields(after.args, fields)) !== JSON.stringify(expectedWrite)
      )
        problems.push(`args written=${wrote}, expected ${JSON.stringify(expectedWrite)}`);
      if (after.history !== before.history) problems.push('history changed');
      if (JSON.stringify(pickFields(lastSavedSettings[tool], fields)) !== JSON.stringify(model.published))
        problems.push(
          `settings ${JSON.stringify(pickFields(lastSavedSettings[tool], fields))} != ${JSON.stringify(model.published)}`
        );
      if (frames.pending() !== (model.queue ? 1 : 0))
        problems.push(`${frames.pending()} frames waiting, expected ${model.queue ? 1 : 0}`);
      if (problems.length)
        failures.push(`${tool} seed ${seed} sequence ${sequence} [${log.join(' > ')}]: ${problems.join('; ')}`);
    }
    view.unmount();
    frames.run();
  }
  // The sequences must reach both outcomes, or an always-refusing or never-publishing frame would pass.
  if (failures.length === 0) expect(published).toBeGreaterThan(sequences / 8);
  return failures;
}

const SEQUENCES = Number(process.env.PH_SLIDER_FRAME_SEQUENCES ?? 60);
const LENGTH = 14;

describe.each(['blur', 'levels', 'sharpen', 'color'] as ToolKey[])('the queued %s frame, against a model', (tool) => {
  it(`follows the model over ${SEQUENCES} seeded sequences of ${LENGTH} events`, async () => {
    const failures = await walk(tool, 4242 + tool.length, SEQUENCES, LENGTH);
    expect(failures).toEqual([]);
  });
});

describe.each(['blur', 'levels', 'sharpen', 'color'] as ToolKey[])(
  'the queued %s frame across photos that share a revision',
  (tool) => {
    it('is dropped when the photo changes to one with the same revision and the same layer ids', async () => {
      const { Bar, sliders } = bars[tool];
      const view = render(
        <StoreProvider>
          <WorkspaceProvider>
            <CurrentToolProvider>
              <Probe />
              <ToolArea tool={tool} Bar={Bar} />
            </CurrentToolProvider>
          </WorkspaceProvider>
        </StoreProvider>
      );
      const sessionOf = (id: string) =>
        live()
          .owner.workspace.getSnapshot()
          .sessions.find((session) => session.data.documentId === id)!.id;
      const open = (id: string) =>
        act(async () => {
          expect(live().owner.addPhoto({ label: id, payload: photoPayload(id) as never }).ok).toBe(true);
        });
      const switchTo = (id: string) =>
        act(async () => {
          expect((await live().owner.workspace.switchTo(sessionOf(id))).ok).toBe(true);
        });
      act(() => {
        live().store.canvasRef.current = document.createElement('canvas');
        live().store.toolOverlayRef.current = document.createElement('canvas');
      });
      act(() => live().dispatch({ type: 'REPLACE_DOCUMENT', payload: photoPayload('first') }));
      act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
      // Photos keep the revision they were parked with, so a photo opened from an older one can share the number of
      // another that is still parked. Only the photo id tells these two apart.
      await open('second');
      await open('third');
      await switchTo('first');
      await open('fourth');
      await switchTo('second');
      const revision = live().store.documentRevision;
      const layerId = live().store.activeLayerId;
      act(() => {
        for (const key of Object.keys(live().store.previewLayers.current))
          delete live().store.previewLayers.current[key];
      });
      const saved = JSON.stringify(lastSavedSettings[tool]);

      const input = view.container.querySelector<HTMLInputElement>(`#${sliders[0]!.id}`)!;
      act(() => void fireEvent.change(input, { target: { value: input.value === input.max ? input.min : input.max } }));
      expect(frames.pending()).toBe(1);
      await switchTo('fourth');
      expect(live().store.documentRevision).toBe(revision);
      expect(live().store.activeLayerId).toBe(layerId);
      expect(frames.pending()).toBe(0);
      frames.run();

      expect(Object.keys(live().store.previewLayers.current)).toEqual([]);
      expect(JSON.stringify(lastSavedSettings[tool])).toBe(saved);
      view.unmount();
    });
  }
);

describe.each(['blur', 'levels', 'sharpen', 'color'] as ToolKey[])(
  'the queued %s frame at the end of the commit that leaves its layer',
  (tool) => {
    it('is already gone, so a frame running before the passive effects publishes nothing', async () => {
      const { Bar, sliders } = bars[tool];
      const armed = { current: false };
      function FrameAtCommit() {
        // Reading the store makes this render, and so run its layout effect, in the commit of every store change.
        useStore();
        useLayoutEffect(() => {
          if (!armed.current) return;
          armed.current = false;
          frames.drain();
        });
        return null;
      }
      const view = render(
        <StoreProvider>
          <WorkspaceProvider>
            <CurrentToolProvider>
              <Probe />
              <ToolArea tool={tool} Bar={Bar} />
              <FrameAtCommit />
            </CurrentToolProvider>
          </WorkspaceProvider>
        </StoreProvider>
      );
      act(() => {
        live().store.canvasRef.current = document.createElement('canvas');
        live().store.toolOverlayRef.current = document.createElement('canvas');
      });
      act(() => live().dispatch({ type: 'REPLACE_DOCUMENT', payload: photoPayload('only') }));
      act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
      frames.run();
      const saved = JSON.stringify(lastSavedSettings[tool]);
      const previewsBefore = Object.keys(live().store.previewLayers.current);

      const input = view.container.querySelector<HTMLInputElement>(`#${sliders[0]!.id}`)!;
      act(() => void fireEvent.change(input, { target: { value: input.value === input.max ? input.min : input.max } }));
      expect(frames.pending()).toBe(1);
      armed.current = true;
      act(() => live().dispatch({ type: 'SET_ACTIVE_LAYER', payload: live().store.activeLayerId === 'A' ? 'B' : 'A' }));

      expect(Object.keys(live().store.previewLayers.current)).toEqual(previewsBefore);
      expect(JSON.stringify(lastSavedSettings[tool])).toBe(saved);
      view.unmount();
    });
  }
);
