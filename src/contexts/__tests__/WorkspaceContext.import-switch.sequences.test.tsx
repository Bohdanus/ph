/**
 * PEWORK-1445, beyond WorkspaceContext.import-switch.test.tsx: more than one pending import, a single-image import, a switch
 * to the photo that is already active, a switch to a photo that does not exist, a second switch back before the decode ends,
 * the discard question, and an unmount while an import decodes.
 *
 * REAL: StoreProvider, WorkspaceProvider and useApp. REPLACED: the raster decode, which the test releases, and canvas surface staging.
 */
import { useLayoutEffect } from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

vi.mock('../../util/document-surfaces.ts', () => ({
  prepareDocumentSurfaces: () => ({ commit: () => {}, cancel: () => {} }),
}));

afterEach(() => vi.unstubAllGlobals());

const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

const layer = (source: Layer['source']): Layer => ({
  id: 'L',
  name: 'L',
  isBedrock: true,
  bitmap: null,
  tmpCanvas: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 1,
  pos: frame,
  presentationBounds: null,
  operations: [],
  source,
});

const photo = (documentId: string, hasUnsavedChanges: boolean): Payload => ({
  documentId,
  history: [
    {
      id: `open-${documentId}`,
      layerId: 'L',
      actionName: OPEN_DOCUMENT_ACTION,
      documentSource: {
        layers: { L: layer({ kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true }) },
        size,
        frame,
      },
    },
  ],
  historyIndex: 0,
  updates: {
    hasImage: true,
    hasUnsavedChanges,
    fileName: `${documentId}.png`,
    totalSize: size,
    documentFrame: frame,
    layers: { L: layer({ kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true }) },
    activeLayerId: 'L',
  },
});

/** A decoded PSD whose one raster layer still has to be copied, which is where the import waits. */
const psd = (fileName = 'incoming.psd') => ({
  fileName,
  document: {
    size,
    layers: { L: layer({ kind: 'image', bitmap: document.createElement('canvas'), size, isBedrock: true }) },
    warnings: [] as string[],
  },
});

/** A decoded single image whose raster still has to be copied. */
const single = (fileName = 'single.png') => ({ fileName, image: new Image(size.width, size.height) });

function mount() {
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, app: useApp(), owner: useEditorWorkspace() };
  }
  let api!: ReturnType<typeof useProbe>;
  function Probe() {
    const probe = useProbe();
    useLayoutEffect(() => {
      api = probe;
    });
    return <canvas ref={probe.store.canvasRef} />;
  }
  const rendered = render(
    <StoreProvider>
      <WorkspaceProvider>
        <Probe />
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => api.dispatch({ type: 'REPLACE_DOCUMENT', payload: photo('a', true) }));
  act(() => {
    expect(api.owner.addPhoto({ label: 'b.png', payload: photo('b', false) }).ok).toBe(true);
  });
  return {
    rendered,
    api: () => api,
    live: () => api.store.getCurrentState(),
    switchTo: async (documentId: string) => {
      const id = api.owner.workspace.getSnapshot().sessions.find((s) => s.data.documentId === documentId)!.id;
      let outcome: unknown;
      await act(async () => {
        outcome = await api.owner.workspace.switchTo(id);
      });
      return outcome as { ok: boolean; reason?: string };
    },
  };
}

function holdDecode() {
  const waiting: Array<() => void> = [];
  const made: Array<{ width: number; height: number; close: ReturnType<typeof vi.fn> }> = [];
  let hold = true;
  vi.stubGlobal('createImageBitmap', () => {
    const next = { width: size.width, height: size.height, close: vi.fn() };
    made.push(next);
    if (!hold) return Promise.resolve(next);
    return new Promise((resolve) => {
      waiting.push(() => resolve(next));
    });
  });
  return {
    made,
    release: async () => {
      hold = false;
      await act(async () => waiting.splice(0).forEach((resolve) => resolve()));
    },
  };
}

const closedOnce = (decode: ReturnType<typeof holdDecode>) =>
  decode.made.forEach((raster) => expect(raster.close).toHaveBeenCalledTimes(1));

