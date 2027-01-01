import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import type { Layer } from '../layer-types.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 2, height: 1 };
const frame = documentFrameFromSize(size);
const red = [205, 25, 30, 255];
const blue = [15, 50, 201, 255];

function raster(color: number[], width: number) {
  const canvas = document.createElement('canvas');
  paint(canvas, color, width);
  return canvas;
}

function paint(canvas: HTMLCanvasElement, color: number[], width: number) {
  canvas.width = width;
  canvas.height = 1;
  const context = canvas.getContext('2d')!;
  const image = context.createImageData(width, 1);
  for (let x = 0; x < width; x++) image.data.set(color, x * 4);
  context.putImageData(image, 0, 0);
}

function scene() {
  const base = raster(red, 2);
  const top = raster(blue, 1);
  const basePos = { x: 0, y: 0, ...size };
  const topPos = { x: 1, y: 0, width: 1, height: 1 };
  return {
    base: createMockLayer({
      id: 'base',
      pos: basePos,
      bitmap: base,
      source: { kind: 'image', bitmap: base, name: 'base', size, isBedrock: true },
      isBedrock: true,
    }),
    top: createMockLayer({
      id: 'top',
      order: 1,
      pos: topPos,
      bitmap: top,
      source: { kind: 'image', bitmap: top, name: 'top', pos: topPos, isBedrock: false },
    }),
  };
}

function pixels(canvas: HTMLCanvasElement) {
  const read = readPixelSource(canvas);
  if (!read) throw new Error('Expected a pixel canvas');
  return Array.from(read.data);
}

beforeEach(() => {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['imported image', 'edited raster'] as const)(
  'refuses a missing %s backing and retries the same PNG dialog',
  async (kind) => {
    const encoded: number[][] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, done) {
      encoded.push(pixels(this));
      done(new Blob(['png'], { type: 'image/png' }));
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let files!: FileContextType;
    let editor!: ReturnType<typeof useStore>;
    function Probe() {
      editor = useStore();
      files = useFile();
      return null;
    }
    render(
      <FileProvider>
        <StoreProvider>
          <SaveDialogLiveStoreBridge />
          <Probe />
        </StoreProvider>
      </FileProvider>
    );

    const layers = scene();
    // A raster edit clears the source: the layer's accepted pixels are then only its bitmap.
    if (kind === 'edited raster') layers.top = { ...layers.top, source: undefined };
    act(() => {
      editor[1]({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'required-raster',
          history: [
            {
              id: 'open',
              layerId: 'base',
              actionName: OPEN_DOCUMENT_ACTION,
              documentSource: {
                layers: { ...layers, top: { ...layers.top, opacity: 0.5 } },
                size,
                frame,
              },
            },
            { id: 'accepted', layerId: 'top', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 1 } },
            { id: 'redo', layerId: 'top', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0 } },
          ],
          historyIndex: 1,
          updates: {
            layers,
            totalSize: size,
            documentFrame: frame,
            fileName: 'test.png',
            activeLayerId: 'top',
            hasImage: true,
            hasUnsavedChanges: true,
          },
        },
      });
    });
    const capture = () => editor[0].getCurrentState();
    const accepted = capture();
    expect(accepted.hasUnsavedChanges).toBe(true);
    expect(accepted.historyIndex).toBe(1);
    expect(accepted.history.map((entry) => entry.id)).toEqual(['open', 'accepted', 'redo']);
    const fingerprint = {
      documentId: accepted.documentId,
      documentRevision: accepted.documentRevision,
      branchRevision: accepted.branchRevision,
      historyIndex: 1,
      activeLayerId: 'top',
      hasUnsavedChanges: true,
    };
    function expectAcceptedState() {
      const current = capture();
      expect(current).toMatchObject(fingerprint);
      expect(current.layers).toBe(accepted.layers);
      expect(current.history).toBe(accepted.history);
      expect(current.history.map((entry) => entry.id)).toEqual(['open', 'accepted', 'redo']);
    }

    const top = accepted.layers.top.bitmap;
    expect(top).toBe(layers.top.bitmap);
    if (!(top instanceof HTMLCanvasElement)) throw new Error('Expected the accepted top canvas');

    let saveDialog: HTMLElement | undefined;
    async function save() {
      let result!: ReturnType<FileContextType['openSaveImageDialog']>;
      act(() => {
        result = files.openSaveImageDialog({
          fileName: 'test.png',
          layers: capture().layers,
          size,
          documentFrame: frame,
        });
      });
      saveDialog = screen.getByRole('dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      let response: Awaited<typeof result> | undefined;
      await act(async () => {
        response = await result;
      });
      return response;
    }

    expect(await save()).toMatchObject({ format: 'image/png' });
    expect(encoded).toEqual([[...red, ...blue]]);

    // Simulate an unavailable backing without altering the accepted record, geometry, or History.
    top.width = 0;
    top.height = 0;
    expectAcceptedState();
    expect(await save()).toBeNull();
    expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(
      'Unable to render the document for export'
    );
    expect(encoded).toEqual([[...red, ...blue]]);
    expect(download).toHaveBeenCalledTimes(1);
    expectAcceptedState();
    expect(screen.getByRole('dialog')).toBe(saveDialog);

    paint(top, blue, 1);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
    expect(encoded).toEqual([
      [...red, ...blue],
      [...red, ...blue],
    ]);
    expect(download).toHaveBeenCalledTimes(2);
    expectAcceptedState();
  }
);

