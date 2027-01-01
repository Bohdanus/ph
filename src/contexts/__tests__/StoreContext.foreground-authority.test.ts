import { act, renderHook } from '@testing-library/react';
import { createElement, Fragment, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockOffscreenCanvas } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_RESOLUTION_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import type { BitmapSource } from '../general-types.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { OpenClaim } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import {
  SHELL_ACTION_POLICY,
  StoreProvider,
  useStore,
  type Action,
  type StoreData,
  type StoreDispatch,
} from '../StoreContext.tsx';
import { FileProvider, useFile, type ImageUploadResponse } from '../useFile.tsx';

// Only the decoder port is held. The page scope, FileProvider, bridge and StoreProvider are real.
vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

// Qualification inventory, not a second runtime policy. Shell permission is NOT foreground permission.
// "owner" includes ordinary synchronous commands acquiring their own authority when idle.
// "receipt" requires exact publication/cleanup ownership: a refused publication must still settle its resources.
// "unresolved" denies qualified use until its former semantics and migration are settled.
// No StoreAction is currently classified as pure view; pan/zoom uses the separate setViewState seam.
type BoundaryClass = 'owner' | 'receipt' | 'unresolved';
const qualificationInventory = {
  SET_HAS_IMAGE: 'owner',
  SET_HAS_UNSAVED_CHANGES: 'owner',
  SET_FILE_NAME: 'owner',
  SET_ORIGINAL_IMAGE: 'unresolved',
  SET_SIZE: 'owner',
  SET_TOOL_NAME: 'owner',
  SET_LAYERS: 'owner',
  SET_ACTIVE_LAYER: 'owner',
  ADD_LAYER: 'owner',
  PROMOTE_LAYER_PRESENTATIONS: 'receipt',
  REORDER_LAYERS: 'owner',
  BATCH_UPDATES: 'owner',
  APPLY_SAVE_RECEIPT: 'receipt',
  COMMIT_DOCUMENT_EDIT: 'owner',
  APPLY_HISTORY_REPLAY: 'owner',
  REPLACE_DOCUMENT: 'owner',
  SWITCH_DOCUMENT: 'owner',
  RELEASE_PARKED_DOCUMENT: 'receipt',
  CLOSE_LIVE_DOCUMENT: 'owner',
  PARK_LIVE_DOCUMENT: 'owner',
  SET_DURABLE_STATUS: 'receipt',
  SET_COLOR: 'owner',
  SET_BACKGROUND_COLOR: 'owner',
  SWAP_COLORS: 'owner',
  RESET_COLORS: 'owner',
  SET_SELECTIONS: 'owner',
  ADD_SELECTION: 'owner',
  COMMIT_SELECTION: 'owner',
  UPDATE_SELECTION: 'owner',
  MOVE_SELECTION: 'owner',
  SET_ACTIVE_SELECTION: 'owner',
  START_SELECTION_DRAFT: 'owner',
  CANCEL_SELECTION_DRAFT: 'receipt',
  SET_SELECTION_CLIPBOARD: 'owner',
  MARK_SELECTION_COPIED: 'owner',
  CLEAR_SELECTIONS: 'owner',
  PUBLISH_RUNTIME_PRESENTATION: 'receipt',
  ADOPT_LAYER_BITMAPS: 'receipt',
  SET_DURABLE_PRESENTATION: 'receipt',
  COMMIT_HISTORY_PLAN: 'owner',
} as const satisfies Record<keyof typeof SHELL_ACTION_POLICY, BoundaryClass>;

const size = { width: 8, height: 6 };
const frame = { x: 0, y: 0, ...size };
let serial = 0;

function replaceAction(documentId: string): Action {
  const makeLayer = (id: string, order: number): Layer => ({
    ...createMockLayer({ id, order, pos: frame, name: id, isBedrock: false }),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: frame },
  });
  const layers: LayersRecord = { base: makeLayer('base', 0), target: makeLayer('target', 1) };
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
        {
          id: documentId + '-resolution',
          actionName: SET_DOCUMENT_RESOLUTION_ACTION,
          layerId: 'document',
          args: { resolution: { previous: null, next: 72 } },
        },
      ],
      historyIndex: 1,
      updates: {
        layers,
        activeLayerId: 'base',
        hasImage: true,
        hasUnsavedChanges: false,
        fileName: 'accepted.png',
        totalSize: size,
        documentFrame: frame,
        documentResolution: 72,
      },
    },
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  // Same provider order as EditorApp. No synthetic busy value or disabled UI.
  return createElement(
    FileProvider,
    null,
    createElement(StoreProvider, {
      children: createElement(Fragment, null, createElement(SaveDialogLiveStoreBridge), children),
    })
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, files: useFile() };
}

function mountEditor() {
  const id = 'pe1749-' + ++serial;
  const { result, unmount } = renderHook(useHarness, { wrapper: Wrapper });
  act(() => result.current.dispatch(replaceAction(id)));
  const live = () => result.current.store.getCurrentState();
  expect(live().documentId).toBe(id);
  expect(live().historyIndex).toBe(1);
  expect(live().documentResolution).toBe(72);
  expect(result.current.store.isWorkspaceShell()).toBe(false);
  return { id, result, unmount, live };
}

