import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { createLayerOperation } from '../layer-utils.ts';
import type { LayerOperationArgs } from '../layer-types.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 4, height: 3 };
function scene(radius: unknown = 2) {
  const pos = { x: 0, y: 0, ...size };
  const makeBitmap = () => ({ ...size, close: vi.fn() }) as unknown as ImageBitmap;
  const operation = createLayerOperation({ toolName: 'blur', radius } as LayerOperationArgs);
  return {
    base: createMockLayer({ id: 'base', pos, bitmap: makeBitmap() }),
    top: createMockLayer({ id: 'top', order: 1, pos, bitmap: makeBitmap(), operations: [operation] }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  overrideCanvasFilterSupport(null);
});

it('refuses malformed filter arguments without returning a partial export surface', () => {
  overrideCanvasFilterSupport(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const create = vi.spyOn(document, 'createElement');
  expect(() => renderExportCanvas(scene('wide'), size)).toThrow(/filter/i);
  const target = create.mock.results[0]?.value;
  expect(target).toBeInstanceOf(HTMLCanvasElement);
  expect(target).toMatchObject({ width: 0, height: 0 });
});

it('allows hidden layers and disabled operations on a browser without filters', () => {
  overrideCanvasFilterSupport(false);
  const layers = scene();
  const top = layers.top;
  expect(renderExportCanvas({ ...layers, top: { ...top, visible: false } }, size).width).toBe(size.width);
  const disabled = top.operations.map((operation) => ({ ...operation, enabled: false }));
  expect(renderExportCanvas({ ...layers, top: { ...top, operations: disabled } }, size).height).toBe(size.height);
});

it('does not encode a partial PNG and can retry the same dialog after filter support returns', async () => {
  overrideCanvasFilterSupport(false);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const encode = vi
    .spyOn(HTMLCanvasElement.prototype, 'toBlob')
    .mockImplementation((callback) => callback(new Blob(['png'], { type: 'image/png' })));
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  let files!: FileContextType;
  function Probe() {
    files = useFile();
    return null;
  }
  render(
    <FileProvider>
      <Probe />
    </FileProvider>
  );
  const layers = scene();
  let result!: Promise<unknown>;
  act(() => {
    result = files.openSaveImageDialog({ fileName: 'photo', layers, size });
  });
  fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'image/png' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await act(async () => {
    expect(await result).toBeNull();
  });
  expect(encode).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(await screen.findByTestId('save-dialog-error')).toHaveTextContent(/filter/i);
  expect((layers.top.bitmap as ImageBitmap).close).not.toHaveBeenCalled();
  overrideCanvasFilterSupport(true);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
  expect(encode).toHaveBeenCalledTimes(1);
});
