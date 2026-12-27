import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type PublicAction, type StoreData } from '../StoreContext.tsx';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 4, height: 3 };
const frame = documentFrameFromSize(size);

function documentPayload(): Extract<PublicAction, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const pos = { x: 0, y: 0, ...size };
  const makeBitmap = () => ({ ...size, close: vi.fn() }) as unknown as ImageBitmap;
  const layers = {
    base: createMockLayer({ id: 'base', pos, bitmap: makeBitmap() }),
    top: createMockLayer({ id: 'top', order: 1, pos, bitmap: makeBitmap() }),
  };
  return {
    documentId: 'foreground-target',
    historyIndex: 1,
    history: [
      {
        id: 'opened',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers: { ...layers, top: { ...layers.top, opacity: 0.5 } }, size, frame },
      },
      { id: 'accepted', actionName: SET_LAYER_OPACITY_ACTION, layerId: 'top', args: { opacity: 1 } },
      { id: 'redo', actionName: SET_LAYER_OPACITY_ACTION, layerId: 'top', args: { opacity: 0.25 } },
    ],
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      activeLayerId: 'top',
      fileName: 'accepted.png',
      hasImage: true,
      hasUnsavedChanges: true,
    },
  };
}

function mountEditor() {
  let files!: FileContextType;
  let editor!: ReturnType<typeof useStore>;
  function Probe() {
    files = useFile();
    editor = useStore();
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
  act(() => editor[1]({ type: 'REPLACE_DOCUMENT', payload: documentPayload() }));
  return {
    files: () => files,
    current: () => editor[0].getCurrentState(),
    dispatch: (action: PublicAction) => editor[1](action),
  };
}

type Editor = ReturnType<typeof mountEditor>;
async function duringOpen(editor: Editor, run: () => void) {
  let failDecode!: (reason: Error) => void;
  vi.mocked(loadDocumentFile).mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        failDecode = reject;
      })
  );
  let pending!: ReturnType<FileContextType['decodeForOpen']>;
  const file = new File(['held'], 'held.png', { type: 'image/png' });
  act(() => {
    pending = editor.files().decodeForOpen(file, () => true);
  });
  await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledTimes(1));
  expect(loadDocumentFile).toHaveBeenCalledWith(file, expect.anything());
  const fault = new Error('fixture ends held decode');
  try {
    run();
  } finally {
    await act(async () => {
      failDecode(fault);
      await expect(pending).rejects.toBe(fault);
    });
  }
}

function openSlotIsFree(editor: Editor) {
  let free = false;
  act(() => {
    const next = editor.files().reserveOpen();
    free = next !== null;
    next?.release();
  });
  return free;
}

const commands = {
  SET_FILE_NAME: () => ({ type: 'SET_FILE_NAME', payload: 'foreign.png' }),
  SET_HAS_UNSAVED_CHANGES: () => ({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }),
  SET_SIZE: () => ({ type: 'SET_SIZE', payload: { width: 9, height: 7 } }),
  SET_TOOL_NAME: () => ({ type: 'SET_TOOL_NAME', payload: 'draw' }),
  SET_ACTIVE_LAYER: () => ({ type: 'SET_ACTIVE_LAYER', payload: 'base' }),
  BATCH_UPDATES: () => ({
    type: 'BATCH_UPDATES',
    payload: { fileName: 'mixed.png', totalSize: { width: 9, height: 7 } },
  }),
  COMMIT_DOCUMENT_EDIT: (state: StoreData) => ({
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { layers: { ...state.layers, top: { ...state.layers.top!, opacity: 0.75 } } },
      historyItem: { id: 'foreign', actionName: SET_LAYER_OPACITY_ACTION, layerId: 'top', args: { opacity: 0.75 } },
    },
  }),
  APPLY_HISTORY_REPLAY: (state: StoreData) => ({
    type: 'APPLY_HISTORY_REPLAY',
    payload: {
      updates: { layers: { ...state.layers, top: { ...state.layers.top!, opacity: 0.5 } } },
      timeline: { entries: state.history, cursor: 0, branchRevision: state.branchRevision },
    },
  }),
  REPLACE_DOCUMENT: () => ({
    type: 'REPLACE_DOCUMENT',
    payload: { ...documentPayload(), documentId: 'independent-document' },
  }),
} satisfies Partial<Record<PublicAction['type'], (state: StoreData) => PublicAction>>;

afterEach(() => {
  vi.mocked(loadDocumentFile).mockReset();
  vi.restoreAllMocks();
});

it('holds real Open admission until the decoder settles', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const editor = mountEditor();
  const accepted = editor.current();
  expect(accepted.historyIndex).toBe(1);
  expect(accepted.history[2]?.id).toBe('redo');
  await duringOpen(editor, () => {
    expect(openSlotIsFree(editor)).toBe(false);
  });
  expect(openSlotIsFree(editor)).toBe(true);
  expect(editor.current()).toBe(accepted);
});

for (const [type, makeAction] of Object.entries(commands)) {
  it.fails(`blocks direct ${type} during a held Open`, async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const editor = mountEditor();
    const accepted = editor.current();
    const independent = makeAction(accepted);
    expect(accepted.historyIndex).toBe(1);
    expect(accepted.history[2]?.id).toBe('redo');
    expect(accepted.hasUnsavedChanges).toBe(true);

    let observed: StoreData | undefined;
    await duringOpen(editor, () => {
      expect(openSlotIsFree(editor)).toBe(false);
      // The public Store dispatcher is callable without a keyboard, menu, or enabled control.
      act(() => editor.dispatch(independent));
      observed = editor.current();
      expect(openSlotIsFree(editor)).toBe(false);
    });
    expect(openSlotIsFree(editor)).toBe(true);
    expect(observed, independent.type).toBe(accepted);
  });
}
