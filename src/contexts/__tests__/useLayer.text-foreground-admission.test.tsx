import { act, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { NEW_LAYER_ACTION } from '../../util/constants.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { foregroundAdmits } from '../foreground-authority.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';

function Providers({ children }: PropsWithChildren) {
  return (
    <StoreProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </StoreProvider>
  );
}

function setup() {
  const allocations = installTrackedCanvas();
  const processor = vi.spyOn(toolProcessors.text, 'imageProcessor');
  const overlay = document.createElement('canvas');
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), tool: useCurrentTool() };
    },
    { wrapper: Providers }
  );

  act(() => {
    const size = { width: 96, height: 60 };
    result.current.store.toolOverlayRef.current = overlay;
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { totalSize: size, documentFrame: documentFrameFromSize(size), hasImage: true },
    });
    result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
  });
  act(() => {
    const text = result.current.tool.getToolArgs('text');
    if (!text) throw new Error('The Text tool was not selected');
    result.current.tool.setToolArgs({
      ...text,
      kind: 'paragraph',
      text: 'Keep this draft',
      rect: { x1: 4, y1: 3, x2: 54, y2: 28 },
      placeholderUntouched: false,
    });
  });
  const draft = result.current.tool.getToolArgs('text');
  if (!draft) throw new Error('The Text draft was not published');
  const overlayContext = vi.spyOn(overlay, 'getContext');
  const create = () => result.current.layers.createLayerFromTool({ args: draft });
  return { result, draft, allocations, processor, overlayContext, create };
}

function holdOpen() {
  const busy = vi.fn();
  const lane = createOpenDecodeLane(
    async () => {
      throw new Error('A command-owned decode has no file-loader callback');
    },
    { busy, dropped: vi.fn(), started: vi.fn(), idle: vi.fn() },
    openPhysicalScope()
  );
  lane.mount();
  const held = lane.begin(lane.reserve(), 'other-photo.png');
  if (!held) throw new Error('The Open lane did not take custody');
  return {
    busy,
    release() {
      held();
      lane.unmount();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Text layer creation at the document admission boundary', () => {
  it('creates exactly one layer and one History entry when foreground admission is free', async () => {
    const { result, create, processor } = setup();
    await act(async () => {
      expect(create()).not.toBeNull();
    });
    const after = result.current.store.getCurrentState();
    expect(processor).toHaveBeenCalledOnce();
    expect(Object.keys(after.layers)).toHaveLength(1);
    expect(after.history).toHaveLength(1);
    expect(after.history[0]?.actionName).toBe(NEW_LAYER_ACTION);
    expect(after.hasUnsavedChanges).toBe(true);
  });

  it.fails('refuses direct Text creation before taking workspace resources while Open owns the page', async () => {
    const { result, draft, allocations, create, processor, overlayContext } = setup();
    const before = result.current.store.getCurrentState();
    const beforeAllocations = allocations.length;
    const owner = holdOpen();
    try {
      expect(foregroundAdmits()).toBe(false);
      act(() => expect.soft(create()).toBeNull());
      const refused = result.current.store.getCurrentState();
      expect(refused.layers).toBe(before.layers);
      expect(refused.history).toBe(before.history);
      expect(refused.historyIndex).toBe(before.historyIndex);
      expect(refused.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
      expect(result.current.tool.getToolArgs('text')).toBe(draft);
      expect(owner.busy).toHaveBeenCalledWith('other-photo.png', false);
      expect.soft(processor).not.toHaveBeenCalled();
      expect.soft(allocations).toHaveLength(beforeAllocations);
      expect.soft(overlayContext).not.toHaveBeenCalled();
    } finally {
      owner.release();
    }

    expect(foregroundAdmits()).toBe(true);
    await act(async () => {
      expect(create()).not.toBeNull();
    });
    const accepted = result.current.store.getCurrentState();
    expect(Object.keys(accepted.layers)).toHaveLength(1);
    expect(accepted.history).toHaveLength(before.history.length + 1);
    expect(accepted.history.at(-1)?.actionName).toBe(NEW_LAYER_ACTION);
    expect(accepted.hasUnsavedChanges).toBe(true);
  });
});
