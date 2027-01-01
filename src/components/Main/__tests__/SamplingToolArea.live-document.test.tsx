/**
 * PEWORK-2181: an Eyedropper or Color Sampler event handled for a photo that is no longer the accepted one changes nothing.
 *
 * The seam is deterministic: inside one `act` the Store accepts another photo (or frame) while the old tool area is still in
 * the DOM and the canvas still holds the old pixels. The Store, the Workspace, the pointer hook, the readback and the sampler
 * store are the real ones; only the tool arguments, the viewport rectangle and the canvas pixels are controlled.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { useEditorWorkspace, WorkspaceProvider } from '../../../contexts/WorkspaceContext.tsx';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createHistoryItem } from '../../../contexts/history-utils.ts';
import { markPaintedDocument } from '../../../contexts/painted-document.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../../../contexts/view-state.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../../util/constants.ts';
import {
  addColorSampler,
  captureColorSamplers,
  resetColorSamplersForTest,
  restoreColorSamplers,
  syncColorSamplerFrame,
  type ColorSamplerSnapshot,
} from '../../../tools/color-sampler-store.ts';
import { EyedropperToolArea } from '../EyedropperToolArea.tsx';
import { ColorSamplerToolArea } from '../ColorSamplerToolArea.tsx';

const mode = vi.hoisted(() => ({ toolName: 'eyedropper', sampleSize: 1, sampleAllLayers: false }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({ toolArgs: mode }),
}));

type Tool = 'eyedropper' | 'color-sampler';
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

const SIZE = { width: 40, height: 30 };
const FRAME = documentFrameFromSize(SIZE);
const RED = [255, 0, 0, 255] as const;
const BLUE = [0, 0, 255, 255] as const;
const A = 'sampling-a';
const B = 'sampling-b';
const AT = { x: 20, y: 15 };

function payload(id: string): Payload {
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: { ...SIZE, close: vi.fn() } as unknown as ImageBitmap,
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  return {
    documentId: id,
    history: [
      {
        id: `open-${id}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame: FRAME },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: FRAME,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
      selectionDraft: { status: 'idle' },
      selectionCleared: null,
    },
  };
}

let editor: { store: ReturnType<typeof useStore>[0]; dispatch: ReturnType<typeof useStore>[1] };
let owner: ReturnType<typeof useEditorWorkspace>;
/** Runs once in the next commit, after the area's layout work and before its passive effects. */
let beforePassiveEffects: (() => void) | null = null;
/** `Main` remounts an area for every replacement. Without that, an area's own record of the press has to refuse. */
let keyed = true;

function Interrupt() {
  useLayoutEffect(() => {
    const run = beforePassiveEffects;
    beforePassiveEffects = null;
    run?.();
  });
  return null;
}

function Harness() {
  const [store, dispatch] = useStore();
  const workspace = useEditorWorkspace();
  useLayoutEffect(() => {
    editor = { store, dispatch };
    owner = workspace;
  });
  const Area = mode.toolName === 'eyedropper' ? EyedropperToolArea : ColorSamplerToolArea;
  return (
    <>
      <Area key={keyed ? `${store.documentId}:${store.documentRevision}` : 'kept'} className="area" />
      <Interrupt />
    </>
  );
}

const live = () => editor.store.getCurrentState();
const snapshot = () => {
  const state = live();
  return {
    documentId: state.documentId,
    color: state.color,
    background: state.backgroundColor,
    history: state.history.map((item) => item.id),
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    sampler: captureColorSamplers(),
  };
};
const markers = () => captureColorSamplers().samplers.map(({ point, color }) => ({ ...point, color }));

let pixels: readonly number[] = RED;
let duringRead: (() => void) | null = null;
const read = vi.fn((_x: number, _y: number, width: number, height: number) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < data.length; index += 4) data.set(pixels, index);
  const run = duringRead;
  duringRead = null;
  run?.();
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
});
const capture = vi.fn();
const release = vi.fn();

function workspaceCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE.width;
  canvas.height = SIZE.height;
  Object.assign(canvas, { getContext: () => ({ getImageData: read }) });
  return canvas;
}

let canvas: HTMLCanvasElement;
let area: () => HTMLElement;

/** What the screen draws for a photo: its pixels on the one reused canvas, marked with its id. */
function paint(id: string) {
  pixels = id === B ? BLUE : RED;
  markPaintedDocument(canvas, id);
}

