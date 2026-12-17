import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

// The real NewImageDialog calls its own `onClose` when it unmounts, which also settles a waiting New request. This
// stand-in does not, so the provider's own unmount effect is the only thing that can settle it (PEWORK-613).
vi.mock('../../components/NewImageDialog/NewImageDialog.tsx', () => ({
  default: () => <div data-testid="new-image-dialog-stub" />,
}));

const filesRef = { current: null as FileContextType | null };
function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

describe('FileProvider teardown with a New request waiting (PEWORK-613)', () => {
  it('settles the request with null exactly once through the provider itself', async () => {
    const { unmount } = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    const settled = vi.fn();
    act(() => {
      void filesRef.current!.openNewImageDialog().then(settled);
    });
    expect(screen.getByTestId('new-image-dialog-stub')).toBeInTheDocument();

    unmount();
    await act(async () => {});

    expect(settled).toHaveBeenCalledExactlyOnceWith(null);
  });
});
