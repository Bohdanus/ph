/**
 * Seeded journeys of 6 to 20 steps over a workspace of up to three photos, compared with a model written separately
 * (the model file imports nothing from the editor). The providers, the Add Photo route, the workspace binding, the Layers
 * panel, the Zoom slider and the colour sampler and ruler tool areas are real; the decoder is a pixel-capable canvas double.
 * The steps: painting, selecting, copying, pasting across photos, undo, redo and jumps in History, renaming, hiding and
 * removing layers, view changes, samplers and the ruler line, switching, adding and closing photos, a Filter Gallery draft,
 * text being edited, a layer name being typed, a layer drag, a held Zoom slider, a held paste, merge and system paste, and
 * mounting or unmounting the tool areas.
 *
 * After every step: each photo's layers, pixels, names, visibility, positions, selection and History match the model
 * whether it is on screen or parked; the view, ruler line and samplers of the photo on screen match; no cursor or slider is
 * left held from the photo that left; the clipboard is the snapshot taken at the copy; and every switch, add or close that
 * the model says is blocked (a draft, a name being typed, text being edited, a paste or merge still running) is refused, and
 * every other one goes through.
 *
 * `TWO_PHOTO_JOURNEY_SEEDS=1000` runs a thousand of them (about a minute); `TWO_PHOTO_JOURNEY_FIRST=n` starts at seed n, so a
 * failure that names its seed can be run alone with `TWO_PHOTO_JOURNEY_FIRST=<seed> TWO_PHOTO_JOURNEY_SEEDS=1`. A failure prints
 * the journey up to the failing step. Even seeds run under StrictMode.
 */