function mount(tool: Tool) {
  mode.toolName = tool;
  const view = render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(A) }));
  canvas = workspaceCanvas();
  editor.store.canvasRef.current = canvas;
  paint(A);
  const viewport = document.createElement('div');
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, SIZE.width, SIZE.height);
  for (const [key, value] of [
    ['clientWidth', SIZE.width],
    ['clientHeight', SIZE.height],
    ['offsetWidth', SIZE.width],
    ['offsetHeight', SIZE.height],
  ] as const) {
    Object.defineProperty(viewport, key, { value });
  }
  editor.store.containerRef.current = viewport;
  syncColorSamplerFrame({ documentId: A, ...FRAME });
  area = () => view.container.querySelector('.area') as HTMLElement;
}

type Flags = { altKey?: boolean; shiftKey?: boolean; pointerId?: number; pointerType?: string };
const pointer = (
  target: HTMLElement,
  type: 'pointerDown' | 'pointerMove' | 'pointerUp',
  at: { x: number; y: number },
  flags: Flags = {}
) =>
  fireEvent[type](target, {
    button: type === 'pointerMove' ? -1 : 0,
    buttons: type === 'pointerUp' ? 0 : 1,
    pointerId: 1,
    clientX: at.x,
    clientY: at.y,
    ...flags,
  });
const click = (target: HTMLElement, at = AT, flags: Flags = {}) => {
  pointer(target, 'pointerDown', at, flags);
  pointer(target, 'pointerUp', at, flags);
};

const sessionOf = (documentId: string) =>
  owner.workspace.getSnapshot().sessions.find((session) => session.data.documentId === documentId)!.id;

async function switchTo(documentId: string) {
  await act(async () => {
    expect((await owner.workspace.switchTo(sessionOf(documentId))).ok).toBe(true);
  });
  paint(documentId);
}

/** A marker of photo A's own, away from every click, so that A's parked list can be checked when it returns. */
const A_MARKER = { x: 30, y: 25 };

function withMarkerOfA(tool: Tool) {
  mount(tool);
  act(() => {
    addColorSampler(A_MARKER, '#ff0000');
  });
}

/**
 * Photo B is added through the real Workspace, which accepts it at once and gives it its own (empty) list, and `events` run
 * while A's area is still in the DOM: React holds the render until this `act` ends.
 */
function whileBIsAcceptedButNotRendered(bMarker: { x: number; y: number }, events: (old: HTMLElement) => void) {
  const old = area();
  act(() => {
    expect(owner.addPhoto({ label: 'b.png', payload: payload(B) })).toMatchObject({ ok: true });
    addColorSampler(bMarker, '#0000ff');
    expect(live().documentId).toBe(B);
    expect(old.isConnected).toBe(true);
    events(old);
  });
  expect(old.isConnected).toBe(false);
  paint(B);
}

async function expectParkedListOfA() {
  await switchTo(A);
  expect(markers()).toEqual([{ ...A_MARKER, color: '#ff0000' }]);
}

function replay(updates: Extract<Action, { type: 'APPLY_HISTORY_REPLAY' }>['payload']['updates'] = {}) {
  const state = live();
  editor.dispatch({
    type: 'APPLY_HISTORY_REPLAY',
    payload: {
      updates: { layers: state.layers, ...updates },
      timeline: { entries: state.history, cursor: state.historyIndex, branchRevision: state.branchRevision },
      preserveHasUnsavedChanges: true,
    },
  });
  expect(live().renderSelector.source).toBe('pending');
}

function reframe() {
  const before = live().documentRevision;
  editor.dispatch({
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { documentFrame: { ...FRAME, x: 2 }, totalSize: SIZE },
      historyItem: createHistoryItem({
        layerId: 'background',
        actionName: RENAME_LAYER_ACTION,
        args: { layerName: 'moved' },
      }),
    },
  });
  expect(live().documentFrame.x).toBe(2);
  expect(live().documentRevision).toBe(before);
}

beforeEach(() => {
  resetColorSamplersForTest();
  viewStateRef.current = DEFAULT_VIEW_STATE;
  pixels = RED;
  duringRead = null;
  beforePassiveEffects = null;
  keyed = true;
  read.mockClear();
  capture.mockReset();
  release.mockReset();
  Object.assign(HTMLElement.prototype, { setPointerCapture: capture, releasePointerCapture: release });
});

afterEach(() => {
  cleanup();
  resetColorSamplersForTest();
  viewStateRef.current = DEFAULT_VIEW_STATE;
  getAssetRegistry().disposeDocument(A);
  getAssetRegistry().disposeDocument(B);
  Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
  Reflect.deleteProperty(HTMLElement.prototype, 'releasePointerCapture');
});

