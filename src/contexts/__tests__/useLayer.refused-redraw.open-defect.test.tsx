/**
 * PEWORK-2220: a layer property edit or reorder that the Store refuses must not start a presentation of its own.
 *
 * While a real Open decodes, `useLayers` still passes its own write check (it looks only for releases and heavy operations), the
 * Store refuses the write, and the command then calls `drawAllLayers()` regardless: one renderer call and one new paint mark for
 * an edit that never happened. The pixels are unchanged. The `it.fails` cases assert the required behaviour and turn into `it`
 * with the fix; their setup is shared with passing cases, so a broken setup fails those. The commands are
 * called directly on the hook; whether a supported UI path reaches them during an Open is not established here.
 */
import { act, renderHook } from '@testing-library/react';
import { useEffect, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetOpenPhysicalScopeForTests, openPhysicalScope } from '../open-physical-scope.ts';
import { FileProvider, useFile } from '../useFile.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { paintedDocument } from '../painted-document.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { HIDE_LAYER_ACTION, OPEN_DOCUMENT_ACTION, REORDER_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  installPixelCanvasElement,
  PixelOffscreenCanvas,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(actual.drawLayersToCanvas) };
});
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 8, height: 6 };
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

/** A red layer over the whole document, and a blue one over an off-centre part of it. */
function colourLayer(id: string, order: number, colour: string, pos: Layer['pos']): Layer {
  const raster = new PixelOffscreenCanvas(pos!.width, pos!.height);
  const context = raster.getContext()!;
  context.fillStyle = colour;
  context.fillRect(0, 0, pos!.width, pos!.height);
  return {
    ...createMockLayer({ id, name: id, order, isBedrock: false, pos }),
    tmpCanvas: raster as unknown as OffscreenCanvas,
  } as Layer;
}

function Wrapper({ children }: PropsWithChildren) {
  return (
    <FileProvider>
      <StoreProvider>{children}</StoreProvider>
    </FileProvider>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const { drawAllLayers } = layers;
  // The repaint `components/Main/Main.tsx` runs after an accepted change. A command's own redraw still holds the layers from before it.
  useEffect(() => {
    drawAllLayers();
  }, [drawAllLayers, store.layers]);
  return { store, dispatch, layers, files: useFile() };
}

function setup() {
  const { result } = renderHook(useHarness, { wrapper: Wrapper });
  const canvas = document.createElement('canvas');
  const layers: LayersRecord = {
    low: colourLayer('low', 0, '#ff0000', { x: 0, y: 0, width: 8, height: 6 }),
    high: colourLayer('high', 1, '#0000ff', { x: 1, y: 1, width: 4, height: 2 }),
  };
  const frame = documentFrameFromSize(size);
  act(() => {
    result.current.store.canvasRef.current = canvas;
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'two-colours',
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'low',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'high',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          fileName: 'two-colours.png',
        },
      },
    });
  });
  const state = () => result.current.store.getCurrentState();
  const pixel = (x: number, y: number) => [...canvas.getContext('2d')!.getImageData(x, y, 1, 1).data];
  /** What the command did while it ran, before any effect of the render it caused. */
  const run = (command: (layers: ReturnType<typeof useLayers>) => void) => {
    const draws = vi.mocked(drawLayersToCanvas).mock.calls.length;
    const mark = paintedDocument(canvas)?.paint;
    let during = { draws: 0, marks: 0 };
    act(() => {
      command(result.current.layers);
      during = {
        draws: vi.mocked(drawLayersToCanvas).mock.calls.length - draws,
        marks: (paintedDocument(canvas)?.paint ?? 0) - (mark ?? 0),
      };
    });
    return during;
  };
  return { result, canvas, state, pixel, run };
}

/** A real Open that holds the page until the returned release fails its decode. */
function holdOpen({ result }: ReturnType<typeof setup>) {
  let rejectDecode!: (error: Error) => void;
  loadDocumentFile.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectDecode = reject;
      })
  );
  let reservation: ReturnType<typeof result.current.files.reserveOpen> = null;
  let opening: Promise<unknown> | undefined;
  act(() => {
    reservation = result.current.files.reserveOpen();
    if (!reservation) throw new Error('Open did not acquire its reservation');
    opening = result.current.files.decodeForOpen(new File(['x'], 'held.png'), () => true, reservation);
  });
  expect(openPhysicalScope().observe().decoding).toHaveLength(1);
  return () =>
    act(async () => {
      rejectDecode(new Error('controlled decode failure'));
      await opening?.catch(() => undefined);
      reservation?.release();
    });
}

