import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { openPhysicalScope } from '../../../contexts/open-physical-scope.ts';
import { createOpenDecodeLane, type OpenDecodeLane } from '../../../contexts/open-decode-lane.ts';
import { documentImportRevision } from '../../../hooks/useApp.ts';
import { useImageChooser, type ImageChooserController } from '../useImageChooser.ts';

/**
 * A New from the empty editor's chooser (a preset, or the Custom size dialog) replaces the document, so it takes the one open
 * custody like an Open does (PEWORK-1748). Through the real hook, store and `useApp`, and a real Open lane behind `reserveOpen`:
 * while another command holds the custody (a hold taken before a file is chosen, or a dropped file decoding) a preset is refused
 * with nothing changed, and the chooser reports completion only for a New that created a document. The Custom size dialog takes
 * the same custody on its own path, which the neighbouring chooser tests cover.
 */

const host = vi.hoisted(() => ({
  lane: null as OpenDecodeLane | null,
  openNewImageDialog: vi.fn(),
}));
vi.mock('../../../contexts/useFile.tsx', () => ({
  useFile: () => ({
    openLoadImageDialog: vi.fn(),
    openNewImageDialog: host.openNewImageDialog,
    reserveOpen: () => host.lane!.reserve(),
  }),
}));

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

const size = { width: 20, height: 10 };
const blank = { color: '#ffffff', opacity: 1, size, isBedrock: true };
/** The chooser's presets are a fixed set; the New under test only needs a size. */
const presetOf = (dimensions: { width: number; height: number }) =>
  dimensions as unknown as Parameters<ImageChooserController['createPreset']>[0];
const preset = presetOf(size);
const file = (name: string) => new File(['x'], name, { lastModified: 1 });

let reports: { dropped: ReturnType<typeof vi.fn>; busy: ReturnType<typeof vi.fn> };

/** A real lane on the page's own scope, which the Store's writes are judged by. */
function makeLane(): OpenDecodeLane {
  return createOpenDecodeLane(
    () =>
      new Promise(() => {
        // A decode that never ends: the custody stays held.
      }),
    { ...reports, started: vi.fn(), idle: vi.fn() } as Parameters<typeof createOpenDecodeLane>[1],
    openPhysicalScope()
  );
}

function mount() {
  const onComplete = vi.fn();
  reports = { dropped: vi.fn(), busy: vi.fn() };
  host.lane = makeLane();
  const mounted = renderHook(() => ({ chooser: useImageChooser({ onComplete }), store: useStore()[0] }), {
    wrapper: StoreProvider,
  });
  return { ...mounted, onComplete };
}

/** Whether the custody is free: a hold taken now is granted, and given back at once. */
function custodyIsFree(): boolean {
  const hold = host.lane!.reserve();
  hold?.release();
  return hold !== null;
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  host.openNewImageDialog.mockReset();
});