const ROUTES = [
  ['foreground', 'eyedropper', {}],
  ['background', 'eyedropper', { altKey: true }],
  ['shift-place', 'eyedropper', { shiftKey: true }],
  ['shift-delete', 'eyedropper', { shiftKey: true, altKey: true }],
  ['sampler-place', 'color-sampler', {}],
  ['sampler-delete', 'color-sampler', { altKey: true }],
] as const;

describe('a click on the old area after another photo was accepted', () => {
  it.each(ROUTES)('refuses the %s click and then serves photo B', async (route, tool, flags) => {
    // A delete click lands on B's marker; a placing click lands away from it, so its survival shows.
    const marker = route.endsWith('delete') ? AT : { x: 5, y: 5 };
    withMarkerOfA(tool);
    whileBIsAcceptedButNotRendered(marker, (old) => {
      const before = snapshot();
      expect(before.sampler.samplers).toMatchObject([{ point: marker, color: '#0000ff' }]);
      read.mockClear();
      capture.mockClear();
      click(old, AT, flags);
      expect({ state: snapshot(), reads: read.mock.calls.length, claims: capture.mock.calls.length }).toEqual({
        state: before,
        reads: 0,
        claims: 0,
      });
    });

    const history = live().history.length;
    click(area(), AT, flags);
    if (route === 'foreground') expect(live().color).toBe('#0000ff');
    else if (route === 'background') expect(live().backgroundColor).toBe('#0000ff');
    else if (route.endsWith('delete')) expect(markers()).toEqual([]);
    else
      expect(markers()).toEqual([
        { ...marker, color: '#0000ff' },
        { ...AT, color: '#0000ff' },
      ]);
    expect(live().history).toHaveLength(history);
    expect(live().hasUnsavedChanges).toBe(false);

    await expectParkedListOfA();
  });

  it.each(ROUTES)('refuses the %s click after a same-id reset of the photo', (route, tool, flags) => {
    mount(tool);
    const old = area();
    addColorSampler(route.endsWith('delete') ? AT : { x: 5, y: 5 }, '#00ff00');
    act(() => {
      editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(A) });
      const before = snapshot();
      read.mockClear();
      click(old, AT, flags);
      expect({ state: snapshot(), reads: read.mock.calls.length }).toEqual({ state: before, reads: 0 });
    });
  });

  it.each(ROUTES)('refuses the %s click after New or Open replaces the photo', (route, tool, flags) => {
    mount(tool);
    const old = area();
    act(() => {
      editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(B) });
      restoreColorSamplers();
      syncColorSamplerFrame({ documentId: B, ...FRAME });
      addColorSampler(route.endsWith('delete') ? AT : { x: 5, y: 5 }, '#0000ff');
      const before = snapshot();
      read.mockClear();
      click(old, AT, flags);
      expect({ state: snapshot(), reads: read.mock.calls.length }).toEqual({ state: before, reads: 0 });
    });
  });
});

describe('a gesture held across a photo switch', () => {
  it('samples nothing on the old move or release of an Eyedropper drag', async () => {
    withMarkerOfA('eyedropper');
    const old = area();
    pointer(old, 'pointerDown', AT);
    expect(live().color).toBe('#ff0000');
    whileBIsAcceptedButNotRendered({ x: 5, y: 5 }, () => {
      const before = snapshot();
      read.mockClear();
      pointer(old, 'pointerMove', { x: 21, y: 15 });
      pointer(old, 'pointerUp', { x: 22, y: 15 });
      expect({ state: snapshot(), reads: read.mock.calls.length }).toEqual({ state: before, reads: 0 });
    });
    const before = snapshot();
    pointer(area(), 'pointerMove', AT);
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ['inside the frame', { x: 30, y: 20 }],
    ['outside the frame', { x: 60, y: 60 }],
  ])('leaves both photos their markers when a Color Sampler drag ends %s', async (_name, end) => {
    withMarkerOfA('color-sampler');
    const old = area();
    pointer(old, 'pointerDown', A_MARKER);
    whileBIsAcceptedButNotRendered(A_MARKER, () => {
      const before = snapshot();
      pointer(old, 'pointerMove', end);
      pointer(old, 'pointerUp', end);
      expect(snapshot()).toEqual(before);
    });
    await expectParkedListOfA();
  });

  it('neither moves nor deletes the marker when the release itself is where the photo is replaced', () => {
    for (const end of [
      { x: 30, y: 20 },
      { x: 60, y: 60 },
    ]) {
      mount('color-sampler');
      click(area(), { x: 10, y: 10 });
      const old = area();
      pointer(old, 'pointerDown', { x: 10, y: 10 });
      const before = captureColorSamplers();
      release.mockImplementationOnce(() => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(B) }));
      act(() => {
        pointer(old, 'pointerUp', end);
        expect(captureColorSamplers()).toEqual(before);
      });
      cleanup();
      resetColorSamplersForTest();
    }
  });
});

