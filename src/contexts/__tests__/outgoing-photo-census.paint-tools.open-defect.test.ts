/**
 * PEWORK-2414: the existing outgoing-photo census rejects a settled retained
 * paint layer whenever Brush or Pencil remains selected. This is a qualification
 * witness only; it does not widen the runtime allowlist.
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
  constructor(
    readonly width: number,
    readonly height: number
  ) {}
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
let sequence = 0;
const bitmap = () => new FakeImageBitmap(800, 600) as unknown as ImageBitmap;

function paintLayer(id: string, toolName: 'brush' | 'pencil', source: BitmapSource): Layer {
  return {
    ...createMockLayer({ id, name: id, pos: { x: 0, y: 0, ...size } }),
    bitmap: source,
    source: {
      kind: 'tool',
      args: { toolName, size: 12, hardness: 50, opacity: 100 },
      pos: { x: 0, y: 0, ...size },
    },
    operations: [],
  } as Layer;
}

function openPaint(toolName: 'brush' | 'pencil') {
  const documentId = `paint-census-${++sequence}`;
  const source = bitmap();
  const layers: LayersRecord = { base: paintLayer('base', toolName, source) };
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreProvider, { children: createElement(WorkspaceProvider, { children }) });
  const { result } = renderHook(() => useStore(), { wrapper });

  act(() => {
    result.current[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `open-${documentId}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size, frame },
          },
        ],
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Add Photo census after an accepted retained paint edit', () => {
  it.each(['brush', 'pencil'] as const)(
    'keeps %s refusal explicit while the same accepted layer is admissible after switching to Move',
    (toolName) => {
      const { result, sources, source } = openPaint(toolName);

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
      expect(admitted.totals.photo['gpu-or-display']).toBeGreaterThan(0);
    }
  );
});
