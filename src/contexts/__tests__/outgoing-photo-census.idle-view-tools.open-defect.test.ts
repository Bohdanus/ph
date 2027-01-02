/**
 * PEWORK-2415: idle view tools are rejected by the current outgoing-photo census.
 * This mounted Store/Workspace witness records the unsupported-tool boundary and
 * the same-photo Move control; it does not change the production allowlist.
 */
import { createElement, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { BitmapSource } from '../general-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

class FakeImageBitmap {
  readonly close = vi.fn();
  constructor(readonly width: number, readonly height: number) {}
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
let sequence = 0;

function openWithTool(toolName: 'hand' | 'zoom' | 'rotate-view') {
  const documentId = `view-census-${++sequence}`;
  const source = new FakeImageBitmap(800, 600) as unknown as ImageBitmap;
  const layer: Layer = {
    ...createMockLayer({ id: 'base', name: 'base', pos: { x: 0, y: 0, ...size } }),
    bitmap: source,
    source: { kind: 'image', bitmap: source, pos: { x: 0, y: 0, ...size } },
  } as Layer;
  const layers: LayersRecord = { base: layer };
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreProvider, { children: createElement(WorkspaceProvider, { children }) });
  const { result } = renderHook(() => useStore(), { wrapper });

  act(() => {
    result.current[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [{
          id: `open-${documentId}`,
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: 'base',
          documentSource: { layers, size, frame },
        }],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'base',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          toolName,
        },
      },
    });
  });

  const sources: PhotoCensusSources = {
    get store() {
      return result.current[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => [documentId],
  };
  return { result, sources, source };
}

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Add Photo census after an idle view tool', () => {
  it.each(['hand', 'zoom', 'rotate-view'] as const)(
    'refuses %s as unsupported while idle and admits the unchanged photo under Move',
    (toolName) => {
      const { result, sources, source } = openWithTool(toolName);

      const refused = takeOutgoingPhotoCensus(sources);
      expect(refused).toMatchObject({ ok: false, reason: 'unsupported-tool' });
      expect((refused as { detail: string }).detail).toContain(toolName);

      act(() => {
        result.current[1]({ type: 'SET_TOOL_NAME', payload: 'reposition' });
      });

      const admitted = takeOutgoingPhotoCensus(sources);
      expect(admitted).toMatchObject({ ok: true });
      if (!admitted.ok) return;
      expect(admitted.holdings.some((holding) => holding.identity === source)).toBe(true);
    }
  );
});
