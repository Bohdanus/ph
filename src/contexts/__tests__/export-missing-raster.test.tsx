import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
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

it('characterizes a missing accepted image raster at the real PNG Save boundary', async () => {
  const encoded: number[][] = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, done) {
    encoded.push(pixels(this));
    done(new Blob(['png'], { type: 'image/png' }));
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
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
  act(() => {
    editor[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'required-raster',
        history: [],
        updates: { layers, totalSize: size, documentFrame: frame, fileName: 'test.png', hasImage: true },
      },
    });
  });
  const capture = () => editor[0].getCurrentState();
  const accepted = capture();
  const top = accepted.layers.top.bitmap;
  expect(top).toBe(layers.top.bitmap);
  if (!(top instanceof HTMLCanvasElement)) throw new Error('Expected the accepted top canvas');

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
  expect(capture().layers).toBe(accepted.layers);
  expect(capture().history).toBe(accepted.history);
  // PEWORK-1732: after remediation expect null, a visible error, and no new encoder or download call.
  expect(await save()).toMatchObject({ format: 'image/png' });
  expect(encoded).toEqual([
    [...red, ...blue],
    [...red, ...red],
  ]);
  expect(download).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalledWith('skipped layer without bitmap', 'top');
  paint(top, blue, 1);
  expect(await save()).toMatchObject({ format: 'image/png' });
  expect(encoded).toEqual([
    [...red, ...blue],
    [...red, ...red],
    [...red, ...blue],
  ]);
  expect(download).toHaveBeenCalledTimes(3);
  expect(capture().layers).toBe(accepted.layers);
  expect(capture().history).toBe(accepted.history);
});

it.each(['hidden image', 'empty extent', 'transparent raster'] as const)(
  'produces a valid image with a %s above the base',
  (mode) => {
    const { base, top } = scene();
    if (mode === 'transparent raster') top.bitmap = raster([0, 0, 0, 0], 1);
    else top.bitmap = null;
    if (mode === 'hidden image') top.visible = false;
    if (mode === 'empty extent') top.pos = { ...top.pos, width: 0 };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(pixels(renderExportCanvas({ base, top }, size, frame))).toEqual([...red, ...red]);
  }
);
