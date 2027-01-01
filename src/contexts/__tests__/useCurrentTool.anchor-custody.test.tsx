// PEWORK-1502: sampling anchors are parked only for photos the workspace still holds.
// REAL: StoreProvider, WorkspaceProvider, CurrentToolProvider. The parked map is observed where the provider hands it over.
import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { defaultSettings, lastSavedSettings } from '../../tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { ParkedSamplingAnchors } from '../sampling-anchors.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

const seen = vi.hoisted(() => ({ parked: null as ParkedSamplingAnchors | null }));
vi.mock('../sampling-anchors.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sampling-anchors.ts')>();
  return {
    ...actual,
    moveSamplingAnchors: (parked: ParkedSamplingAnchors, outgoing: string, incoming: string) => {
      seen.parked = parked;
      actual.moveSamplingAnchors(parked, outgoing, incoming);
    },
  };
});
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);

function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const make = (): Record<string, Layer> => ({
    base: createMockLayer({
      id: 'base',
      name: id,
      isBedrock: true,
      pos: { x: 0, y: 0, ...size },
      source: { kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true },
    }),
  });
  return {
    documentId: id,
    history: [
      {
        id: `open-${id}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers: make(), size, frame },
      },
    ],
    updates: {
      layers: make(),
      totalSize: size,
      documentFrame: frame,
      fileName: id,
      hasImage: true,
      activeLayerId: 'base',
    },
  };
}

const source = (x: number) => ({ x, y: x });
const liveSource = () => (lastSavedSettings['clone-stamp'] as { source: unknown }).source;
/** As an Alt-click leaves the session settings. */
const sample = (x: number) => {
  Object.assign(lastSavedSettings['clone-stamp'], { source: source(x), alignedOffset: null });
};
const parkedDocuments = () => [...(seen.parked?.keys() ?? [])].map((key) => key.split('|')[0]).sort();

function setup() {
  const { result } = renderHook(
    () => {
      const [, dispatch] = useStore();
      return { dispatch, owner: useEditorWorkspace() };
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
  const open = (id: string) => act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(id) }));
  const add = (id: string) =>
    act(() => expect(result.current.owner.addPhoto({ label: id, payload: payload(id) }).ok).toBe(true));
  const sessions = () => result.current.owner.workspace.getSnapshot().sessions;
  const sessionOf = (documentId: string) => sessions().find((session) => session.data.documentId === documentId)!.id;
  const switchTo = (documentId: string) =>
    act(async () => expect(await result.current.owner.workspace.switchTo(sessionOf(documentId))).toEqual({ ok: true }));
  const close = (documentId: string) =>
    act(async () =>
      expect((await result.current.owner.closePhoto(sessionOf(documentId), async () => 'discard')).ok).toBe(true)
    );
  open('a');
  return { open, add, switchTo, close };
}

beforeEach(() => {
  seen.parked = null;
  for (const tool of ['clone-stamp', 'healing-brush'] as const) {
    Object.assign(lastSavedSettings[tool], defaultSettings[tool], { source: null, alignedOffset: null });
  }
});

describe('sampling anchor custody', () => {
  it('restores each open photo and forgets a closed one', async () => {
    const env = setup();
    sample(2);
    env.add('b');
    expect(liveSource()).toBeNull();
    sample(11);

    await env.switchTo('a');
    expect(liveSource()).toEqual(source(2));
    expect(parkedDocuments()).toEqual(['b']);
    await env.switchTo('b');
    expect(liveSource()).toEqual(source(11));
    await env.switchTo('a');

    await env.close('b');
    expect(parkedDocuments()).toEqual([]);
    expect(liveSource()).toEqual(source(2));
  });

  it('keeps nothing for documents that New or Open replaced, however many there were', () => {
    const env = setup();
    for (let index = 0; index < 20; index += 1) {
      sample(index);
      env.open(`replacement-${index}`);
      expect(liveSource()).toBeNull();
    }
    expect(parkedDocuments()).toEqual([]);
  });

  it('keeps a parked photo through a replacement of the active one', async () => {
    const env = setup();
    sample(2);
    env.add('b');
    sample(11);

    env.open('c');

    expect(parkedDocuments()).toEqual(['a']);
    await env.switchTo('a');
    expect(liveSource()).toEqual(source(2));
  });
});
