// PEWORK-1875: a crop drawn and not applied lives only in the tool's args. The workspace's transition guard asks about
// pending Text and a pending selection, not this, so switching, adding or closing a photo succeeds and the next photo's
// settings replace the frame. The `it.fails` cases pin that; drop `.fails` once those are refused. The last case pins the
// call WorkspaceCarousel's pressure close makes after naming the crop it loses: a guard alone turns it into `busy`. If
// the fix drops the frame in the carousel first, move that case there.
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { hasPendingCrop } from '../../util/typeGuards.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(),
}));

const size = { width: 40, height: 30 };
const frame = documentFrameFromSize(size);
const RECT = { x1: 1, y1: 2, x2: 20, y2: 24 };

function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layer = createMockLayer({ id: 'base', name: id, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } });
  const layers = { base: layer };
  return {
    documentId: id,
    history: [
      { id: `open-${id}`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'base', documentSource: { layers, size, frame } },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName: id, hasImage: true },
  };
}

function mount() {
  return renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, tool: useCurrentTool(), owner: useEditorWorkspace() };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreProvider>
          <WorkspaceProvider>
            <CurrentToolProvider>{children}</CurrentToolProvider>
          </WorkspaceProvider>
        </StoreProvider>
      ),
    }
  );
}

let editor: ReturnType<typeof mount>['result'];
let aId: string;
let bId: string;

const api = () => editor.current;
const activeId = () => api().owner.workspace.getSnapshot().activeId;
const sessions = () => api().owner.workspace.getSnapshot().sessions.length;
const draft = () => (api().tool.toolArgs as { rect?: unknown }).rect;
const history = () => api().store.getCurrentState().history.length;

/** Two photographs, A active, the Crop tool picked. */
beforeEach(async () => {
  editor = mount().result;
  act(() => api().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
  aId = activeId()!;
  act(() => void api().owner.addPhoto({ label: 'b', payload: payload('b') }));
  bId = activeId()!;
  await act(async () => {
    await api().owner.workspace.switchTo(aId);
  });
  act(() => api().dispatch({ type: 'SET_TOOL_NAME', payload: 'crop' }));
  expect([activeId(), sessions()]).toEqual([aId, 2]);
});

afterEach(() => {
  cleanup();
  setExportMemoryPolicy(null);
});

async function switchToB() {
  let outcome!: Awaited<ReturnType<ReturnType<typeof api>['owner']['workspace']['switchTo']>>;
  await act(async () => {
    outcome = await api().owner.workspace.switchTo(bId);
  });
  return outcome;
}

describe('leaving a photo with no crop drawn', () => {
  it('switches', async () => {
    expect(await switchToB()).toEqual(expect.objectContaining({ ok: true }));
    expect(activeId()).toBe(bId);
  });
});

describe('leaving a photo with a crop drawn and not applied', () => {
  // A hook that throws also satisfies `it.fails`; the ordinary cases below share this one.
  beforeEach(() => {
    const entries = history();
    act(() => api().tool.setToolArgs({ toolName: 'crop', rect: RECT, preRatioRect: null, aspectRatio: null }));
    expect([hasPendingCrop(api().store.currentArgs.current), draft(), history()]).toEqual([true, RECT, entries]);
  });

  it.fails('refuses to switch, and keeps the frame', async () => {
    expect(await switchToB()).toEqual(expect.objectContaining({ ok: false }));
    expect([activeId(), draft()]).toEqual([aId, RECT]);
  });

  it.fails('refuses to add a photo', () => {
    act(() => void api().owner.addPhoto({ label: 'c', payload: payload('c') }));
    expect([sessions(), activeId(), draft()]).toEqual([2, aId, RECT]);
  });

  it.fails('refuses a plain close, which names no loss', async () => {
    await act(async () => {
      await api().owner.closePhoto(aId, async () => 'discard');
    });
    expect([sessions(), activeId(), draft()]).toEqual([2, aId, RECT]);
  });

  it('switches once the frame has been cancelled', async () => {
    act(() => api().tool.setToolArgs({ toolName: 'crop', rect: null, preRatioRect: null, aspectRatio: null }));
    expect(await switchToB()).toEqual(expect.objectContaining({ ok: true }));
    expect(activeId()).toBe(bId);
  });

  it('still closes through the close that names the crop it loses', () => {
    // That close exists only where the workspace accounts memory.
    const ledger = new WorkspaceMemoryLedger(1_000_000_000);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    let outcome!: ReturnType<ReturnType<typeof api>['owner']['closeActiveWithoutNeighbor']>;
    act(() => {
      outcome = api().owner.closeActiveWithoutNeighbor(aId);
    });
    expect(outcome).toEqual(expect.objectContaining({ ok: true }));
    expect(sessions()).toBe(1);
  });
});
