// The Clone Stamp and Healing Brush source and Aligned offset are positions on one image, so a document that
// replaces it starts without them, and a switch back to the first document finds them again.
import { act, renderHook } from '@testing-library/react';
import { cloneDeep } from 'lodash-es';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings, lastSavedSettings } from '../../tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';

vi.mock('../../util/tool-settings-storage.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/tool-settings-storage.ts')>();
  return {
    ...actual,
    hydrateToolSettingsFromStorage: vi.fn(),
    scheduleExplicitToolSettingsStorageWrite: vi.fn(),
    scheduleToolSettingsStorageWrite: vi.fn(),
  };
});

function wrapper({ children }: { children: ReactNode }) {
  return (
    <StoreProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </StoreProvider>
  );
}

describe.each(['clone-stamp', 'healing-brush'] as const)('Aligned offset scope, %s', (tool) => {
  beforeEach(() => {
    (lastSavedSettings as Record<string, unknown>)[tool] = cloneDeep(defaultSettings[tool]);
  });

  it('a replacement document starts without the source and offset the previous one had', () => {
    const rendered = renderHook(() => ({ tool: useCurrentTool(), store: useStore() }), { wrapper });
    const size = { width: 40, height: 30 };
    const frame = { x: 0, y: 0, width: 40, height: 30 };
    act(() => rendered.result.current.store[1]({ type: 'SET_TOOL_NAME', payload: tool }));
    act(() =>
      rendered.result.current.tool.patchToolArgs(tool, {
        source: { x: 100, y: 100 },
        alignedOffset: { x: 90, y: 90 },
      } as never)
    );
    expect(rendered.result.current.tool.getToolArgs(tool)).toMatchObject({ source: { x: 100, y: 100 } });

    act(() =>
      rendered.result.current.store[1]({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'another-document',
          history: [
            {
              id: 'opened',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'document',
              documentSource: { layers: {}, size, frame },
            },
          ],
          historyIndex: 0,
          updates: { layers: {}, activeLayerId: null, totalSize: size, documentFrame: frame, hasImage: true },
        },
      } as never)
    );

    expect(rendered.result.current.tool.getToolArgs(tool)).toMatchObject({ source: null, alignedOffset: null });
  });

  it('keeps an Alt-click made while a painted layer is selected', () => {
    const rendered = renderHook(() => ({ tool: useCurrentTool(), store: useStore() }), { wrapper });
    act(() => rendered.result.current.store[1]({ type: 'SET_TOOL_NAME', payload: tool }));
    act(() =>
      rendered.result.current.tool.setToolArgs(cloneDeep(defaultSettings[tool]), {
        isDocumentBacked: true,
        documentBackedLayerId: 'painted',
      })
    );
    act(() => rendered.result.current.tool.patchToolArgs(tool, { source: { x: 7, y: 8 } } as never));

    expect(lastSavedSettings[tool]).toMatchObject({ source: { x: 7, y: 8 }, alignedOffset: null });
  });
});