type Editor = ReturnType<typeof mountEditor>;
type Mutation = {
  send: () => void;
  read: (state: StoreData) => unknown;
  expected: unknown;
  // Receipt-only and over-broad payload controls require the integrator's real authorization API.
  idlePositive?: false;
};

function direct(dispatch: StoreDispatch, action: Action, read: Mutation['read'], expected: unknown): Mutation {
  return { send: () => dispatch(action), read, expected };
}

// Each case has a real, non-noop idle positive control. A stale captured dispatch must not bypass the lower gate.
const cases: Record<string, (editor: Editor) => Mutation> = {
  SET_FILE_NAME: ({ result }) =>
    direct(
      result.current.dispatch,
      { type: 'SET_FILE_NAME', payload: 'foreign.png' },
      (s) => s.fileName,
      'foreign.png'
    ),
  SET_HAS_UNSAVED_CHANGES: ({ result }) =>
    direct(
      result.current.dispatch,
      { type: 'SET_HAS_UNSAVED_CHANGES', payload: true },
      (s) => s.hasUnsavedChanges,
      true
    ),
  SET_SIZE: ({ result }) =>
    direct(result.current.dispatch, { type: 'SET_SIZE', payload: { width: 9, height: 7 } }, (s) => s.totalSize, {
      width: 9,
      height: 7,
    }),
  SET_TOOL_NAME: ({ result, live }) => {
    const tool = live().toolName === 'brush' ? 'reposition' : 'brush';
    return direct(result.current.dispatch, { type: 'SET_TOOL_NAME', payload: tool }, (s) => s.toolName, tool);
  },
  SET_ACTIVE_LAYER: ({ result }) =>
    direct(result.current.dispatch, { type: 'SET_ACTIVE_LAYER', payload: 'target' }, (s) => s.activeLayerId, 'target'),
  'BATCH_UPDATES metadata': ({ result }) =>
    direct(
      result.current.dispatch,
      { type: 'BATCH_UPDATES', payload: { fileName: 'foreign.png' } },
      (s) => s.fileName,
      'foreign.png'
    ),
  'BATCH_UPDATES geometry': ({ result }) => ({
    ...direct(
      result.current.dispatch,
      { type: 'BATCH_UPDATES', payload: { totalSize: { width: 9, height: 7 } } },
      (s) => s.totalSize,
      { width: 9, height: 7 }
    ),
    idlePositive: false,
  }),
  COMMIT_DOCUMENT_EDIT: ({ result, live, id }) =>
    direct(
      result.current.dispatch,
      {
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { documentResolution: 144 },
          historyItem: {
            id: id + '-foreign-resolution',
            actionName: SET_DOCUMENT_RESOLUTION_ACTION,
            layerId: 'document',
            args: { resolution: { previous: live().documentResolution, next: 144 } },
          },
        },
      },
      (s) => [s.documentResolution, s.historyIndex, s.history.at(-1)?.id],
      [144, 2, id + '-foreign-resolution']
    ),
  APPLY_HISTORY_REPLAY: ({ result, live }) =>
    direct(
      result.current.dispatch,
      {
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: { documentResolution: null },
          timeline: { entries: live().history, cursor: 0, branchRevision: live().branchRevision },
        },
      },
      (s) => [s.documentResolution, s.historyIndex],
      [null, 0]
    ),
  REPLACE_DOCUMENT: ({ result, id }) =>
    direct(result.current.dispatch, replaceAction(id + '-foreign'), (s) => s.documentId, id + '-foreign'),
  START_SELECTION_DRAFT: ({ result }) =>
    direct(
      result.current.dispatch,
      { type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'freehand-lasso' } },
      (s) => s.selectionDraft.status,
      'draft'
    ),
  PUBLISH_RUNTIME_PRESENTATION: ({ result, live }) => {
    const publish = result.current.store.publishRuntimePresentation;
    const tmpCanvas = createMockOffscreenCanvas(8, 6) as unknown as BitmapSource;
    const layers = { ...live().layers, target: { ...live().layers.target, tmpCanvas } };
    return {
      send: () => publish(layers),
      read: (s) => s.layers.target.tmpCanvas,
      expected: tmpCanvas,
      idlePositive: false,
    };
  },
};

function holdOpen(editor: Editor) {
  let settle!: (data: ImageUploadResponse) => void;
  const pending = new Promise<ImageUploadResponse>((resolve) => {
    settle = resolve;
  });
  vi.mocked(loadDocumentFile).mockReturnValueOnce(pending);
  const aFile = new File(['a'], 'held.png');
  const data = { fileName: aFile.name, image: document.createElement('img') };
  let opening!: Promise<OpenClaim | null>;
  act(() => {
    const files = editor.result.current.files;
    const reservation = files.reserveOpen();
    if (!reservation) throw new Error('test could not acquire initial Open');
    opening = files.decodeForOpen(aFile, () => true, reservation);
  });
  let claim: OpenClaim | null = null;
  let decoded = false;
  const decode = async () => {
    if (!decoded) {
      await act(async () => {
        settle(data);
        claim = await opening;
      });
      decoded = true;
    }
    return claim;
  };
  const drain = async () => {
    const result = await decode();
    act(() => result?.release('refused'));
  };
  return { aFile, data, decode, drain };
}