describe('imports that are decoding when the user switches photos', () => {
  it('keeps the first of two different pending imports and refuses Switch until settlement', async () => {
    const env = mount();
    const before = env.live();
    const decode = holdDecode();
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = env.api().app.setImageFromUpload(psd());
      second = env.api().app.setImageFromUpload(single());
    });
    try {
      expect(await second).toBe(false);
      expect(decode.made).toHaveLength(1);
      expect(await env.switchTo('a')).toMatchObject({ ok: false, reason: 'busy' });
      expect(env.live().documentId).toBe('b');
      expect(env.live().layers).toBe(before.layers);
    } finally {
      await decode.release();
    }
    expect(await first).toBe(true);
    expect(env.live().fileName).toBe('incoming.psd');
    expect(decode.made).toHaveLength(1);
    expect(decode.made[0]!.close).not.toHaveBeenCalled();
    expect(await env.switchTo('a')).toMatchObject({ ok: true });
    expect(env.live().documentId).toBe('a');
    expect(env.live().hasUnsavedChanges).toBe(true);
  });

  it('refuses Switch while a valid single-image import is held, then admits a fresh Switch', async () => {
    const env = mount();
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(single());
    });
    try {
      expect(decode.made).toHaveLength(1);
      expect(await env.switchTo('a')).toMatchObject({ ok: false, reason: 'busy' });
      expect(env.live().documentId).toBe('b');
    } finally {
      await decode.release();
    }
    expect(await opened).toBe(true);
    expect(env.live().fileName).toBe('single.png');
    expect(decode.made).toHaveLength(1);
    expect(decode.made[0]!.close).not.toHaveBeenCalled();
    expect(await env.switchTo('a')).toMatchObject({ ok: true });
    expect(env.live().documentId).toBe('a');
    expect(env.live().hasUnsavedChanges).toBe(true);
  });

  it('never publishes a caller-cancelled import before or after a fresh round-trip Switch', async () => {
    const env = mount();
    const before = env.live();
    const decode = holdDecode();
    let wanted = true;
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd(), { callerIsLive: () => wanted });
    });
    try {
      expect(decode.made).toHaveLength(1);
      expect(await env.switchTo('a')).toMatchObject({ ok: false, reason: 'busy' });
      wanted = false;
      expect(await env.switchTo('a')).toMatchObject({ ok: false, reason: 'busy' });
      expect(env.live().documentId).toBe('b');
    } finally {
      await decode.release();
    }
    expect(await opened).toBe(false);
    expect(env.live().layers).toBe(before.layers);
    closedOnce(decode);
    expect(await env.switchTo('a')).toMatchObject({ ok: true });
    expect(await env.switchTo('b')).toMatchObject({ ok: true });
    expect(env.live().documentId).toBe('b');
    expect(env.live().fileName).toBe('b.png');
  });

  it('refuses Switch while a held import still owns the discard renewal and preserves B on decline', async () => {
    const env = mount();
    const before = env.live();
    const decode = holdDecode();
    const renew = vi.fn(async () => false);
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd(), { approval: { isCurrent: () => false, renew } });
    });
    try {
      expect(decode.made).toHaveLength(1);
      expect(await env.switchTo('a')).toMatchObject({ ok: false, reason: 'busy' });
      expect(env.live().documentId).toBe('b');
      expect(renew).not.toHaveBeenCalled();
    } finally {
      await decode.release();
    }
    expect(await opened).toBe(false);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(env.live().documentId).toBe('b');
    expect(env.live().layers).toBe(before.layers);
    expect(env.live().hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    closedOnce(decode);
    expect(await env.switchTo('a')).toMatchObject({ ok: true });
    expect(env.live().documentId).toBe('a');
    expect(env.live().hasUnsavedChanges).toBe(true);
  });

  it('does not renew discard for an import cancelled by provider teardown', async () => {
    const env = mount();
    const decode = holdDecode();
    const renew = vi.fn(async () => false);
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd(), { approval: { isCurrent: () => false, renew } });
    });
    try {
      expect(decode.made).toHaveLength(1);
      env.rendered.unmount();
    } finally {
      await decode.release();
    }
    expect(await opened).toBe(false);
    expect(renew).not.toHaveBeenCalled();
    closedOnce(decode);
  });

  it('accepts a held import on B after exactly one successful, current discard renewal', async () => {
    const env = mount();
    const decode = holdDecode();
    let current = false;
    const renew = vi.fn(async () => {
      // A repeated renewal is a fixture failure, not a spin on an impossible approval.
      if (current) throw new Error('duplicate discard renewal');
      current = true;
      return true;
    });
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd(), { approval: { isCurrent: () => current, renew } });
    });
    try {
      expect(decode.made).toHaveLength(1);
      expect(await env.switchTo('a')).toMatchObject({ ok: false, reason: 'busy' });
      expect(renew).not.toHaveBeenCalled();
      expect(env.live().documentId).toBe('b');
    } finally {
      await decode.release();
    }
    expect(await opened).toBe(true);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(env.live().fileName).toBe('incoming.psd');
    expect(await env.switchTo('a')).toMatchObject({ ok: true });
    expect(env.live().documentId).toBe('a');
    expect(env.live().hasUnsavedChanges).toBe(true);
  });

  it('refuses a second import and Switch until a cancelled first import physically settles', async () => {
    const env = mount();
    const before = env.live();
    const decode = holdDecode();
    let wanted = true;
    let early!: Promise<boolean>;
    act(() => {
      early = env.api().app.setImageFromUpload(psd('early.psd'), { callerIsLive: () => wanted });
    });
    try {
      expect(decode.made).toHaveLength(1);
      wanted = false;
      expect(await env.switchTo('a')).toMatchObject({ ok: false, reason: 'busy' });
      let late!: boolean;
      await act(async () => {
        late = await env.api().app.setImageFromUpload(psd('late.psd'));
      });
      expect(late).toBe(false);
      expect(decode.made).toHaveLength(1);
      expect(env.live().layers).toBe(before.layers);
    } finally {
      await decode.release();
    }
    expect(await early).toBe(false);
    closedOnce(decode);
    expect(await env.switchTo('a')).toMatchObject({ ok: true });
    let again!: boolean;
    await act(async () => {
      again = await env.api().app.setImageFromUpload(psd('late.psd'));
    });
    expect(again).toBe(true);
    expect(env.live().fileName).toBe('late.psd');
    expect(decode.made).toHaveLength(2);
    expect(decode.made[1]!.close).not.toHaveBeenCalled();
  });

  it('does not overtake an import when the switch is to the photo that is already active', async () => {
    const env = mount();
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd());
    });
    const outcome = await env.switchTo('b');
    expect(outcome).toMatchObject({ ok: false, reason: 'already-active' });
    await decode.release();
    expect(await opened).toBe(true);
    expect(env.live().fileName).toBe('incoming.psd');
  });

  it('does not overtake an import when the switch target does not exist', async () => {
    const env = mount();
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd());
    });
    let outcome: { ok: boolean; reason?: string } | undefined;
    await act(async () => {
      outcome = (await env.api().owner.workspace.switchTo('no-such-session')) as typeof outcome;
    });
    expect(outcome).toMatchObject({ ok: false });
    await decode.release();
    expect(await opened).toBe(true);
    expect(env.live().fileName).toBe('incoming.psd');
  });

  it('retains the first admitted Switch and refuses a superseding selection', async () => {
    const env = mount();
    // No earlier import owns this journey: the first admitted Switch itself owns publication.
    const ids = env.api().owner.workspace.getSnapshot().sessions;
    const a = ids.find((s) => s.data.documentId === 'a')!.id;
    const b = ids.find((s) => s.data.documentId === 'b')!.id;
    await act(async () => {
      const toA = env.api().owner.workspace.switchTo(a);
      const toB = env.api().owner.workspace.switchTo(b);
      await expect(toB).resolves.toEqual({ ok: false, reason: 'busy' });
      await expect(toA).resolves.toEqual({ ok: true });
    });
    expect(env.live().documentId).toBe('a');
    expect(env.live().hasUnsavedChanges).toBe(true);
    expect(await env.switchTo('b')).toMatchObject({ ok: true });
    expect(env.live().documentId).toBe('b');
  });

  it('drops, without decoding, an import whose caller read the revision before the user switched photos', async () => {
    const env = mount();
    const decode = holdDecode();
    // The drop handler reads the revision, then asks the user whether to discard; the user switches photos meanwhile.
    const startedAtRevision = documentImportRevision();
    await env.switchTo('a');
    const before = env.live();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd(), { startedAtRevision });
    });
    await decode.release();
    expect(await opened).toBe(false);
    expect(decode.made).toHaveLength(0);
    expect(env.live().documentId).toBe('a');
    expect(env.live().layers).toBe(before.layers);
  });

  it('opens an import whose caller read the revision and nothing has changed since', async () => {
    const env = mount();
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd(), { startedAtRevision: documentImportRevision() });
    });
    await decode.release();
    expect(await opened).toBe(true);
    expect(env.live().fileName).toBe('incoming.psd');
  });

  it('opens nothing and throws nothing for an import that finishes after its provider unmounted', async () => {
    const env = mount();
    const decode = holdDecode();
    let opened!: Promise<boolean>;
    act(() => {
      opened = env.api().app.setImageFromUpload(psd());
    });
    env.rendered.unmount();
    await decode.release();
    expect(await opened).toBe(false);
    closedOnce(decode);
    // A provider mounted afterwards opens its own imports normally.
    const next = mount();
    const nextDecode = holdDecode();
    let again!: Promise<boolean>;
    act(() => {
      again = next.api().app.setImageFromUpload(psd('again.psd'));
    });
    await nextDecode.release();
    expect(await again).toBe(true);
    expect(next.live().fileName).toBe('again.psd');
  });
});
