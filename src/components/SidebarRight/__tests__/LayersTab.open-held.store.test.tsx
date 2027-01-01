/**
 * While a file is being opened the Store refuses to change the active layer. The panel must not go on as if it had: a
 * click on another row leaves the tool options, the text draft and the selection as they are (PEWORK-1656).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import type { OpenClaim } from '@/contexts/open-decode-lane.ts';
import { loadDocumentFile } from '@/contexts/image-load-save-utils.ts';
import { SaveDialogLiveStoreBridge } from '@/contexts/save-dialog-live-store.tsx';
import { StoreProvider, useStore } from '@/contexts/StoreContext.tsx';
import { FileProvider, useFile, type ImageUploadResponse } from '@/contexts/useFile.tsx';
import { resetDocumentGestures } from '@/hooks/document-gesture.ts';
import { defaultSettings } from '@/tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '@/util/constants.ts';
import { MobileLayersDrawer } from '@/components/Mobile/MobileLayersDrawer.tsx';
import type { Layer } from '@/contexts/layer-types.ts';
import LayersTab from '../LayersTab.tsx';

vi.mock('@/contexts/image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('@/contexts/psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const tool = vi.hoisted(() => ({ args: {} as Record<string, unknown>, set: vi.fn(), focus: vi.fn() }));
vi.mock('@/contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({
    toolArgs: tool.args,
    getToolArgs: () => tool.args,
    setToolArgs: tool.set,
    requestTextEditFocus: tool.focus,
  }),
}));

const draftCommit = vi.hoisted(() => vi.fn());
vi.mock('@/contexts/useLayer.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/contexts/useLayer.ts')>();
  return {
    ...real,
    useLayers: () => {
      const layers = real.useLayers();
      return {
        ...layers,
        commitDirtyTool: (...args: Parameters<typeof layers.commitDirtyTool>) => {
          draftCommit();
          return layers.commitDirtyTool(...args);
        },
      };
    },
  };
});

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  files: ReturnType<typeof useFile>;
};
function Harness({ mobile }: { mobile?: boolean }) {
  const [store, dispatch] = useStore();
  const files = useFile();
  useEffect(() => {
    editor = { store, dispatch, files };
  });
  return mobile ? <MobileLayersDrawer isOpen onClose={() => undefined} /> : <LayersTab />;
}

const live = () => editor.store.getCurrentState();

const shape = (id: string, order: number, color: string) =>
  ({
    ...createMockLayer({ id, name: id, order, isBedrock: false, pos: frame }),
    source: {
      kind: 'tool' as const,
      args: { ...defaultSettings.shape, toolName: 'shape' as const, color, rect: frame } as never,
    },
  }) as unknown as Layer;

function open(mobile = false) {
  render(
    createElement(
      FileProvider,
      null,
      createElement(StoreProvider, null, createElement(SaveDialogLiveStoreBridge), createElement(Harness, { mobile }))
    )
  );
  const layers = { a: shape('a', 0, '#ff0000'), b: shape('b', 1, '#0000ff') };
  act(() =>
    editor.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-open-held',
        history: [
          { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'a',
          hasImage: true,
          totalSize: size,
          documentFrame: frame,
          fileName: 'a.png',
        },
      },
    })
  );
}

/** Takes the page for a file whose decode the test holds; the returned call settles it and gives the page back. */
function holdOpen() {
  let settle!: (data: ImageUploadResponse) => void;
  vi.mocked(loadDocumentFile).mockReturnValueOnce(
    new Promise<ImageUploadResponse>((resolve) => {
      settle = resolve;
    })
  );
  let opening!: Promise<OpenClaim | null>;
  act(() => {
    const reservation = editor.files.reserveOpen();
    if (!reservation) throw new Error('the page was not free');
    opening = editor.files.decodeForOpen(new File(['x'], 'next.png'), () => true, reservation);
  });
  return () =>
    act(async () => {
      settle({ fileName: 'next.png', image: document.createElement('img') } as ImageUploadResponse);
      (await opening)?.release('refused');
    });
}

const row = (name: string) => screen.getByText(name, { selector: '[data-testid="layer-name"]' });

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  tool.args = { toolName: 'shape' };
});

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  vi.mocked(loadDocumentFile).mockReset();
  tool.set.mockReset();
  tool.focus.mockReset();
  draftCommit.mockReset();
  vi.restoreAllMocks();
});

describe('a layer chosen in the panel while a file is being opened', () => {
  it('stays unchosen and lends the tool none of its options, then is chosen once the open has ended', async () => {
    open();
    const end = holdOpen();

    fireEvent.click(row('b'));

    expect(live().activeLayerId).toBe('a');
    expect(tool.set).not.toHaveBeenCalled();

    await end();
    fireEvent.click(row('b'));

    expect(live().activeLayerId).toBe('b');
    expect(tool.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ color: '#0000ff' }));
  });

  it('does not commit the text draft on another layer', () => {
    tool.args = { toolName: 'text', rect: frame, editingLayerId: 'a', text: 'draft' };
    open();
    holdOpen();

    fireEvent.click(row('b'));

    expect(live().activeLayerId).toBe('a');
    expect(draftCommit).not.toHaveBeenCalled();
    expect(tool.set).not.toHaveBeenCalled();
  });

  it('does not commit the text draft from the touch drawer', async () => {
    tool.args = { toolName: 'text', rect: frame, editingLayerId: 'a', text: 'draft' };
    open(true);
    const end = holdOpen();
    const choose = () => fireEvent.click(screen.getByRole('button', { name: 'b' }));

    choose();

    expect(draftCommit).not.toHaveBeenCalled();

    await end();
    choose();

    expect(draftCommit).toHaveBeenCalledOnce();
  });
});