describe('a press held by an area that is kept across a replacement', () => {
  it('does not sample the next photo', () => {
    keyed = false;
    mount('eyedropper');
    pointer(area(), 'pointerDown', AT);
    act(() => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(B) }));
    paint(B);
    const before = snapshot();
    read.mockClear();
    pointer(area(), 'pointerMove', { x: 21, y: 15 });
    pointer(area(), 'pointerUp', { x: 22, y: 15 });
    expect({ state: snapshot(), reads: read.mock.calls.length }).toEqual({ state: before, reads: 0 });
    click(area());
    expect(live().color).toBe('#0000ff');
  });

  it('does not move or delete a marker after a reset of the same photo', () => {
    for (const end of [
      { x: 30, y: 20 },
      { x: 60, y: 60 },
    ]) {
      keyed = false;
      mount('color-sampler');
      click(area(), { x: 10, y: 10 });
      pointer(area(), 'pointerDown', { x: 10, y: 10 });
      const before = captureColorSamplers();
      act(() => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(A) }));
      pointer(area(), 'pointerMove', end);
      pointer(area(), 'pointerUp', end);
      expect(captureColorSamplers()).toEqual(before);
      cleanup();
      resetColorSamplersForTest();
    }
  });
});

describe('the same photo in another frame, or waiting for its pixels', () => {
  it.each(ROUTES)('refuses the %s click of the area rendered for the previous frame', (route, tool, flags) => {
    mount(tool);
    const old = area();
    addColorSampler(route.endsWith('delete') ? AT : { x: 5, y: 5 }, '#00ff00');
    act(() => {
      reframe();
      const before = snapshot();
      read.mockClear();
      click(old, AT, flags);
      expect({ state: snapshot(), reads: read.mock.calls.length }).toEqual({ state: before, reads: 0 });
    });
  });

  const READING = ROUTES.filter(([route]) => !route.endsWith('delete'));

  it.each(READING)('reads nothing for %s when a replay is accepted before the next render', (_route, tool, flags) => {
    mount(tool);
    const old = area();
    act(() => {
      replay();
      const before = snapshot();
      read.mockClear();
      click(old, AT, flags);
      expect({ state: snapshot(), reads: read.mock.calls.length }).toEqual({ state: before, reads: 0 });
    });
  });

  it.each(ROUTES.filter(([route]) => route.endsWith('delete')))(
    'still deletes a marker on %s while the same photo waits for a replay',
    (_route, tool, flags) => {
      mount(tool);
      click(area(), AT, { shiftKey: tool === 'eyedropper' });
      expect(markers()).toHaveLength(1);
      act(() => replay());
      read.mockClear();
      click(area(), AT, flags);
      expect(markers()).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    }
  );
});

/** What a callback inside one event can do to the photo, its frame or its paint. */
const INTERRUPTIONS = [
  ['replaces the photo', () => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(B) })],
  ['starts a replay', () => replay()],
  ['repaints the same photo', () => markPaintedDocument(canvas, A)],
  ['paints another photo', () => markPaintedDocument(canvas, B)],
  ['swaps the canvas', () => (editor.store.canvasRef.current = workspaceCanvas())],
] as const;

const PUBLISHING = [
  ['foreground', 'eyedropper', {}],
  ['shift-place', 'eyedropper', { shiftKey: true }],
  ['sampler-place', 'color-sampler', {}],
] as const;

describe.each(INTERRUPTIONS)('a callback that %s', (_name, interrupt) => {
  it.each(PUBLISHING)('during pointer capture stops the %s read', (_route, tool, flags) => {
    mount(tool);
    const old = area();
    capture.mockImplementationOnce(interrupt);
    act(() => {
      const before = snapshot();
      pointer(old, 'pointerDown', AT, flags);
      expect({ color: live().color, markers: markers(), reads: read.mock.calls.length }).toEqual({
        color: before.color,
        markers: [],
        reads: 0,
      });
    });
  });

  it.each(PUBLISHING)('during the pixel read stops the %s publication', (_route, tool, flags) => {
    mount(tool);
    const old = area();
    duringRead = interrupt;
    act(() => {
      const before = snapshot();
      pointer(old, 'pointerDown', AT, flags);
      expect(read).toHaveBeenCalledTimes(1);
      expect({ color: live().color, markers: markers() }).toEqual({ color: before.color, markers: [] });
    });
  });
});