const commands = [
  {
    name: 'hiding the top layer',
    apply: (layers: ReturnType<typeof useLayers>) => layers.updateLayer('high', { visible: false }, HIDE_LAYER_ACTION),
    accepted: { actionName: HIDE_LAYER_ACTION, highVisible: false, bottomFirst: ['low', 'high'] },
  },
  {
    name: 'moving the bottom layer above the top one',
    apply: (layers: ReturnType<typeof useLayers>) => layers.moveLayerAfter('low', 'high'),
    accepted: { actionName: REORDER_ACTION, highVisible: true, bottomFirst: ['high', 'low'] },
  },
];

beforeEach(() => {
  loadDocumentFile.mockReset();
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});

afterEach(() => {
  resetOpenPhysicalScopeForTests();
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The History entry, visibility and stacking order an accepted command leaves behind. */
function outcome(state: ReturnType<ReturnType<typeof setup>['state']>) {
  return {
    actionName: state.history[state.historyIndex]?.actionName,
    highVisible: state.layers.high!.visible,
    bottomFirst: Object.values(state.layers)
      .sort((a, b) => a.order - b.order)
      .map((layer) => layer.id),
  };
}

describe.each(commands)('$name (PEWORK-2220)', ({ apply, accepted }) => {
  it('control: an idle editor accepts it as one History entry and shows it', () => {
    const editor = setup();
    expect(editor.pixel(2, 2)).toEqual(BLUE);
    expect(editor.pixel(6, 4)).toEqual(RED);

    editor.run(apply);

    expect(editor.state().history).toHaveLength(2);
    expect(editor.state().historyIndex).toBe(1);
    expect(outcome(editor.state())).toEqual(accepted);
    expect(editor.pixel(2, 2)).toEqual(RED);
    expect(editor.pixel(6, 4)).toEqual(RED);
  });

  it('keeps the accepted document and pixels while an Open holds the page', async () => {
    const editor = setup();
    const release = holdOpen(editor);
    const before = editor.state();
    const rasters = Object.values(before.layers).map((layer) => layer.tmpCanvas);

    editor.run(apply);

    expect(editor.state().layers).toBe(before.layers);
    expect(editor.state().history).toBe(before.history);
    expect(editor.state().historyIndex).toBe(0);
    expect(Object.values(editor.state().layers).map((layer) => layer.tmpCanvas)).toEqual(rasters);
    expect(editor.pixel(2, 2)).toEqual(BLUE);
    await release();
  });

  it.fails('starts no renderer call of its own when the Store refuses it', async () => {
    const editor = setup();
    const release = holdOpen(editor);
    const { draws } = editor.run(apply);
    await release();
    expect(draws).toBe(0);
  });

  it.fails('leaves the paint mark alone when the Store refuses it', async () => {
    const editor = setup();
    const release = holdOpen(editor);
    const { marks } = editor.run(apply);
    await release();
    expect(marks).toBe(0);
  });

  it('is accepted once, with the right pixels, when retried after the Open has drained', async () => {
    const editor = setup();
    const release = holdOpen(editor);
    editor.run(apply);
    await release();

    editor.run(apply);

    expect(editor.state().history).toHaveLength(2);
    expect(editor.state().historyIndex).toBe(1);
    expect(outcome(editor.state())).toEqual(accepted);
    expect(editor.pixel(2, 2)).toEqual(RED);
  });

  it('is refused before it reaches the Store while a canvas gesture is open, and redraws nothing', () => {
    const editor = setup();
    const before = editor.state();
    expect(claimDocumentGesture('patch-tool', 41)).toBe(true);

    const during = editor.run(apply);

    expect(during).toEqual({ draws: 0, marks: 0 });
    expect(editor.state().history).toBe(before.history);
  });
});
