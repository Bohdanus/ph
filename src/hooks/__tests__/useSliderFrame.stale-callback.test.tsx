import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer, LayersRecord } from '../../contexts/layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { useSliderFrame } from '../useSliderFrame.ts';

/**
 * PEWORK-2282: a slider callback kept from an earlier render speaks for the photo and layer that render showed. After
 * either is left it must not queue, read, take or cancel anything that is waiting for the one open now.
 */
const size = { width: 40, height: 30 };
const frame = documentFrameFromSize(size);
const makeLayer = (id: string, order: number): Layer => ({
  id,
  name: id,
  isBedrock: order === 0,
  tmpCanvas: null,
  bitmap: { ...size } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, ...size },
  presentationBounds: null,
  operations: [],
});

const applied = vi.fn<(value: string) => void>();
type Probe = {
  frame: ReturnType<typeof useSliderFrame<string>>;
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
};
const probe: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [, dispatch] = useStore();
  const layers = useLayers();
  const slider = useSliderFrame<string>(applied);
  useLayoutEffect(() => {
    probe.current = { frame: slider, dispatch, layers };
  });
  return null;
};

const openDocument = (documentId: string) =>
  act(() => {
    const layers: LayersRecord = { base: makeLayer('base', 0), top: makeLayer('top', 1), other: makeLayer('other', 2) };
    probe.current!.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `baseline-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'top',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId: 'top', totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });

let frames: Map<number, FrameRequestCallback>;
let view: ReturnType<typeof render>;
const runFrames = () =>
  act(() => {
    const due = [...frames.values()];
    frames.clear();
    due.forEach((callback) => callback(0));
  });
const current = () => probe.current!.frame;

beforeEach(() => {
  applied.mockReset();
  frames = new Map();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set((next += 1), callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });
  view = render(
    <StoreProvider>
      <ProbeHost />
    </StoreProvider>
  );
  openDocument('A');
});
afterEach(() => {
  view.unmount();
  vi.unstubAllGlobals();
});

describe.each<[string, () => void]>([
  ['another photo opens', () => openDocument('B')],
  ['the same photo is opened again', () => openDocument('A')],
  ['another layer is selected', () => act(() => probe.current!.layers.setActiveLayer('other'))],
])('a slider callback kept from before %s', (_name, change) => {
  it('schedules nothing', () => {
    const stale = current();
    change();
    stale.queue('old');
    expect(frames.size).toBe(0);
    runFrames();
    expect(applied).not.toHaveBeenCalled();
  });

  it('neither replaces, reads, takes nor cancels the value waiting now', () => {
    const stale = current();
    change();
    current().queue('new');
    const scheduled = [...frames.keys()];

    stale.queue('old');
    expect(stale.waiting()).toBeNull();
    expect(stale.take()).toBeNull();
    stale.cancel();

    expect([...frames.keys()]).toEqual(scheduled);
    expect(current().waiting()).toBe('new');
    runFrames();
    expect(applied.mock.calls).toEqual([['new']]);
  });
});

describe('the callbacks of the target still open', () => {
  it('coalesce changes inside one frame', () => {
    const slider = current();
    slider.queue('first');
    slider.queue('second');
    expect(frames.size).toBe(1);
    runFrames();
    expect(applied.mock.calls).toEqual([['second']]);
  });

  it('take the waiting value and drop its frame', () => {
    current().queue('value');
    expect(current().take()).toBe('value');
    expect(frames.size).toBe(0);
  });

  it('cancel the waiting value', () => {
    current().queue('value');
    current().cancel();
    runFrames();
    expect(applied).not.toHaveBeenCalled();
  });

  it('drop a waiting value when the photo is left', () => {
    current().queue('value');
    openDocument('B');
    runFrames();
    expect(applied).not.toHaveBeenCalled();
    expect(current().waiting()).toBeNull();
  });

  it('drop a waiting value when the surface unmounts', () => {
    current().queue('value');
    view.unmount();
    expect(frames.size).toBe(0);
  });

  it('take nothing from a newer frame when a cancelled one still runs', () => {
    current().queue('value');
    const [late] = frames.values();
    current().cancel();
    current().queue('newer');
    const scheduled = [...frames.keys()];

    act(() => late(0));

    expect([...frames.keys()]).toEqual(scheduled);
    expect(applied).not.toHaveBeenCalled();
    runFrames();
    expect(applied.mock.calls).toEqual([['newer']]);
  });

  it('schedule nothing once the surface has unmounted', () => {
    const kept = current();
    view.unmount();
    kept.queue('after');
    expect(frames.size).toBe(0);
    expect(applied).not.toHaveBeenCalled();
  });
});