describe('pointer admission that replaces the photo', () => {
  it.each(ROUTES)('gives the pointer back and does nothing for %s', (route, tool, flags) => {
    mount(tool);
    const old = area();
    if (route.endsWith('delete')) addColorSampler(AT, '#00ff00');
    const before = captureColorSamplers();
    capture.mockImplementationOnce(() => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(B) }));
    act(() => {
      pointer(old, 'pointerDown', AT, flags);
      expect(release).toHaveBeenCalledWith(1);
      expect({ sampler: captureColorSamplers(), reads: read.mock.calls.length }).toEqual({ sampler: before, reads: 0 });
    });
  });
});

describe('a mounted area whose sync effect is overtaken by another photo', () => {
  it('does not hand the list back to the photo that has left', () => {
    mount('color-sampler');
    const parked: ColorSamplerSnapshot = {
      samplers: [{ id: 1, point: AT, color: '#0000ff' }],
      frameKey: JSON.stringify([B, FRAME.x, FRAME.y, FRAME.width, FRAME.height]),
    };
    act(() => {
      beforePassiveEffects = () => {
        editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(B) });
        restoreColorSamplers(parked);
      };
      editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('sampling-c') });
    });
    getAssetRegistry().disposeDocument('sampling-c');
    expect(live().documentId).toBe(B);
    expect(captureColorSamplers()).toEqual(parked);
  });
});

describe('sampling the photo that is on screen', () => {
  function edit() {
    act(() =>
      editor.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: {},
          historyItem: createHistoryItem({
            layerId: 'background',
            actionName: RENAME_LAYER_ACTION,
            args: { layerName: 'edited' },
          }),
        },
      })
    );
  }

  /** The client point that shows document point `at` under a zoom and a pan about the viewport's centre. */
  const client = (at: { x: number; y: number }, zoom: number, panX: number, panY: number) => ({
    x: SIZE.width / 2 + panX + zoom * (at.x - SIZE.width / 2),
    y: SIZE.height / 2 + panY + zoom * (at.y - SIZE.height / 2),
  });

  it.each(['mouse', 'touch', 'pen'])('serves a %s after an edit, a zoom and a pan', (pointerType) => {
    mount('eyedropper');
    edit();
    viewStateRef.current = { ...DEFAULT_VIEW_STATE, zoom: 2, panX: 3, panY: -2, fitToScreen: false };
    const history = live().history.length;
    const from = client({ x: 25, y: 18 }, 2, 3, -2);
    const to = client({ x: 26, y: 18 }, 2, 3, -2);

    pointer(area(), 'pointerDown', from, { pointerType });
    expect(live().color).toBe('#ff0000');
    expect(read).toHaveBeenLastCalledWith(25, 18, 1, 1);
    pixels = BLUE;
    pointer(area(), 'pointerMove', to, { pointerType });
    expect(live().color).toBe('#0000ff');
    expect(read).toHaveBeenLastCalledWith(26, 18, 1, 1);
    pixels = RED;
    pointer(area(), 'pointerUp', to, { pointerType });
    expect(live().color).toBe('#ff0000');

    click(area(), from, { pointerType, altKey: true });
    expect(live().backgroundColor).toBe('#ff0000');
    click(area(), from, { pointerType, shiftKey: true });
    expect(markers()).toEqual([{ x: 25, y: 18, color: '#ff0000' }]);
    click(area(), from, { pointerType, shiftKey: true, altKey: true });
    expect(markers()).toEqual([]);
    expect(live().history).toHaveLength(history);
  });

  it.each(['mouse', 'touch', 'pen'])('places, drags and deletes Color Sampler markers with a %s', (pointerType) => {
    mount('color-sampler');
    edit();
    viewStateRef.current = { ...DEFAULT_VIEW_STATE, zoom: 2, panX: 3, panY: -2, fitToScreen: false };
    const from = client({ x: 25, y: 18 }, 2, 3, -2);
    const to = client({ x: 15, y: 10 }, 2, 3, -2);

    click(area(), from, { pointerType });
    expect(markers()).toEqual([{ x: 25, y: 18, color: '#ff0000' }]);
    pointer(area(), 'pointerDown', from, { pointerType });
    pointer(area(), 'pointerMove', to, { pointerType });
    pointer(area(), 'pointerUp', to, { pointerType });
    expect(markers()).toEqual([{ x: 15, y: 10, color: '#ff0000' }]);
    click(area(), to, { pointerType, altKey: true });
    expect(markers()).toEqual([]);
    click(area(), from, { pointerType });
    pointer(area(), 'pointerDown', from, { pointerType });
    pointer(area(), 'pointerUp', { x: 200, y: 200 }, { pointerType });
    expect(markers()).toEqual([]);
  });
});
