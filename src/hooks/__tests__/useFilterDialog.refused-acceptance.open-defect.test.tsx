/**
 * PEWORK-1928: the Store refuses an edit while another file is being opened. `updateLayerByTool` answers by the Store's
 * receipt (PEWORK-1255), so Filter Gallery's OK answers no and stays open instead of reporting success.
 *
 * A filter whose GPU questions would have to start the runner is refused while another file holds the page (PEWORK-2306; the
 * questions are injected here, so the case shows the refusal, and the native starts are counted in
 * `filter-cold-gpu-admission.store`). Still open: with the GPU runner already there, the filter runs while another file already
 * holds the page. The `it.fails` case states the wanted behaviour and turns red once it holds. The real Store, layer writer and
 * dialog session run; the filter processor is stubbed (jsdom has no GPU) and the other file's Open is its real custody in the
 * page's scope, with no file decoded.
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import { fakeGl, installCanvas } from '../../__tests__/fixtures/fake-webgl2.ts';
import {
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog } from '../useFilterDialog.ts';

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  dialog: ReturnType<typeof useFilterDialog> | null;
};

const closed = vi.fn();

function Dialog({ probeRef }: { probeRef: { current: Probe } }) {
  const dialog = useFilterDialog({
    type: 'blur.gaussian',
    onClose: closed,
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

let otherOpen: (() => void) | undefined;

/** Another file takes the page, as an Open does before it decodes. */
function beginOtherOpen() {
  const token = Symbol('other open');
  expect(openPhysicalScope().hold(token)).toBe(true);
  expect(openPhysicalScope().startDecoding(token, 'B.png')).toBe(true);
  otherOpen = () => openPhysicalScope().release(token);
}

function finishOtherOpen() {
  act(() => otherOpen?.());
  otherOpen = undefined;
}

/** A GPU runner that is already there, as after the first filter of a session: the questions of a run then create nothing. */
function warmGpu() {
  const real = globalThis.OffscreenCanvas;
  installCanvas(() => fakeGl({ maxTextureSize: 16384 }));
  expect(getWebGL2FilterRunner()).not.toBeNull();
  vi.stubGlobal('OffscreenCanvas', real);
}

afterEach(() => {
  finishOtherOpen();
  resetOpenPhysicalScopeForTests();
  resetWebGL2FilterRunnerForTests();
  vi.unstubAllGlobals();
  closed.mockClear();
  vi.restoreAllMocks();
  forgetFilterDialogParamsForTests();
});

/** A dialog on a fresh document. `whileProcessing` runs inside the filter itself, past every check OK makes first. */
function openSession(whileProcessing?: () => void) {
  const processed = vi.fn(() => {
    if (processed.mock.calls.length === 1) whileProcessing?.();
    return [new OffscreenCanvas(64, 48)];
  });
  vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation(
    () => processed as unknown as ReturnType<typeof toolProcessors.filter.imageProcessor>
  );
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
  const pressOk = async () => {
    let answered: boolean | undefined;
    await act(async () => {
      answered = (await probeRef.current.dialog!.ok()).ok;
    });
    return answered;
  };
  const outcome = async () => ({
    ok: await pressOk(),
    added: probeRef.current.store.history.length - initial,
    closed: closed.mock.calls.length,
  });
  return { outcome, processed };
}

const APPLIED = { ok: true, added: 1, closed: 1 };
const KEPT_OPEN = { ok: false, added: 0, closed: 0 };

describe('filter OK while the Store refuses edits', () => {
  it('applies once and closes when nothing else holds the page', async () => {
    const { outcome, processed } = openSession();

    expect(await outcome()).toEqual(APPLIED);
    expect(processed).toHaveBeenCalledTimes(1);
  });

  const cases = [
    ['is already decoding', undefined, beginOtherOpen],
    ['starts while the filter runs', beginOtherOpen, () => {}],
  ] as const;

  for (const [when, whileProcessing, beforeOk] of cases) {
    it(`PEWORK-1928: a file that ${when} makes OK answer no and stay open, and OK works afterwards`, async () => {
      const { outcome } = openSession(whileProcessing);
      beforeOk();

      expect(await outcome()).toEqual(KEPT_OPEN);
      finishOtherOpen();
      expect(await outcome()).toEqual(APPLIED);
    });
  }

  // Separate from the answer: nothing new should be computed while another file holds the page.
  it('PEWORK-2306: with no GPU runner yet, does not run the filter while a file is already decoding', async () => {
    const { outcome, processed } = openSession();
    beginOtherOpen();

    await outcome();
    expect(processed).not.toHaveBeenCalled();
  });

  // The fixture of the case below, without the Open: the runner is there, and the filter runs once.
  it('control: with the GPU runner already there, the filter runs once on an idle page', async () => {
    warmGpu();
    expect(getGpuState().state).toBe('available');
    const { outcome, processed } = openSession();

    expect(await outcome()).toEqual(APPLIED);
    expect(processed).toHaveBeenCalledTimes(1);
  });

  it.fails(
    'PEWORK-1928: with the GPU runner already there, does not run the filter while a file is decoding',
    async () => {
      warmGpu();
      const { outcome, processed } = openSession();
      beginOtherOpen();

      await outcome();
      expect(processed).not.toHaveBeenCalled();
    }
  );
});
