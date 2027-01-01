import { act, renderHook } from '@testing-library/react';
import { createElement, Fragment, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { StaleOwnerError } from '../foreground-authority.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { OpenClaim } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import {
  FOREGROUND_ACTION_POLICY,
  SHELL_ACTION_POLICY,
  StoreProvider,
  useStore,
  type Action,
  type StoreData,
} from '../StoreContext.tsx';
import { FileProvider, useFile, type ImageUploadResponse } from '../useFile.tsx';

/**
 * The Store's foreground gate through the real providers (PEWORK-1749): FileProvider's Open lane, the page scope, the live-store
 * bridge and StoreProvider are real, and only the decoder port is held. PR197's fixture shows that direct writes are refused while
 * a decode holds the page; this file pins the other half of the contract: the decoding command's own publication is admitted, a
 * forged, ended or expired delegation is not, the kinds that must settle or belong to no document still go through, and a hold
 * that has not begun to decode does not gate.
 */

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 8, height: 6 };
const frame = { x: 0, y: 0, ...size };
let serial = 0;

function openAction(documentId: string): Action {
  const layer: Layer = {
    ...createMockLayer({ id: 'base', order: 0, pos: frame, name: 'base', isBedrock: false }),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: frame },
  };
  const layers: LayersRecord = { base: layer };
  return {
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId,
      history: [
        {
          id: documentId + '-baseline',
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: 'base',
          documentSource: { layers, size, frame },
        },
      ],
      historyIndex: 0,
      updates: {
        layers,
        activeLayerId: 'base',
        hasImage: true,
        hasUnsavedChanges: false,
        fileName: 'accepted.png',
        totalSize: size,
        documentFrame: frame,
      },
    },
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return createElement(
    FileProvider,
    null,
    createElement(StoreProvider, {
      children: createElement(Fragment, null, createElement(SaveDialogLiveStoreBridge), children),
    })
  );
}

function mountEditor() {
  const mounted = renderHook(() => ({ store: useStore()[0], dispatch: useStore()[1], files: useFile() }), {
    wrapper: Wrapper,
  });
  act(() => mounted.result.current.dispatch(openAction('gate-' + ++serial)));
  return { ...mounted, live: (): StoreData => mounted.result.current.store.getCurrentState() };
}
type Editor = ReturnType<typeof mountEditor>;

/** Takes the custody for a file whose decode the test settles; `claim()` settles it and returns the claim. */
function startDecode(editor: Editor, name: string) {
  let settle!: (data: ImageUploadResponse) => void;
  vi.mocked(loadDocumentFile).mockReturnValueOnce(
    new Promise<ImageUploadResponse>((resolve) => {
      settle = resolve;
    })
  );
  const data = { fileName: name, image: document.createElement('img') } as ImageUploadResponse;
  let opening!: Promise<OpenClaim | null>;
  act(() => {
    const files = editor.result.current.files;
    const reservation = files.reserveOpen();
    if (!reservation) throw new Error('the custody was not free');
    opening = files.decodeForOpen(new File(['x'], name), () => true, reservation);
  });
  let claim: OpenClaim | null = null;
  return {
    claim: async () => {
      await act(async () => {
        settle(data);
        claim = await opening;
      });
      return claim as OpenClaim | null;
    },
    end: async () => {
      const held =
        claim ??
        (await (async () => {
          await act(async () => {
            settle(data);
            claim = await opening;
          });
          return claim as OpenClaim | null;
        })());
      act(() => held?.release('refused'));
    },
  };
}

afterEach(() => {
  vi.mocked(loadDocumentFile).mockReset();
  vi.restoreAllMocks();
});

const rename = (name: string): Action => ({ type: 'SET_FILE_NAME', payload: name });

describe('the policy table', () => {
  it('decides every action kind, exactly the kinds the shell policy knows', () => {
    expect(Object.keys(FOREGROUND_ACTION_POLICY).sort()).toEqual(Object.keys(SHELL_ACTION_POLICY).sort());
  });

  it('lets only the kinds that settle, or that no document owns, through while a decode holds the page', () => {
    const settle = Object.entries(FOREGROUND_ACTION_POLICY)
      .filter(([, policy]) => policy === 'settle')
      .map(([kind]) => kind)
      .sort();
    expect(settle).toEqual([
      'ADOPT_LAYER_BITMAPS',
      'APPLY_SAVE_RECEIPT',
      'CANCEL_SELECTION_DRAFT',
      'PROMOTE_LAYER_PRESENTATIONS',
      'RELEASE_PARKED_DOCUMENT',
      'RESET_COLORS',
      'SET_BACKGROUND_COLOR',
      'SET_COLOR',
      'SET_DURABLE_PRESENTATION',
      'SET_DURABLE_STATUS',
      'SET_SELECTION_CLIPBOARD',
      'SWAP_COLORS',
    ]);
  });
});