it.each(['bitmap', 'preview'] as const)('refuses an edited layer whose only %s was retired', (held) => {
  const { base, top } = scene();
  const retired = raster(blue, 1);
  retired.width = 0;
  const layer = {
    ...top,
    source: undefined,
    bitmap: null,
    tmpCanvas: null,
    [held === 'bitmap' ? 'bitmap' : 'tmpCanvas']: retired,
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});

  expect(() => renderExportCanvas({ base, top: layer }, size, frame)).toThrow(
    'Unable to render the document for export'
  );
});

it('refuses a retired raster behind a tool source that cannot redraw it', () => {
  const { base, top } = scene();
  const retired = raster(blue, 1);
  retired.width = 0;
  top.bitmap = retired;
  top.source = {
    kind: 'tool',
    isBedrock: false,
    pos: top.pos,
    args: { toolName: 'gradient' },
  } as unknown as Layer['source'];
  vi.spyOn(console, 'error').mockImplementation(() => {});

  expect(() => renderExportCanvas({ base, top }, size, frame)).toThrow('Unable to render the document for export');
});

it('exports a layer that never held a raster', () => {
  const { base, top } = scene();
  const empty = { ...top, source: undefined, bitmap: null, tmpCanvas: null };
  vi.spyOn(console, 'error').mockImplementation(() => {});

  expect(pixels(renderExportCanvas({ base, top: empty }, size, frame))).toEqual([...red, ...red]);
});

it.each([
  'hidden image',
  'empty extent',
  'zero-height extent',
  'transparent raster',
  'zero Opacity',
  'zero Fill',
] as const)('produces the base pixels with %s above the base', (mode) => {
  const { base, top } = scene();
  if (mode === 'transparent raster') top.bitmap = raster([0, 0, 0, 0], 1);
  if (mode === 'hidden image' || mode === 'empty extent' || mode === 'zero-height extent') top.bitmap = null;
  if (mode === 'zero Opacity') top.opacity = 0;
  if (mode === 'zero Fill') top.fillOpacity = 0;
  if (mode === 'hidden image') top.visible = false;
  if (mode === 'empty extent') top.pos = { ...top.pos, width: 0 };
  if (mode === 'zero-height extent') top.pos = { ...top.pos, height: 0 };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(pixels(renderExportCanvas({ base, top }, size, frame))).toEqual([...red, ...red]);
});

it('still paints available layers on screen when an image raster is unavailable', () => {
  const { base, top } = scene();
  top.bitmap = null;
  const canvas = document.createElement('canvas');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(drawLayersToCanvas(canvas, [base, top], frame)).toBe(true);
  expect(pixels(canvas)).toEqual([...red, ...red]);
});

it.each(['absent', 'retired'] as const)('redraws a retained text source whose cached raster is %s', (cached) => {
  const { base, top } = scene();
  top.bitmap = null;
  top.source = {
    kind: 'tool',
    isBedrock: false,
    pos: top.pos,
    args: {
      toolName: 'text',
      text: 'A',
      align: 'left',
      bold: false,
      color: '#0f32c9',
      fontFamily: 'sans-serif',
      fontSize: 10,
      italic: false,
      lineHeight: 1,
    },
  };
  if (cached === 'retired') {
    const retired = raster(blue, 1);
    retired.width = 0;
    top.bitmap = retired;
  }
  const renderedText = raster(blue, 1);
  const materialize = vi.spyOn(toolProcessors.text, 'imageProcessor').mockReturnValue(() => [renderedText]);
  expect(pixels(renderExportCanvas({ base, top }, size, frame))).toEqual([...red, ...blue]);
  expect(materialize).toHaveBeenCalledOnce();
});