afterEach(() => {
  host.lane?.unmount();
  host.lane = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a preset takes the open custody', () => {
  it('creates the document and gives the custody back when nothing holds it (control)', () => {
    const { result, onComplete } = mount();
    const before = documentImportRevision();

    act(() => result.current.chooser.createPreset(preset));

    expect(result.current.store.hasImage).toBe(true);
    expect(documentImportRevision()).toBe(before + 1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(custodyIsFree()).toBe(true);
  });

  it('is refused, with nothing changed, while another command holds the custody', () => {
    const { result, onComplete } = mount();
    const foreign = host.lane!.reserve()!;
    const before = documentImportRevision();

    act(() => result.current.chooser.createPreset(preset));

    expect(result.current.store.hasImage).toBe(false);
    expect(documentImportRevision()).toBe(before);
    expect(onComplete).not.toHaveBeenCalled();
    expect(reports.busy).toHaveBeenCalledTimes(1);
    // The other command's hold is the one that stands, and the preset works once it ends.
    expect(foreign.isLive()).toBe(true);
    foreign.release();
    act(() => result.current.chooser.createPreset(preset));
    expect(result.current.store.hasImage).toBe(true);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('is refused while a dropped file is decoding', async () => {
    const { result, onComplete } = mount();
    void host.lane!.enter(file('drop.png'), () => true);
    await act(async () => undefined);
    const before = documentImportRevision();

    act(() => result.current.chooser.createPreset(preset));

    expect(result.current.store.hasImage).toBe(false);
    expect(documentImportRevision()).toBe(before);
    expect(onComplete).not.toHaveBeenCalled();
    expect(reports.busy).toHaveBeenCalledWith('drop.png', false);
  });

  it('gives the custody back and reports no completion when the document is refused', () => {
    const { result, onComplete } = mount();

    act(() => result.current.chooser.createPreset(presetOf({ width: 100_000, height: 100_000 })));

    expect(result.current.store.hasImage).toBe(false);
    expect(result.current.chooser.error).toBe('Could not create the document. Please try again.');
    expect(onComplete).not.toHaveBeenCalled();
    expect(custodyIsFree()).toBe(true);
  });

  it('reports no completion for a New the editor refused because it was torn down', () => {
    const { result, unmount, onComplete } = mount();
    const { createPreset } = result.current.chooser;
    unmount();
    const before = documentImportRevision();

    act(() => createPreset(preset));

    expect(documentImportRevision()).toBe(before);
    expect(onComplete).not.toHaveBeenCalled();
    expect(custodyIsFree()).toBe(true);
  });
});

describe('Custom size reports completion only for a New that created a document', () => {
  it('completes when its New is admitted (control)', async () => {
    host.openNewImageDialog.mockResolvedValue(blank);
    const { result, onComplete } = mount();

    await act(async () => result.current.chooser.openCustom());

    expect(result.current.store.hasImage).toBe(true);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(custodyIsFree()).toBe(true);
  });

  it('does not complete when the editor was torn down while the dialog was up', async () => {
    let create!: (data: typeof blank) => void;
    host.openNewImageDialog.mockReturnValue(
      new Promise((resolve) => {
        create = resolve;
      })
    );
    const { result, unmount, onComplete } = mount();
    const pending = result.current.chooser.openCustom();
    unmount();
    const before = documentImportRevision();

    create(blank);
    await act(async () => pending);

    expect(documentImportRevision()).toBe(before);
    expect(onComplete).not.toHaveBeenCalled();
    expect(custodyIsFree()).toBe(true);
  });
});

describe.each(['preset', 'custom'] as const)('late lower refusal of %s New', (route) => {
  it('does not complete onto the empty editor if the exact reservation ends during blank preparation', async () => {
    const { result, onComplete } = mount();
    const before = result.current.store.getCurrentState();
    const revision = documentImportRevision();
    const Canvas = globalThis.OffscreenCanvas;
    let fired = 0;
    class LateRefusalCanvas extends Canvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (width === size.width && height === size.height && fired === 0) {
          fired++;
          host.lane!.unmount();
        }
      }
    }
    vi.stubGlobal('OffscreenCanvas', LateRefusalCanvas);
    const create = async () => {
      if (route === 'preset') act(() => result.current.chooser.createPreset(preset));
      else {
        host.openNewImageDialog.mockResolvedValue(blank);
        await act(async () => result.current.chooser.openCustom());
      }
    };
    await create();
    expect(fired).toBe(1);
    // The Store refused without a word: nothing was raised into the chooser.
    expect(result.current.chooser.error).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
    const live = result.current.store.getCurrentState();
    expect(live.documentId).toBe(before.documentId);
    expect(live.hasImage).toBe(false);
    expect(live.history).toBe(before.history);
    expect({ completed: onComplete.mock.calls.length, revision: documentImportRevision() }).toEqual({
      completed: 0,
      revision,
    });

    // The ended reservation holds nothing back: a new lane takes an ordinary New, which creates once and completes once.
    host.lane = makeLane();
    await create();
    const created = result.current.store.getCurrentState();
    expect(created.hasImage).toBe(true);
    expect(created.totalSize).toEqual(size);
    expect(documentImportRevision()).toBe(revision + 1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(custodyIsFree()).toBe(true);
  });
});