afterEach(() => {
  vi.mocked(loadDocumentFile).mockReset();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('Store foreground authority qualification (PEWORK-1749)', () => {
  it('classifies every public and internal Store action independently of shell permission', () => {
    expect(Object.keys(qualificationInventory).sort()).toEqual(Object.keys(SHELL_ACTION_POLICY).sort());
    expect(qualificationInventory.SET_TOOL_NAME).toBe('owner');
    expect(qualificationInventory.ADOPT_LAYER_BITMAPS).toBe('receipt');
    expect(qualificationInventory.BATCH_UPDATES).toBe('owner');
    expect(qualificationInventory.APPLY_SAVE_RECEIPT).toBe('receipt');
  });

  // Control: these are valid mutations against a live document, not trivially refused/no-op actions.
  // If the integrator requires an explicit idle capability, migrate the positive controls to that real command API.
  // Do not weaken the unowned, direct negative controls below or admit broad geometry/receipt-only mutations just for a test.
  const idleCases = Object.keys(cases).filter(
    (name) => name !== 'BATCH_UPDATES geometry' && name !== 'PUBLISH_RUNTIME_PRESENTATION'
  );
  it.each(idleCases)('allows fresh %s when no foreign operation holds authority', (name) => {
    const editor = mountEditor();
    try {
      const mutation = cases[name](editor);
      expect(mutation.read(editor.live())).not.toEqual(mutation.expected);
      act(mutation.send);
      expect(mutation.read(editor.live())).toEqual(mutation.expected);
    } finally {
      editor.unmount();
    }
  });

  const phases = ['decoder pending', 'publication claimed'] as const;
  const schedules = Object.keys(cases).flatMap((name) => phases.map((phase) => ({ name, phase })));

  it.each(schedules)('refuses direct $name while independent Open is $phase', async ({ name, phase }) => {
    const editor = mountEditor();
    const mutation = cases[name](editor);
    const before = editor.live();
    const held = holdOpen(editor);
    const registry = getAssetRegistry();
    const begin = vi.spyOn(registry, 'beginDocumentAssetTransaction');
    const dispose = vi.spyOn(registry, 'disposeDocument');
    try {
      expect(mutation.read(before)).not.toEqual(mutation.expected);
      expect(loadDocumentFile).toHaveBeenCalledExactlyOnceWith(held.aFile, { isWanted: expect.any(Function) });
      // The actual page authority, not a mock busy flag, holds A.
      expect(openPhysicalScope().observe().decoding).toContain(held.aFile.name);
      if (phase === 'publication claimed') {
        const claim = await held.decode();
        expect(claim?.data).toBe(held.data);
        expect(claim?.isLive()).toBe(true);
      }

      let foreign: OpenClaim | null | undefined;
      // A broken overlap must still return its synthetic output, so the test can dispose it before failing.
      vi.mocked(loadDocumentFile).mockResolvedValueOnce({
        fileName: 'other.png',
        image: document.createElement('img'),
      });
      await act(async () => {
        foreign = await editor.result.current.files.decodeForOpen(new File(['b'], 'other.png'), () => true);
        foreign?.release('refused');
      });
      expect(foreign).toBeNull();
      expect(loadDocumentFile).toHaveBeenCalledTimes(1);

      // Deliberately bypass menus, keyboard and disabled controls: exercise the actual authoritative Store API.
      act(mutation.send);
      expect(editor.live()).toBe(before);
      expect(begin).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      expect(openPhysicalScope().observe().decoding).toContain(held.aFile.name);

      const claim = await held.decode();
      expect(claim?.isLive()).toBe(true);
      await held.drain();
      expect(openPhysicalScope().observe().decoding.length).toBe(0);
      // A new call, not automatic replay. Only ordinary idle commands are given this positive control.
      if (mutation.idlePositive !== false) {
        act(mutation.send);
        expect(mutation.read(editor.live())).toEqual(mutation.expected);
      }
    } finally {
      await held.drain();
      editor.unmount();
    }
  });

  it('keeps the harmless view transform responsive during a held producer', async () => {
    const editor = mountEditor();
    const before = editor.live();
    const held = holdOpen(editor);
    try {
      const panX = editor.result.current.store.viewState.panX + 17;
      act(() => editor.result.current.store.setViewState({ panX }));
      expect(editor.result.current.store.viewState.panX).toBe(panX);
      expect(editor.live()).toBe(before);
      expect(openPhysicalScope().observe().decoding).toContain(held.aFile.name);
    } finally {
      await held.drain();
      editor.unmount();
    }
  });
});
