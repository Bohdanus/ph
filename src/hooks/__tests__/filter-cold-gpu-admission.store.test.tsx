import { act, cleanup, render, renderHook } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';

import { fakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';
import { installPixelCanvasElement, PixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createOpenDecodeLane } from '../../contexts/open-decode-lane.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import type { ImageUploadResponse } from '../../contexts/useFile.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import {
  getGpuState,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import { forgetFilterDialogParamsForTests, useFilterDialog, type PreviewScheduler } from '../useFilterDialog.ts';
import { useFilterGallery } from '../useFilterGallery.ts';

// Regression for the shared admission owner: the GPU questions of a filter run start nothing while the page is held. The
// assertions name the effects that would happen before the Store refused the commit (native starts, processor runs, accepted
// state). The Store, commands, runner lifecycle and Open lane are real. Only browser ports are controlled.
const size = { width: 4, height: 3 };
const stack: FilterStack = { version: 1, filters: [{ id: 'one', type: 'adjustment.invert', enabled: true }] };
const externalFile = 'external.png';

let gl: ReturnType<typeof fakeGl>;
let contextStarts: Mock<(width: number, height: number, decoding: string | null) => void>;
let processor: MockInstance;
let gpuPresent: boolean;
let scheduled: (() => void) | null;

const onClose = vi.fn();
const schedulePreview: PreviewScheduler = (run) => {
  scheduled = run;
  return () => {
    if (scheduled === run) scheduled = null;
  };
};

class CanvasPort extends PixelOffscreenCanvas {
  private readonly events = new EventTarget();

  addEventListener(type: string, callback: EventListener) {
    this.events.addEventListener(type, callback);
  }

  removeEventListener(type: string, callback: EventListener) {
    this.events.removeEventListener(type, callback);
  }
}

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  resetWebGL2FilterRunnerForTests();
  forgetFilterDialogParamsForTests();
  clearCommandStatus();
  onClose.mockClear();
  scheduled = null;
  gpuPresent = true;
  gl = fakeGl({ maxTextureSize: 4096 });
  const canvas2d = CanvasPort.prototype.getContext;
  contextStarts = vi.fn();
  vi.spyOn(CanvasPort.prototype, 'getContext').mockImplementation(function (this: CanvasPort, ...args: unknown[]) {
    if (args[0] !== 'webgl2') return canvas2d.call(this);
    contextStarts(this.width, this.height, openPhysicalScope().decoding());
    return (gpuPresent ? gl : null) as unknown as ReturnType<typeof canvas2d>;
  });
  vi.stubGlobal('OffscreenCanvas', CanvasPort);
  installPixelCanvasElement();
  processor = vi.spyOn(toolProcessors.filter, 'imageProcessor');
});

afterEach(() => {
  cleanup();
  resetWebGL2FilterRunnerForTests();
  resetOpenPhysicalScopeForTests();
  clearCommandStatus();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function useEditor() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}

async function addPhoto(result: { current: ReturnType<typeof useEditor> }) {
  await act(async () => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size }, true);
  });
  const bedrock = result.current.store.activeLayerId!;
  await act(async () => {
    result.current.layers.createBlankLayer(
      { color: '#427196', opacity: 1, pos: { x: 0, y: 0, ...size } },
      false,
      bedrock
    );
  });
  const target = Object.keys(result.current.store.layers).find((id) => id !== bedrock)!;
  await act(async () => {
    result.current.layers.setActiveLayer(target);
  });
  expect(result.current.store.activeLayerId).toBe(target);
  return target;
}

type EditorProbe = { current: ReturnType<typeof useEditor> };
type DialogProbe = { current: ReturnType<typeof useFilterDialog> | null };

function Dialog({ dialogRef }: { dialogRef: DialogProbe }) {
  const dialog = useFilterDialog({ type: 'adjustment.invert', onClose, schedulePreview });
  useLayoutEffect(() => {
    dialogRef.current = dialog;
  });
  return null;
}

function Shell({ editorRef, dialogRef, open }: { editorRef: EditorProbe; dialogRef: DialogProbe; open: boolean }) {
  const current = useEditor();
  useLayoutEffect(() => {
    editorRef.current = current;
  });
  return open ? <Dialog dialogRef={dialogRef} /> : null;
}

