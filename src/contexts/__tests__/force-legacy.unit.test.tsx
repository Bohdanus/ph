import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';
import { getForceLegacyMode, setForceLegacyMode } from '../StoreContext.tsx';
import { saveImageToDisk } from '../image-load-save-utils.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { replayDurableAtCursor } from '../durable-replay.ts';

vi.mock('../image-load-save-utils.ts', () => ({
  saveImageToDisk: vi.fn(),
}));

vi.mock('../durable-compositor.ts', () => ({
  composeDurableDocument: vi.fn(),
}));

vi.mock('../durable-replay.ts', () => ({
  replayDurableAtCursor: vi.fn(),
}));

vi.mock('../export-canvas.ts', () => ({
  renderExportCanvas: vi.fn((_: any, size: any, frame?: any) => {
    const canvas = document.createElement('canvas');
    canvas.width = frame?.width ?? size.width;
    canvas.height = frame?.height ?? size.height;
    return canvas;
  }),
  exportCanvasSize: vi.fn((size: any, frame?: any) => ({
    width: frame?.width ?? size.width,
    height: frame?.height ?? size.height,
  })),
  durableExportRecords: vi.fn(),
}));

vi.mock('../asset-registry.ts', () => ({
  getAssetRegistry: () => ({ getDocumentGeneration: () => 1 }),
}));

const filesRef = { current: null as FileContextType | null };
function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

describe('Force-legacy switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setForceLegacyMode(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setForceLegacyMode(false);
  });

  it('getForceLegacyMode returns false by default', () => {
    expect(getForceLegacyMode()).toBe(false);
  });

  it('setForceLegacyMode(true) enables legacy mode', () => {
    setForceLegacyMode(true);
    expect(getForceLegacyMode()).toBe(true);
  });

  it('setForceLegacyMode(false) disables legacy mode', () => {
    setForceLegacyMode(true);
    setForceLegacyMode(false);
    expect(getForceLegacyMode()).toBe(false);
  });

  it('force-legacy mode forces export to use legacy path', async () => {
    setForceLegacyMode(true);

    render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );

    const input = {
      fileName: 'drawing.png',
      format: 'png',
      layers: {},
      size: { width: 10, height: 8 },
    };

    const resolved = vi.fn();
    act(() => {
      void filesRef.current!.openSaveImageDialog(input).then(resolved);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(saveImageToDisk).toHaveBeenCalled();
    });

    // Verify durable path was NOT used
    expect(replayDurableAtCursor).not.toHaveBeenCalled();
    expect(composeDurableDocument).not.toHaveBeenCalled();
  });
});
