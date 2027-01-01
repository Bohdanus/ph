// PEWORK-1836, recovered from the PEWORK-1240 worktree (base a5ff5de2a): the session's side, with the real store. When
// publication throws, `ok()` should answer with a refusal that says to check the document, and not publish again. Today
// it rejects. The ordinary case runs the same set-up, so a broken one still turns the run red.
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog } from '../useFilterDialog.ts';

const failure = vi.hoisted(() => ({ stage: 'none' as 'none' | 'before' | 'after', attempts: 0 }));

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));
vi.mock('../../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/useLayer.ts')>();
  return {
    ...actual,
    useLayers: () => {
      const layers = actual.useLayers();
      return {
        ...layers,
        updateLayerByTool: async (...args: Parameters<typeof layers.updateLayerByTool>) => {
          failure.attempts++;
          if (failure.stage === 'before') throw new Error('injected before publication');
          const published = await layers.updateLayerByTool(...args);
          if (failure.stage === 'after') throw new Error('injected after publication');
          return published;
        },
      };
    },
  };
});

type Probe = {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  dialog: ReturnType<typeof useFilterDialog> | null;
};

function Dialog({ probeRef }: { probeRef: { current: Probe } }) {
  const dialog = useFilterDialog({
    type: 'blur.gaussian',
    onClose: () => {},
    schedulePreview: () => () => {},
    gpuAvailable: () => true,
    gpuMaxSide: () => 16384,
  });
  useLayoutEffect(() => {
    probeRef.current.dialog = dialog;
  });
  return null;
}

function Shell({ open, probeRef }: { open: boolean; probeRef: { current: Probe } }) {
  const [store] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    Object.assign(probeRef.current, { store, layers });
  });
  return open ? <Dialog probeRef={probeRef} /> : null;
}

afterEach(() => {
  vi.restoreAllMocks();
  forgetFilterDialogParamsForTests();
});

function openSession(stage: typeof failure.stage) {
  failure.stage = stage;
  failure.attempts = 0;
  vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation(() => () => [new OffscreenCanvas(64, 48)]);
  const probeRef = { current: { dialog: null } as unknown as Probe };
  const view = render(
    <StoreProvider>
      <Shell open={false} probeRef={probeRef} />
    </StoreProvider>
  );
  act(() => {
    probeRef.current.store.canvasRef.current = document.createElement('canvas');
    probeRef.current.store.toolOverlayRef.current = document.createElement('canvas');
    probeRef.current.store.previewLayers.current = {};
    probeRef.current.layers.createBlankLayer(
      { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 64, height: 48 } },
      true
    );
  });
  view.rerender(
    <StoreProvider>
      <Shell open probeRef={probeRef} />
    </StoreProvider>
  );
  const initial = probeRef.current.store.history.length;
  const submit = probeRef.current.dialog!.ok;
  return { submit, added: () => probeRef.current.store.history.length - initial };
}

async function settle(submit: ReturnType<typeof openSession>['submit']) {
  let result: Awaited<ReturnType<typeof submit>> | undefined;
  await act(async () => {
    result = await submit();
  });
  return result!;
}

describe('filter commit rejection with the real store', () => {
  it('publishes once when nothing fails', async () => {
    const { submit, added } = openSession('none');

    expect((await settle(submit)).ok).toBe(true);
    expect([failure.attempts, added()]).toEqual([1, 1]);
  });

  for (const stage of ['before', 'after'] as const) {
    it.fails(`settles an error ${stage} publication without a duplicate commit`, async () => {
      const { submit, added } = openSession(stage);

      const result = await settle(submit);

      expect(result.ok === false ? result.refusal.message : '').toMatch(/check.*document/i);
      await settle(submit);
      expect(failure.attempts).toBe(1);
      expect(added()).toBe(stage === 'after' ? 1 : 0);
    });
  }
});