async function mountDialog() {
  const editor = { current: null! } as EditorProbe;
  const dialog: DialogProbe = { current: null };
  const shell = (open: boolean) => (
    <StoreProvider>
      <Shell editorRef={editor} dialogRef={dialog} open={open} />
    </StoreProvider>
  );
  const view = render(shell(false));
  await addPhoto(editor);
  await act(async () => view.rerender(shell(true)));
  return { editor, dialog: () => dialog.current! };
}

async function mountGallery() {
  const view = renderHook(() => ({ ...useEditor(), gallery: useFilterGallery() }), { wrapper: StoreProvider });
  const target = await addPhoto(view.result);
  return { ...view, target };
}

async function holdDecode(run: () => void | Promise<void>) {
  let settle!: (response: ImageUploadResponse) => void;
  const decode = vi.fn(
    () =>
      new Promise<ImageUploadResponse>((resolve) => {
        settle = resolve;
      })
  );
  const lane = createOpenDecodeLane(
    decode,
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() },
    openPhysicalScope()
  );
  lane.mount();
  let pending!: ReturnType<typeof lane.enter>;
  act(() => {
    pending = lane.enter(new File(['pending'], externalFile), () => true);
  });
  try {
    expect(decode).toHaveBeenCalledOnce();
    expect(openPhysicalScope().decoding()).toBe(externalFile);
    await run();
  } finally {
    await act(async () => {
      try {
        settle?.({ image: { removeAttribute: vi.fn() } } as unknown as ImageUploadResponse);
        const claim = await pending;
        claim?.release('refused');
      } finally {
        lane.unmount();
      }
    });
  }
  expect(openPhysicalScope().decoding()).toBeNull();
}

function accepted(result: { current: ReturnType<typeof useEditor> }) {
  const store = result.current.store.getCurrentState();
  return {
    active: store.activeLayerId,
    history: store.history.map((item) => item.id),
    cursor: store.historyIndex,
    revision: store.documentRevision,
    dirty: store.hasUnsavedChanges,
    previewIds: Object.keys(result.current.store.previewLayers.current),
  };
}

function gpuWork() {
  return {
    contexts: [...contextStarts.mock.calls],
    vertexArrays: gl.calls.createVertexArray,
    textures: gl.calls.createTexture,
  };
}

const noGpuWork = { contexts: [], vertexArrays: 0, textures: 0 };

function runScheduledPreview() {
  const frame = scheduled;
  expect(frame, 'a real dialog preview must be queued').not.toBeNull();
  act(() => frame!());
}

function refusalCode(result: Awaited<ReturnType<ReturnType<typeof useFilterGallery>['applyStack']>>) {
  return result.ok ? null : result.refusal.code;
}

function previewGallery(result: { current: { gallery: ReturnType<typeof useFilterGallery> } }) {
  let response!: ReturnType<typeof result.current.gallery.previewStack>;
  act(() => {
    response = result.current.gallery.previewStack(stack);
  });
  return response;
}