import { StrictMode, useLayoutEffect, useRef, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));
import { loadDocumentFile } from '../image-load-save-utils.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { inspectWorkspaceRegistry } from '../../__tests__/fixtures/workspaceRegistryProbe.ts';
vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('../../__tests__/fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { DocumentSlice } from '../document-slice.ts';
import type { Layer } from '../layer-types.ts';
import { DEFAULT_VIEW_STATE, viewStateRef, viewTransformOf } from '../view-state.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../util/constants.ts';
import { RulerToolArea } from '../../components/Main/RulerToolArea.tsx';
import SidebarRight from '../../components/SidebarRight/SidebarRight.tsx';
import { Zoom } from '../../components/ToolbarsRight/View/View.tsx';
import { useFilterGallery } from '../../hooks/useFilterGallery.ts';
import { addFilter, EMPTY_FILTER_STACK } from '../../filters/filter-stack.ts';
import { liveDragCursorCount } from '../../hooks/dragCursorLock.ts';
import { ColorSamplerToolArea } from '../../components/Main/ColorSamplerToolArea.tsx';
import { addColorSampler, resetColorSamplersForTest, useColorSamplers } from '../../tools/color-sampler-store.ts';
import {
  resetRulerMeasurementForTest,
  setRulerMeasurement,
  useRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';

import {
  DOC,
  commit,
  copyRegion,
  countUnique,
  newPhoto,
  paintCell,
  pasteLayer,
  rng,
  same,
  stackOf,
  composite,
  type Clip,
  type MLayer,
  type MPhoto,
  type Model,
  type Rgba,
} from './two-photo-journeys.model.ts';

const frame = documentFrameFromSize(DOC);
const NAME = 'photo.png';
const SEEDS = Number(process.env.TWO_PHOTO_JOURNEY_SEEDS ?? 20);
const FIRST = Number(process.env.TWO_PHOTO_JOURNEY_FIRST ?? 1);

type Carrier = ImageBitmap & { pixels: Uint8ClampedArray };
function makeBitmap(width: number, height: number, data: ArrayLike<number>): Carrier {
  const bytes = new Uint8ClampedArray(data);
  return { width, height, pixels: bytes, close: vi.fn(() => bytes.fill(0)) } as unknown as Carrier;
}

function palette(seed: number, n: number): Rgba[] {
  const r = rng(seed);
  const out: Rgba[] = [];
  const used = new Set<string>();
  while (out.length < n) {
    const c: Rgba = [10 + r.int(240), 10 + r.int(240), 10 + r.int(240), 255];
    const k = c.join(',');
    if (used.has(k)) continue;
    used.add(k);
    out.push(c);
  }
  return out;
}

function baseStack(seed: number): MLayer[] {
  const p = palette(seed, 8);
  return [
    { mid: 0, name: 'left', x: 0, y: 0, w: 2, h: 2, px: p.slice(0, 4), visible: true },
    { mid: 1, name: 'right', x: 2, y: 0, w: 2, h: 2, px: p.slice(4, 8), visible: true },
  ];
}

function rasterOf(l: MLayer): Layer {
  const pos = { x: l.x, y: l.y, width: l.w, height: l.h };
  const bitmap = makeBitmap(l.w, l.h, l.px.flat());
  return {
    id: l.name,
    name: l.name,
    order: l.mid,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap, name: 'photo.png', isBedrock: false, pos },
  } as unknown as Layer;
}

function payloadFor(docId: string, stack: MLayer[]): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = Object.fromEntries(stack.map((l) => [l.name, rasterOf(l)]));
  return {
    documentId: docId,
    history: [
      {
        id: `open-${docId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'left',
        documentSource: { layers, size: DOC, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: DOC,
      documentFrame: frame,
      activeLayerId: 'left',
      fileName: NAME,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
    },
  } as never;
}

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    history: useHistory(),
    clipboard: useSelectionClipboard(),
    owner: useEditorWorkspace(),
    samplers: useColorSamplers(),
    ruler: useRulerMeasurement(),
    tool: useCurrentTool(),
  };
}
type Editor = ReturnType<typeof useEditor>;

const galleryApi = { current: null as unknown as ReturnType<typeof useFilterGallery> };
function Gallery() {
  const value = useFilterGallery();
  useLayoutEffect(() => {
    galleryApi.current = value;
  });
  return null;
}

type Ui = { gallery: boolean; areas: boolean };
/** The tool areas as Main mounts them: keyed by the document. */
function Surfaces({ ui }: { ui: Ui }) {
  const [{ documentId, documentRevision }] = useStore();
  const overlayCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const key = `${documentId}:${documentRevision}`;
  return (
    <>
      {ui.areas ? <ColorSamplerToolArea key={`s${key}`} overlayCtxRef={overlayCtxRef} /> : null}
      {ui.areas ? <RulerToolArea key={`r${key}`} overlayCtxRef={overlayCtxRef} /> : null}
      <SidebarRight />
      <div data-testid="slider-held">
        <Zoom />
      </div>
      <div data-testid="slider-ref">
        <Zoom />
      </div>
      {ui.gallery ? <Gallery /> : null}
    </>
  );
}

let stage: HTMLCanvasElement;
const gate = { hold: false, waiters: [] as (() => void)[], calls: 0 };
const releaseGate = () => {
  const waiters = gate.waiters;
  gate.waiters = [];
  gate.hold = false;
  for (const f of waiters) f();
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  gate.hold = false;
  gate.waiters = [];
  gate.calls = 0;
  viewStateRef.current = DEFAULT_VIEW_STATE;
  resetColorSamplersForTest();
  resetRulerMeasurementForTest();
  vi.mocked(loadDocumentFile).mockImplementation(
    async () =>
      ({
        fileName: 'clip.png',
        image: clipImage(),
      }) as never
  );
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      if (source instanceof HTMLImageElement && source.dataset.clip === '1') {
        gate.calls += 1;
        return makeBitmap(
          2,
          2,
          SYSTEM_CLIP.flatMap((c) => [...c])
        );
      }
      const image = readPixelSource(source);
      if (!image) throw new Error('Cannot copy a source without pixels');
      gate.calls += 1;
      if (gate.hold)
        await new Promise<void>((resolve) => {
          gate.waiters.push(resolve);
        });
      return makeBitmap(image.width, image.height, image.data);
    })
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const id of ['journey-a', 'journey-b', 'journey-c', 'journey-d', 'journey-e', 'journey-f'])
    getAssetRegistry().disposeDocument(id);
  viewStateRef.current = DEFAULT_VIEW_STATE;
});

function clipImage() {
  const img = document.createElement('img');
  img.width = 2;
  img.height = 2;
  img.dataset.clip = '1';
  return img;
}
const SYSTEM_CLIP: Rgba[] = [
  [11, 22, 33, 255],
  [44, 55, 66, 255],
  [77, 88, 99, 255],
  [111, 122, 133, 255],
];
const hex = (c: Rgba) =>
  `#${c
    .slice(0, 3)
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')}`;

class Violation extends Error {}

type Binding = Map<string, Map<number, string>>; // docId -> mid -> real layer id

function run(seed: number, steps: number, strict: boolean) {
  const r = rng(seed);
  const log: string[] = [];
  const editor = { current: null as unknown as Editor };
  const Probe = () => {
    const value = useEditor();
    useLayoutEffect(() => {
      editor.current = value;
    });
    return null;
  };
  const Wrap = ({ children }: { children: ReactNode }) => {
    const inner = (
      <StoreProvider>
        <WorkspaceProvider>
          <CurrentToolProvider>
            <SecondPhotoProvider>
              <Probe />
              {children}
            </SecondPhotoProvider>
          </CurrentToolProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    return strict ? <StrictMode>{inner}</StrictMode> : inner;
  };
  stage = document.createElement('canvas');
  stage.width = DOC.width;
  stage.height = DOC.height;
  const ui: Ui = { gallery: false, areas: true };
  const view = render(
    <Wrap>
      <Surfaces ui={ui} />
    </Wrap>
  );
  const refreshUi = () =>
    act(() => {
      view.rerender(
        <Wrap>
          <Surfaces ui={{ ...ui }} />
        </Wrap>
      );
    });
  /** What the model says is in the way of a transition, per the card's stated rule. */
  const busy = {
    work: null as null | {
      docId: string;
      clip: Clip;
      kind: 'paste' | 'merge' | 'system';
      promise: Promise<unknown>;
      before: Set<string>;
      answer?: () => void;
    },
    draft: false,
    text: false,
    rename: null as null | { docId: string; mid: number; text: string },
    drag: false,
    slider: false,
    pixelGrid: true,
  };
  const isBusy = () => Boolean(busy.work || busy.draft || busy.text || busy.rename);

  const live = () => editor.current.store.getCurrentState();
  const sessions = () => editor.current.owner.workspace.getSnapshot().sessions;
  const sliceOf = (docId: string) =>
    live().documentId === docId
      ? live()
      : (inspectWorkspaceRegistry(editor.current.owner).sessions.find((s) => s.data.documentId === docId)!
          .data as DocumentSlice);

  const photoSeeds = new Map<string, number>();
  const bind: Binding = new Map();
  const model: Model = { photos: [], live: 0, clip: null };
  let nextDoc = 0;
  let colorN = 0;
  let selN = 0;
  const DOC_IDS = ['journey-a', 'journey-b', 'journey-c', 'journey-d', 'journey-e', 'journey-f'];

  const openFirst = () => {
    const id = DOC_IDS[nextDoc++];
    const stack = baseStack(seed * 31 + nextDoc);
    photoSeeds.set(id, seed);
    bind.set(
      id,
      new Map([
        [0, 'left'],
        [1, 'right'],
      ])
    );
    model.photos.push(newPhoto(id, stack));
    act(() => {
      editor.current.store.canvasRef.current = stage;
      editor.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor(id, stack) });
    });
  };
  openFirst();

  const P = () => model.photos[model.live];
  const fail = (msg: string): never => {
    throw new Violation(`seed ${seed}: ${msg}\n  journey: ${log.join(' | ')}`);
  };

  const realLayersOf = (docId: string): Layer[] =>
    (Object.values(sliceOf(docId).layers) as Layer[]).sort((a, b) => a.order - b.order);
  const pixelsOf = (layer: Layer): Rgba[] => {
    const src = readPixelSource((layer as { tmpCanvas?: unknown }).tmpCanvas ?? layer.bitmap);
    if (!src) return fail(`layer ${layer.id} has no readable pixels`);
    const out: Rgba[] = [];
    for (let i = 0; i < src.data.length; i += 4)
      out.push([src.data[i], src.data[i + 1], src.data[i + 2], src.data[i + 3]]);
    return out;
  };

  const sameRgba = (a: readonly Rgba[], b: readonly Rgba[]) =>
    a.length === b.length && a.every((p, i) => same(p, b[i]));
  const show = (px: readonly Rgba[]) => px.map((p) => p.join(',')).join(' ');

  /** The invariants of step (i), (iii), (iv) and the per-photo part of (ii): every photo against the model, every step. */
  function check(after: string) {
    // sessions
    const ids = sessions()
      .map((s) => s.data.documentId)
      .sort();
    const want = model.photos.map((p) => p.docId).sort();
    if (ids.join() !== want.join()) fail(`${after}: sessions ${ids.join()} != model ${want.join()}`);
    if (live().documentId !== P().docId) fail(`${after}: live ${live().documentId} != model live ${P().docId}`);
    const activeId = editor.current.owner.workspace.getSnapshot().activeId;
    const activeDoc = sessions().find((s) => s.id === activeId)?.data.documentId;
    if (activeDoc !== P().docId) fail(`${after}: active session ${activeDoc} != ${P().docId}`);

    for (const p of model.photos) {
      const slice = sliceOf(p.docId);
      const expected = stackOf(p);
      const got = realLayersOf(p.docId);
      const m = bind.get(p.docId)!;
      if (got.length !== expected.length)
        fail(`${after}: ${p.docId} has ${got.length} layers, model ${expected.length}`);
      for (const ml of expected) {
        const id = m.get(ml.mid);
        const rl = got.find((l) => l.id === id);
        if (!rl) fail(`${after}: ${p.docId} lacks layer ${ml.mid}/${id}`);
        else {
          if (rl.name !== ml.name) fail(`${after}: ${p.docId} layer ${ml.mid} named ${rl.name}, model ${ml.name}`);
          if (rl.visible !== ml.visible)
            fail(`${after}: ${p.docId} layer ${ml.mid} visible ${rl.visible}, model ${ml.visible}`);
          if (rl.pos.x !== ml.x || rl.pos.y !== ml.y || rl.pos.width !== ml.w || rl.pos.height !== ml.h)
            fail(
              `${after}: ${p.docId} layer ${ml.mid} at ${JSON.stringify(rl.pos)}, model ${ml.x},${ml.y},${ml.w}x${ml.h}`
            );
          const px = pixelsOf(rl);
          if (!sameRgba(px, ml.px))
            fail(`${after}: ${p.docId} layer ${ml.mid} pixels\n   real  ${show(px)}\n   model ${show(ml.px)}`);
        }
      }
      if (slice.history.length !== p.snaps.length)
        fail(`${after}: ${p.docId} history ${slice.history.length}, model ${p.snaps.length}`);
      if (slice.historyIndex !== p.cur) fail(`${after}: ${p.docId} cursor ${slice.historyIndex}, model ${p.cur}`);
      const sel = slice.selections ?? [];
      if (
        p.selection === null
          ? sel.length !== 0
          : sel.length !== 1 ||
            sel[0].pos.x !== p.selection.x ||
            sel[0].pos.y !== p.selection.y ||
            sel[0].pos.width !== p.selection.w ||
            sel[0].pos.height !== p.selection.h
      )
        fail(
          `${after}: ${p.docId} selection ${JSON.stringify(sel.map((s) => s.pos))}, model ${JSON.stringify(p.selection)}`
        );
    }

    // live-only: view, ruler, samplers
    const v = viewTransformOf(viewStateRef.current);
    if (v.zoom !== P().view.zoom || v.panX !== P().view.panX || v.panY !== P().view.panY)
      fail(`${after}: view ${v.zoom},${v.panX},${v.panY} model ${JSON.stringify(P().view)}`);
    const ruler = editor.current.ruler;
    const mr = P().ruler;
    if (
      mr === null
        ? ruler !== null
        : !ruler || ruler.start.x !== mr.sx || ruler.start.y !== mr.sy || ruler.end.x !== mr.ex || ruler.end.y !== mr.ey
    )
      fail(`${after}: ruler ${JSON.stringify(ruler)} model ${JSON.stringify(mr)}`);
    const samplers = editor.current.samplers;
    if (
      samplers.length !== P().samplers.length ||
      samplers.some((s, i) => s.point.x !== P().samplers[i].x || s.point.y !== P().samplers[i].y)
    )
      fail(`${after}: samplers ${JSON.stringify(samplers)} model ${JSON.stringify(P().samplers)}`);

    if (liveDragCursorCount() !== (busy.drag ? 1 : 0))
      fail(`${after}: drag cursor count ${liveDragCursorCount()}, model ${busy.drag ? 1 : 0}`);
    if (viewStateRef.current.showPixelGrid !== busy.pixelGrid)
      fail(`${after}: pixel grid ${viewStateRef.current.showPixelGrid}, model ${busy.pixelGrid}`);
    if (!busy.slider) {
      const a = (within(screen.getByTestId('slider-held')).getByRole('slider') as HTMLInputElement).value;
      const b = (within(screen.getByTestId('slider-ref')).getByRole('slider') as HTMLInputElement).value;
      if (a !== b) fail(`${after}: zoom slider shows ${a}, an unheld one shows ${b}`);
    }
    // clipboard (workspace-wide, a snapshot)
    const clip = live().selectionClipboard;
    if (model.clip === null) {
      if (clip) fail(`${after}: clipboard present, model empty`);
    } else if (!clip) fail(`${after}: clipboard lost`);
    else {
      const src = readPixelSource(clip.bitmap);
      if (!src) return fail(`${after}: clipboard unreadable`);
      const px: Rgba[] = [];
      for (let i = 0; i < src.data.length; i += 4)
        px.push([src.data[i], src.data[i + 1], src.data[i + 2], src.data[i + 3]]);
      if (!sameRgba(px, model.clip.px))
        fail(`${after}: clipboard pixels\n   real  ${show(px)}\n   model ${show(model.clip.px)}`);
    }
  }

  /** Selections travel with history entries in this editor; what an Undo leaves is observed, not modelled. */
  const adoptSelection = (p: MPhoto) => {
    const sel = live().selections ?? [];
    p.selection =
      sel.length === 1 ? { x: sel[0].pos.x, y: sel[0].pos.y, w: sel[0].pos.width, h: sel[0].pos.height } : null;
  };

  const drawStage = () => {
    expect(drawLayersToCanvas(stage, realLayersOf(P().docId), frame)).toBe(true);
  };

  const learnNewLayer = (docId: string, before: Set<string>): string => {
    const fresh = realLayersOf(docId).filter((l) => !before.has(l.id));
    if (fresh.length !== 1) return fail(`expected one new layer, got ${fresh.length}`);
    return fresh[0].id;
  };

  const target = (index: number) => sessions().find((s) => s.data.documentId === model.photos[index].docId)!;

  type Op = { name: string; applicable: () => boolean; run: () => Promise<void> | void };
  const ops: Op[] = [
    {
      name: 'paint',
      applicable: () => !isBusy() && stackOf(P()).some((l) => l.visible && l.px.some((_, i) => countUnique(l, i))),
      run: async () => {
        const p = P();
        const stack = stackOf(p);
        const cand: [MLayer, number][] = [];
        for (const l of stack) if (l.visible) l.px.forEach((_, i) => countUnique(l, i) && cand.push([l, i]));
        const [layer, cell] = r.pick(cand);
        const color: Rgba = [20 + ((colorN * 37) % 200), 20 + ((colorN * 91) % 200), 20 + ((colorN * 53) % 200), 255];
        colorN++;
        const realId = bind.get(p.docId)!.get(layer.mid)!;
        const x = cell % layer.w;
        const y = Math.floor(cell / layer.w);
        log.push(`paint ${p.docId}/${layer.mid} cell ${cell} @${x},${y}`);
        await act(async () => {
          editor.current.layers.setActiveLayer(realId);
        });
        const before = live().historyIndex;
        drawStage();
        await act(async () => {
          await editor.current.layers.updateLayerByTool({
            id: realId,
            toolArgs: {
              toolName: 'paint-bucket',
              pos: { x, y },
              color: hex(color),
              tolerance: 0,
              contiguous: true,
              alpha: 1,
            },
          } as never);
        });
        if (live().historyIndex !== before + 1)
          fail(`paint did not record (index ${live().historyIndex}, was ${before})`);
        commit(p, paintCell(stackOf(p), layer.mid, cell, color));
      },
    },
    {
      name: 'select',
      applicable: () => true,
      run: async () => {
        const p = P();
        const w = 1 + r.int(2);
        const h = 1 + r.int(2);
        const x = r.int(DOC.width - w + 1);
        const y = r.int(DOC.height - h + 1);
        const id = `sel-${selN++}`;
        log.push(`select ${p.docId} ${x},${y} ${w}x${h}`);
        await act(async () => {
          editor.current.dispatch({
            type: 'SET_SELECTIONS',
            payload: [
              {
                id,
                points: [
                  [
                    { x, y },
                    { x: x + w, y },
                    { x: x + w, y: y + h },
                    { x, y: y + h },
                  ],
                ],
                isActive: true,
                pos: { x, y, width: w, height: h },
                geometry: 'rectangle',
                sourceTool: 'rectangular-selection',
                lifecycle: 'committed',
              },
            ],
          } as never);
          editor.current.dispatch({ type: 'SET_ACTIVE_SELECTION', payload: id });
        });
        p.selection = { x, y, w, h };
      },
    },
    {
      name: 'copy',
      applicable: () => P().selection !== null,
      run: async () => {
        const p = P();
        log.push(`copy ${p.docId}`);
        drawStage();
        let ok = false;
        await act(async () => {
          ok = editor.current.clipboard.copyActiveSelection();
        });
        if (!ok) fail('copy refused');
        model.clip = copyRegion(stackOf(p), p.selection!);
      },
    },
    {
      name: 'paste',
      applicable: () => !isBusy() && model.clip !== null,
      run: async () => {
        const p = P();
        log.push(`paste into ${p.docId}`);
        const before = new Set(realLayersOf(p.docId).map((l) => l.id));
        let ok = false;
        await act(async () => {
          ok = await editor.current.clipboard.pasteSelectionClipboard();
        });
        if (!ok) fail('paste refused');
        const id = learnNewLayer(p.docId, before);
        const name = (realLayersOf(p.docId).find((l) => l.id === id) as Layer).name;
        const next = pasteLayer(p, model.clip!, name);
        bind.get(p.docId)!.set(next[next.length - 1].mid, id);
        commit(p, next);
      },
    },
    {
      name: 'undo',
      applicable: () => !isBusy() && P().cur > 0,
      run: async () => {
        const p = P();
        log.push(`undo ${p.docId}`);
        await act(async () => {
          await editor.current.history.undo();
        });
        p.cur -= 1;
        adoptSelection(p);
      },
    },
    {
      name: 'redo',
      applicable: () => !isBusy() && P().cur < P().snaps.length - 1,
      run: async () => {
        const p = P();
        log.push(`redo ${p.docId}`);
        await act(async () => {
          await editor.current.history.redo();
        });
        p.cur += 1;
        adoptSelection(p);
      },
    },
    {
      name: 'jump',
      applicable: () => !isBusy() && P().snaps.length > 2,
      run: async () => {
        const p = P();
        const to = r.int(p.snaps.length);
        log.push(`jump ${p.docId} ${p.cur}->${to}`);
        await act(async () => {
          await editor.current.history.resetHistoryTo(to);
        });
        p.cur = to;
        adoptSelection(p);
      },
    },
    {
      name: 'rename',
      applicable: () => !isBusy() && true,
      run: async () => {
        const p = P();
        const layer = r.pick(stackOf(p));
        const name = `n${colorN++}`;
        log.push(`rename ${p.docId}/${layer.mid}`);
        await act(async () => {
          editor.current.layers.updateLayer(bind.get(p.docId)!.get(layer.mid)!, { name }, RENAME_LAYER_ACTION);
        });
        const next = stackOf(p).map((l) => (l.mid === layer.mid ? { ...l, name } : l));
        commit(p, next);
      },
    },
    {
      name: 'toggle',
      applicable: () => !isBusy() && true,
      run: async () => {
        const p = P();
        const layer = r.pick(stackOf(p));
        log.push(`toggle ${p.docId}/${layer.mid}`);
        await act(async () => {
          editor.current.layers.toggleVisibility(bind.get(p.docId)!.get(layer.mid)!);
        });
        commit(
          p,
          stackOf(p).map((l) => (l.mid === layer.mid ? { ...l, visible: !l.visible } : l))
        );
      },
    },
    {
      name: 'remove',
      applicable: () => !isBusy() && stackOf(P()).length > 1,
      run: async () => {
        const p = P();
        const layer = r.pick(stackOf(p));
        log.push(`remove ${p.docId}/${layer.mid}`);
        await act(async () => {
          editor.current.layers.removeLayer(bind.get(p.docId)!.get(layer.mid)!);
        });
        commit(
          p,
          stackOf(p).filter((l) => l.mid !== layer.mid)
        );
      },
    },
    {
      name: 'view',
      applicable: () => true,
      run: async () => {
        const p = P();
        const next = { zoom: 1.5 + r.int(6), panX: r.int(100) - 50, panY: r.int(100) - 50 };
        log.push(`view ${p.docId} ${next.zoom},${next.panX},${next.panY}`);
        await act(async () => {
          editor.current.store.setViewState(next);
        });
        p.view = next;
      },
    },
    {
      name: 'ruler',
      applicable: () => ui.areas,
      run: async () => {
        const p = P();
        const line = { sx: r.int(4), sy: r.int(2), ex: r.int(4), ey: r.int(2) };
        log.push(`ruler ${p.docId}`);
        await act(async () => {
          setRulerMeasurement({ start: { x: line.sx, y: line.sy }, end: { x: line.ex, y: line.ey } });
        });
        p.ruler = line;
      },
    },
    {
      name: 'sampler',
      applicable: () => ui.areas && P().samplers.length < 3,
      run: async () => {
        const p = P();
        const pt = { x: r.int(4), y: r.int(2) };
        log.push(`sampler ${p.docId}`);
        await act(async () => {
          addColorSampler(pt, '#112233');
        });
        p.samplers.push(pt);
      },
    },
    {
      name: 'switch',
      applicable: () => model.photos.length > 1,
      run: async () => {
        const others = model.photos.map((_, i) => i).filter((i) => i !== model.live);
        const to = r.pick(others);
        const refuse = isBusy();
        log.push(`switch ${P().docId}->${model.photos[to].docId}${refuse ? ' (refused)' : ''}`);
        let outcome: { ok: boolean } | undefined;
        await act(async () => {
          outcome = (await editor.current.owner.workspace.switchTo(target(to).id)) as { ok: boolean };
        });
        if (refuse) {
          if (outcome?.ok) fail(`switch went through while busy ${JSON.stringify({ ...busy, work: !!busy.work })}`);
          return;
        }
        if (!outcome?.ok) fail(`switch refused: ${JSON.stringify(outcome)}`);
        model.live = to;
        arrived();
      },
    },
    {
      name: 'add',
      applicable: () => model.photos.length < 3,
      run: async () => {
        const id = DOC_IDS[nextDoc++];
        const stack = baseStack(seed * 31 + nextDoc);
        const refuse = isBusy();
        log.push(`add ${id}${refuse ? ' (refused)' : ''}`);
        let outcome: { ok: boolean } | undefined;
        await act(async () => {
          outcome = editor.current.owner.addPhoto({ label: NAME, payload: payloadFor(id, stack) }) as { ok: boolean };
        });
        if (refuse) {
          if (outcome?.ok) fail('add went through while busy');
          return;
        }
        if (!outcome?.ok) fail(`add refused: ${JSON.stringify(outcome)}`);
        bind.set(
          id,
          new Map([
            [0, 'left'],
            [1, 'right'],
          ])
        );
        model.photos.push(newPhoto(id, stack));
        model.live = model.photos.length - 1;
        arrived();
      },
    },
    {
      name: 'close',
      applicable: () => model.photos.length > 1,
      run: async () => {
        const idx = r.int(model.photos.length);
        const doomed = model.photos[idx];
        const refuse = isBusy();
        log.push(`close ${doomed.docId}${idx === model.live ? ' (live)' : ''}${refuse ? ' (refused)' : ''}`);
        let outcome: { ok: boolean } | undefined;
        await act(async () => {
          outcome = (await editor.current.owner.closePhoto(target(idx).id, async () => 'discard')) as { ok: boolean };
        });
        if (refuse) {
          if (outcome?.ok) fail('close of the live photo went through while busy');
          return;
        }
        if (!outcome?.ok) fail(`close refused: ${JSON.stringify(outcome)}`);
        const wasLive = idx === model.live;
        const liveDoc = P().docId;
        model.photos.splice(idx, 1);
        if (wasLive) {
          const now = live().documentId;
          const at = model.photos.findIndex((p) => p.docId === now);
          if (at < 0) fail(`close: new live ${now} not among the open photos`);
          model.live = at;
          arrived();
        } else model.live = model.photos.findIndex((p) => p.docId === liveDoc);
      },
    },
    // ---- work in flight, drafts and held gestures
    {
      name: 'holdPaste',
      applicable: () => model.clip !== null && !isBusy(),
      run: async () => {
        const p = P();
        log.push(`holdPaste ${p.docId}`);
        const before = new Set(realLayersOf(p.docId).map((l) => l.id));
        gate.hold = true;
        const calls = gate.calls;
        let pending!: Promise<unknown>;
        act(() => {
          pending = editor.current.clipboard.pasteSelectionClipboard();
        });
        if (gate.calls < calls + 1) fail(`held paste did not reach the raster step (${gate.calls - calls} calls)`);
        busy.work = { docId: p.docId, clip: model.clip!, kind: 'paste', promise: pending, before };
      },
    },
    {
      name: 'areasOff',
      applicable: () => ui.areas,
      run: async () => {
        log.push('areasOff');
        ui.areas = false;
        refreshUi();
      },
    },
    {
      name: 'areasOn',
      applicable: () => !ui.areas,
      run: async () => {
        log.push('areasOn');
        ui.areas = true;
        refreshUi();
      },
    },
    {
      name: 'holdSystemPaste',
      applicable: () => !isBusy(),
      run: async () => {
        const p = P();
        log.push(`holdSystemPaste ${p.docId}`);
        const before = new Set(realLayersOf(p.docId).map((l) => l.id));
        let answer!: () => void;
        const asked = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const read = vi.fn(async () => {
          await asked;
          return [{ types: ['image/png'], getType: async () => new Blob(['png'], { type: 'image/png' }) }];
        });
        vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { read } }));
        let pending!: Promise<unknown>;
        act(() => {
          pending = editor.current.clipboard.pasteSystemClipboardImage();
        });
        if (read.mock.calls.length !== 1) fail('the system clipboard was not asked');
        busy.work = {
          docId: p.docId,
          clip: { w: 2, h: 2, px: SYSTEM_CLIP },
          kind: 'system',
          promise: pending,
          before,
          answer,
        };
      },
    },
    {
      name: 'holdMerge',
      applicable: () => stackOf(P()).length > 1 && !isBusy(),
      run: async () => {
        const p = P();
        log.push(`holdMerge ${p.docId}`);
        const before = new Set(realLayersOf(p.docId).map((l) => l.id));
        drawStage();
        gate.hold = true;
        const calls = gate.calls;
        let pending!: Promise<unknown>;
        act(() => {
          pending = editor.current.layers.mergeAllLayers();
        });
        if (gate.calls < calls + 1) fail(`held merge did not reach the raster step (${gate.calls - calls} calls)`);
        busy.work = { docId: p.docId, clip: { w: 0, h: 0, px: [] }, kind: 'merge', promise: pending, before };
      },
    },
    {
      name: 'release',
      applicable: () => busy.work !== null,
      run: async () => {
        const work = busy.work!;
        busy.work = null;
        log.push(`release ${work.kind} of ${work.docId}`);
        const p = model.photos.find((x) => x.docId === work.docId);
        if (!p) return fail('the photo of the held work is gone');
        const expectedStack = stackOf(p);
        let result: unknown;
        await act(async () => {
          work.answer?.();
          releaseGate();
          result = await work.promise;
        });
        if (work.kind === 'paste' || work.kind === 'system') {
          if (result !== true) fail(`held ${work.kind} paste ended with ${String(result)}`);
          const id = learnNewLayer(p.docId, work.before);
          const name = (realLayersOf(p.docId).find((l) => l.id === id) as Layer).name;
          const next = pasteLayer(p, work.clip, name);
          bind.get(p.docId)!.set(next[next.length - 1].mid, id);
          commit(p, next);
        } else {
          if (!result) fail('held merge produced no layer');
          const layers = realLayersOf(p.docId);
          if (layers.length !== 1) fail(`merge left ${layers.length} layers`);
          const l = layers[0];
          const px = pixelsOf(l);
          const wantAll = composite(expectedStack);
          const got: Rgba[] = [];
          for (let y = 0; y < DOC.height; y++)
            for (let x = 0; x < DOC.width; x++) {
              const lx = x - l.pos.x;
              const ly = y - l.pos.y;
              got.push(
                lx < 0 || ly < 0 || lx >= l.pos.width || ly >= l.pos.height ? [0, 0, 0, 0] : px[ly * l.pos.width + lx]
              );
            }
          if (!sameRgba(got, wantAll)) fail(`merged pixels\n   real  ${show(got)}\n   model ${show(wantAll)}`);
          const mid = p.nextMid++;
          bind.get(p.docId)!.set(mid, l.id);
          commit(p, [
            { mid, name: l.name, x: l.pos.x, y: l.pos.y, w: l.pos.width, h: l.pos.height, px, visible: true },
          ]);
        }
      },
    },
    {
      name: 'galleryOpen',
      applicable: () => !ui.gallery,
      run: async () => {
        log.push('galleryOpen');
        ui.gallery = true;
        refreshUi();
      },
    },
    {
      name: 'galleryClose',
      applicable: () => ui.gallery,
      run: async () => {
        log.push('galleryClose');
        ui.gallery = false;
        refreshUi();
        busy.draft = false;
      },
    },
    {
      name: 'galleryDraft',
      applicable: () => ui.gallery && !busy.draft && !isBusy(),
      run: async () => {
        log.push(`galleryDraft ${P().docId}`);
        const stack = addFilter(EMPTY_FILTER_STACK, 'adjustment.invert', 'f1');
        act(() => void galleryApi.current.previewStack(stack));
        busy.draft = true;
      },
    },
    {
      name: 'galleryCancel',
      applicable: () => ui.gallery && busy.draft,
      run: async () => {
        log.push('galleryCancel');
        act(() => galleryApi.current.cancelPreview());
        busy.draft = false;
      },
    },
    {
      name: 'textOn',
      applicable: () => !isBusy(),
      run: async () => {
        log.push(`textOn ${P().docId}`);
        editor.current.store.currentArgs.current = {
          toolName: 'text',
          text: 'hi',
          rect: { x: 0, y: 0, width: 2, height: 1 },
        } as never;
        busy.text = true;
      },
    },
    {
      name: 'textOff',
      applicable: () => busy.text,
      run: async () => {
        log.push('textOff');
        editor.current.store.currentArgs.current = null as never;
        busy.text = false;
      },
    },
    {
      name: 'renameStart',
      applicable: () => !isBusy(),
      run: async () => {
        const p = P();
        const layer = r.pick(stackOf(p));
        const realId = bind.get(p.docId)!.get(layer.mid)!;
        log.push(`renameStart ${p.docId}/${layer.mid}`);
        const row = document.querySelector(`[data-testid="layer-row"][data-layer-id="${realId}"]`);
        if (!row) return fail(`no row for ${realId}`);
        const field = row.querySelector('[data-testid="layer-name"]') as HTMLElement;
        // A browser focuses the name at the first press of the double click, which blurs whichever name had focus.
        act(() => field.focus());
        fireEvent.doubleClick(field);
        field.textContent = `typed${colorN++}`;
        busy.rename = { docId: p.docId, mid: layer.mid, text: field.textContent };
      },
    },
    {
      name: 'renameEnd',
      applicable: () => busy.rename !== null,
      run: async () => {
        const draft = busy.rename!;
        const how = r.pick(['enter', 'blur', 'escape', 'blank'] as const);
        busy.rename = null;
        log.push(`rename ${how} ${draft.docId}/${draft.mid}`);
        const p = model.photos.find((x) => x.docId === draft.docId)!;
        const realId = bind.get(p.docId)!.get(draft.mid)!;
        const row = document.querySelector(`[data-testid="layer-row"][data-layer-id="${realId}"]`);
        if (!row) return fail(`rename row for ${realId} is gone`);
        const field = row.querySelector('[data-testid="layer-name"]') as HTMLElement;
        if (field.textContent !== draft.text)
          fail(`the typed name was lost: "${field.textContent}", typed "${draft.text}"`);
        if (how === 'enter') {
          fireEvent.keyDown(field, { key: 'Enter' });
          fireEvent.blur(field);
        } else if (how === 'blur') fireEvent.blur(field);
        else if (how === 'escape') fireEvent.keyDown(field, { key: 'Escape' });
        else {
          field.textContent = ' ';
          fireEvent.blur(field);
        }
        if (how === 'enter' || how === 'blur') {
          const name = draft.text.trim();
          const was = stackOf(p).find((l) => l.mid === draft.mid)!.name;
          if (name && name !== was)
            commit(
              p,
              stackOf(p).map((l) => (l.mid === draft.mid ? { ...l, name } : l))
            );
        }
      },
    },
    {
      name: 'dragHold',
      applicable: () => !busy.drag && !isBusy(),
      run: async () => {
        const p = P();
        const layer = r.pick(stackOf(p));
        const realId = bind.get(p.docId)!.get(layer.mid)!;
        log.push(`dragHold ${p.docId}/${layer.mid}`);
        const row = document.querySelector(`[data-testid="layer-row"][data-layer-id="${realId}"]`)!;
        const handle = row.querySelector('[data-testid="layer-row-content"]')!;
        const dataTransfer = {
          setData: () => undefined,
          setDragImage: () => undefined,
          effectAllowed: '',
          dropEffect: '',
        };
        fireEvent.dragStart(handle, { dataTransfer });
        busy.drag = liveDragCursorCount() === 1;
        if (!busy.drag) fail('layer drag did not take the cursor');
      },
    },
    {
      name: 'sliderHold',
      applicable: () => !busy.slider,
      run: async () => {
        log.push(`sliderHold ${P().docId}`);
        const slider = within(screen.getByTestId('slider-held')).getByRole('slider');
        fireEvent.pointerDown(slider, { pointerId: 1 });
        busy.slider = true;
      },
    },
    {
      name: 'sliderLet',
      applicable: () => busy.slider,
      run: async () => {
        log.push('sliderLet');
        const slider = within(screen.getByTestId('slider-held')).getByRole('slider');
        fireEvent.pointerUp(slider, { pointerId: 1 });
        busy.slider = false;
      },
    },
    {
      name: 'pref',
      applicable: () => true,
      run: async () => {
        busy.pixelGrid = !busy.pixelGrid;
        log.push(`pref grid=${busy.pixelGrid}`);
        await act(async () => {
          editor.current.store.setViewState({ showPixelGrid: busy.pixelGrid });
        });
      },
    },
  ];

  /** A different photo is on screen: a held layer drag and a held zoom slider end with the one that left. */
  function arrived() {
    busy.drag = false;
    busy.slider = false;
    const a = (within(screen.getByTestId('slider-held')).getByRole('slider') as HTMLInputElement).value;
    const b = (within(screen.getByTestId('slider-ref')).getByRole('slider') as HTMLInputElement).value;
    if (a !== b) fail(`zoom slider after the switch shows ${a}, an unheld one shows ${b}`);
  }

  const weight: Record<string, number> = {
    paint: 4,
    select: 2,
    copy: 3,
    paste: 6,
    undo: 3,
    redo: 2,
    jump: 1,
    rename: 1,
    toggle: 2,
    remove: 1,
    view: 2,
    ruler: 2,
    sampler: 2,
    switch: 9,
    add: 3,
    close: 3,
    holdPaste: 3,
    holdMerge: 1,
    release: 5,
    areasOff: 1,
    areasOn: 3,
    holdSystemPaste: 1,
    galleryOpen: 1,
    galleryClose: 1,
    galleryDraft: 2,
    galleryCancel: 2,
    textOn: 1,
    textOff: 3,
    renameStart: 2,
    renameEnd: 4,
    dragHold: 2,
    sliderHold: 1,
    sliderLet: 1,
    pref: 1,
  };

  return {
    async go() {
      check('open');
      for (let i = 0; i < steps; i++) {
        const choices = ops.filter((o) => o.applicable());
        const bag: Op[] = [];
        for (const o of choices) for (let k = 0; k < (weight[o.name] ?? 1); k++) bag.push(o);
        const op = r.pick(bag);
        await op.run();
        check(`after step ${i} (${op.name})`);
      }
      if (busy.work) {
        await act(async () => {
          busy.work!.answer?.();
          releaseGate();
          await busy.work!.promise;
        });
      }
      return log;
    },
    async settle() {
      // Whatever a failed journey left held must end, or the module-level work set leaks into the next seed.
      releaseGate();
      busy.work?.answer?.();
      if (busy.work) await act(async () => void (await busy.work!.promise.catch(() => undefined)));
      busy.work = null;
      if (busy.rename) {
        const field = document.querySelector('[data-testid="layer-name"][contenteditable="true"]');
        if (field) fireEvent.blur(field);
      }
    },
    log,
  };
}

describe('two photos in one workspace, driven by seeded journeys', () => {
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    it(`journey of seed ${seed}${seed % 2 === 0 ? ' under StrictMode' : ''}`, async () => {
      const steps = 6 + (seed % 15);
      const j = run(seed, steps, seed % 2 === 0);
      try {
        await j.go();
      } finally {
        await j.settle();
      }
    });
  }
});