describe('the decoding command publishes through its own claim', () => {
  it('is admitted inside the claim’s owner scope, and refused the moment that scope returns', async () => {
    const editor = mountEditor();
    const decode = startDecode(editor, 'held.png');
    try {
      const claim = (await decode.claim())!;
      expect(openPhysicalScope().observe().decoding).toContain('held.png');

      act(() => editor.result.current.dispatch(rename('outside.png')));
      expect(editor.live().fileName).toBe('accepted.png');

      act(() => claim.runAsOwner(() => editor.result.current.dispatch(rename('published.png'))));
      expect(editor.live().fileName).toBe('published.png');

      act(() => editor.result.current.dispatch(rename('after.png')));
      expect(editor.live().fileName).toBe('published.png');
    } finally {
      await decode.end();
      editor.unmount();
    }
  });

  it('is not admitted by a forged delegation, whatever token it names', async () => {
    const editor = mountEditor();
    const decode = startDecode(editor, 'held.png');
    try {
      await decode.claim();
      act(() =>
        openPhysicalScope().delegate(
          Symbol('held.png'),
          () => true,
          () => editor.result.current.dispatch(rename('forged.png'))
        )
      );
      expect(editor.live().fileName).toBe('accepted.png');
    } finally {
      await decode.end();
      editor.unmount();
    }
  });

  it('is not admitted by a claim whose custody has ended while another command decodes', async () => {
    const editor = mountEditor();
    const first = startDecode(editor, 'first.png');
    const stale = (await first.claim())!;
    await first.end();
    const second = startDecode(editor, 'second.png');
    try {
      expect(openPhysicalScope().observe().decoding).toEqual(['second.png']);
      const publish = vi.fn(() => editor.result.current.dispatch(rename('stale.png')));
      expect(() => act(() => stale.runAsOwner(publish))).toThrow(StaleOwnerError);
      expect(publish).not.toHaveBeenCalled();
      expect(editor.live().fileName).toBe('accepted.png');
    } finally {
      await second.end();
      editor.unmount();
    }
  });

  it('admits writes again once the decode has ended', async () => {
    const editor = mountEditor();
    const decode = startDecode(editor, 'held.png');
    await decode.end();
    expect(openPhysicalScope().observe().decoding.length).toBe(0);
    act(() => editor.result.current.dispatch(rename('idle.png')));
    expect(editor.live().fileName).toBe('idle.png');
    editor.unmount();
  });
});

describe('what the gate does not refuse', () => {
  it('lets the colours and the selection clipboard through while a decode holds the page', async () => {
    const editor = mountEditor();
    const decode = startDecode(editor, 'held.png');
    try {
      const { dispatch } = editor.result.current;
      act(() => dispatch({ type: 'SET_COLOR', payload: '#112233' }));
      act(() => dispatch({ type: 'SET_BACKGROUND_COLOR', payload: '#445566' }));
      expect([editor.live().color, editor.live().backgroundColor]).toEqual(['#112233', '#445566']);
      act(() => dispatch({ type: 'SWAP_COLORS' }));
      expect([editor.live().color, editor.live().backgroundColor]).toEqual(['#445566', '#112233']);
      act(() => dispatch({ type: 'RESET_COLORS' }));
      expect([editor.live().color, editor.live().backgroundColor]).toEqual(['#000000', '#ffffff']);
      act(() => dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: null }));
      act(() => dispatch({ type: 'CANCEL_SELECTION_DRAFT' }));
      expect(editor.live().fileName).toBe('accepted.png');
    } finally {
      await decode.end();
      editor.unmount();
    }
  });

  it('refuses an independent write from the reservation, before any decode, and takes it again once the hold is given back', () => {
    const editor = mountEditor();
    const before = editor.live().fileName;
    const hold = editor.result.current.files.reserveOpen()!;
    try {
      expect(openPhysicalScope().observe().reserved).toBe(1);
      expect(openPhysicalScope().observe().decoding.length).toBe(0);
      act(() => editor.result.current.dispatch(rename('while-asking.png')));
      expect(editor.live().fileName).toBe(before);
    } finally {
      hold.release();
    }
    act(() => editor.result.current.dispatch(rename('after-asking.png')));
    expect(editor.live().fileName).toBe('after-asking.png');
    editor.unmount();
  });
});