describe('cold GPU admission with a physically pending independent Open (PEWORK-2306)', () => {
  it('Gallery preview must refuse before creating a context or processing a raster', async () => {
    const { result } = await mountGallery();
    const before = accepted(result);
    expect(gpuWork()).toEqual(noGpuWork);
    await holdDecode(() => {
      const response = previewGallery(result);
      expect({
        gpu: gpuWork(),
        runs: processor.mock.calls.length,
        state: accepted(result),
        refusal: refusalCode(response),
      }).toEqual({ gpu: noGpuWork, runs: 0, state: before, refusal: 'busy' });
    });
  });

  it('Gallery Apply without a reusable preview must refuse before probing the cold GPU', async () => {
    const { result } = await mountGallery();
    gpuPresent = false;
    const initial = previewGallery(result);
    expect(refusalCode(initial)).toBe('needs-gpu');
    expect(accepted(result).previewIds).toEqual([]);
    expect(processor).not.toHaveBeenCalled();
    act(() => resetWebGL2FilterRunnerForTests());
    contextStarts.mockClear();
    gpuPresent = true;
    const before = accepted(result);
    await holdDecode(async () => {
      let response!: Awaited<ReturnType<typeof result.current.gallery.applyStack>>;
      await act(async () => {
        response = await result.current.gallery.applyStack(stack);
      });
      expect({
        gpu: gpuWork(),
        runs: processor.mock.calls.length,
        state: accepted(result),
        refusal: refusalCode(response),
      }).toEqual({ gpu: noGpuWork, runs: 0, state: before, refusal: 'busy' });
    });
  });

  it.each(['Preview', 'OK'] as const)('Dialog %s must refuse before probing the cold GPU', async (command) => {
    const { editor, dialog } = await mountDialog();
    const before = accepted(editor);
    const params = { ...dialog().params };
    expect(gpuWork()).toEqual(noGpuWork);
    await holdDecode(async () => {
      let refusal;
      if (command === 'Preview') {
        runScheduledPreview();
        refusal = dialog().status?.code ?? null;
      } else {
        let response!: Awaited<ReturnType<ReturnType<typeof dialog>['ok']>>;
        await act(async () => {
          response = await dialog().ok();
        });
        refusal = refusalCode(response);
      }
      expect({
        gpu: gpuWork(),
        runs: processor.mock.calls.length,
        state: accepted(editor),
        refusal,
        params: dialog().params,
        closed: onClose.mock.calls.length,
      }).toEqual({ gpu: noGpuWork, runs: 0, state: before, refusal: 'busy', params, closed: 0 });
    });
  });

  it('creates one runner after the decode drains, and reuses it on a second preview', async () => {
    const { result, target } = await mountGallery();
    await holdDecode(() => expect(gpuWork()).toEqual(noGpuWork));
    const before = accepted(result);
    expect(previewGallery(result).ok).toBe(true);
    expect(gpuWork()).toMatchObject({ contexts: [[1, 1, null]], vertexArrays: 1 });
    expect(gl.calls.createTexture).toBeGreaterThan(0);
    expect(processor).toHaveBeenCalledOnce();
    expect(accepted(result)).toEqual({ ...before, previewIds: [target] });
    const warmRunner = getWebGL2FilterRunner();
    expect(warmRunner).not.toBeNull();
    expect(previewGallery(result).ok).toBe(true);
    expect(getWebGL2FilterRunner()).toBe(warmRunner);
    expect(contextStarts).toHaveBeenCalledOnce();
    expect(processor).toHaveBeenCalledTimes(2);
    expect(getGpuState().state).toBe('available');
  });

  it('does not start a GPU context beside an independent semantic operation', async () => {
    const { result } = await mountGallery();
    const before = accepted(result);
    let reservation!: ReturnType<ReturnType<typeof openPhysicalScope>['holdOperation']>;
    act(() => {
      reservation = openPhysicalScope().holdOperation('independent history operation');
    });
    if (!('held' in reservation)) throw new Error('test operation was not admitted');
    const operation = reservation.held;
    try {
      expect(operation.ready()).toBe(true);
      const response = previewGallery(result);
      expect({
        gpu: gpuWork(),
        runs: processor.mock.calls.length,
        state: accepted(result),
        refused: !response.ok,
      }).toEqual({ gpu: noGpuWork, runs: 0, state: before, refused: true });
    } finally {
      act(() => operation.release());
    }
  });

  it('does not start a GPU context while an exact prior canvas is still owed', async () => {
    const { result } = await mountGallery();
    const before = accepted(result);
    const backing = new OffscreenCanvas(2, 3);
    const receipt = {};
    const scope = openPhysicalScope();
    let mayRetire = false;
    const release = () => {
      if (!mayRetire) return false;
      backing.width = backing.height = 0;
      return true;
    };
    try {
      act(() => {
        expect(scope.retire(receipt, release)).toBe(false);
      });
      expect(scope.hasUnsettledMemory()).toBe(true);
      const response = previewGallery(result);
      expect({
        gpu: gpuWork(),
        runs: processor.mock.calls.length,
        state: accepted(result),
        refused: !response.ok,
      }).toEqual({ gpu: noGpuWork, runs: 0, state: before, refused: true });
    } finally {
      mayRetire = true;
      act(() => {
        expect(scope.retryUnsettledMemory()).toBe(false);
      });
      expect([backing.width, backing.height]).toEqual([0, 0]);
    }
  });

  it('refuses reuse of a valid Gallery preview during Open without discarding the exact record', async () => {
    const { result, target } = await mountGallery();
    expect(previewGallery(result).ok).toBe(true);
    const previous = result.current.store.previewLayers.current[target];
    expect(previous).toBeDefined();
    const before = accepted(result);
    const gpu = gpuWork();
    const runs = processor.mock.calls.length;
    await holdDecode(async () => {
      let response!: Awaited<ReturnType<typeof result.current.gallery.applyStack>>;
      await act(async () => {
        response = await result.current.gallery.applyStack(stack);
      });
      expect({
        sameRecord: result.current.store.previewLayers.current[target] === previous,
        gpu: gpuWork(),
        runs: processor.mock.calls.length,
        state: accepted(result),
        refused: !response.ok,
      }).toEqual({ sameRecord: true, gpu, runs, state: before, refused: true });
    });
  });

  it('does not rebuild a lost runner after backoff while an independent Open is decoding', async () => {
    let time = 0;
    resetWebGL2FilterRunnerForTests({ now: () => time });
    const { result } = await mountGallery();
    act(() => {
      expect(getWebGL2FilterRunner()).not.toBeNull();
      gl.options.lost = true;
      expect(getWebGL2FilterRunner()).toBeNull();
    });
    expect(getGpuState().state).toBe('lost');
    gl = fakeGl({ maxTextureSize: 4096 });
    contextStarts.mockClear();
    time += 2_100;
    const before = accepted(result);
    await holdDecode(() => {
      const response = previewGallery(result);
      expect({
        gpu: gpuWork(),
        runs: processor.mock.calls.length,
        state: accepted(result),
        refused: !response.ok,
      }).toEqual({ gpu: noGpuWork, runs: 0, state: before, refused: true });
    });
  });

  // A runner that is there is looked at, not asked: the creating getter reads the native context twice, and a context lost between
  // the two reads would be dropped and created on the held page. The texture limit is below the layer's size, so the run is refused
  // from the probe's own answer and nothing after the probe reads the context again.
  describe('a warm runner whose context is lost between two reads, beside an Open that is decoding', () => {
    function warmWithLossBetweenReads() {
      gl = fakeGl({ maxTextureSize: 2 });
      expect(getWebGL2FilterRunner()).not.toBeNull();
      contextStarts.mockClear();
      const reads = { count: 0 };
      gl.isContextLost = () => {
        reads.count += 1;
        return reads.count >= 2;
      };
      return { reads, warmed: gpuWork() };
    }

    it('Gallery preview looks once, refuses on the limit, and creates nothing', async () => {
      const { result } = await mountGallery();
      const { reads, warmed } = warmWithLossBetweenReads();
      const before = accepted(result);
      await holdDecode(() => {
        const response = previewGallery(result);
        expect({
          gpu: gpuWork(),
          reads: reads.count,
          runs: processor.mock.calls.length,
          state: accepted(result),
          refused: !response.ok,
        }).toEqual({
          gpu: warmed,
          reads: 1,
          runs: 0,
          state: before,
          refused: true,
        });
      });
    });

    it('Dialog preview looks once, refuses on the limit, and creates nothing', async () => {
      const { editor, dialog } = await mountDialog();
      const { reads, warmed } = warmWithLossBetweenReads();
      const before = accepted(editor);
      await holdDecode(() => {
        runScheduledPreview();
        expect({
          gpu: gpuWork(),
          reads: reads.count,
          runs: processor.mock.calls.length,
          state: accepted(editor),
          refused: dialog().status !== null,
        }).toEqual({
          gpu: warmed,
          reads: 1,
          runs: 0,
          state: before,
          refused: true,
        });
      });
    });
  });

  it('does not probe the GPU when the user turns off the queued dialog preview', async () => {
    const { editor, dialog } = await mountDialog();
    const before = accepted(editor);
    act(() => dialog().setPreview(false));
    runScheduledPreview();
    expect(accepted(editor)).toEqual(before);
    expect(gpuWork()).toEqual(noGpuWork);
    expect(processor).not.toHaveBeenCalled();
  });
});
