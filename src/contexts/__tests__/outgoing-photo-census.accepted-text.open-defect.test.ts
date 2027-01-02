/**
 * PEWORK-2420: source-level census witness for the accepted Text cache boundary.
 *
 * The current Add Photo census refuses while Text remains selected, even when
 * the cached raster has settled. The same cache backing is counted as workspace
 * memory once the current tool is Move. This is qualification evidence only: it
 * does not claim a native committed-Text journey or widen the runtime allowlist.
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
import { clearTextRasterCache, text, type TextToolArgs } from '../../tools/text.ts';
import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

class FakeImageBitmap {
  readonly close = vi.fn();
  constructor(
    readonly width: number,
    readonly height: number
  ) {}
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const bitmap = () => new FakeImageBitmap(800, 600) as unknown as ImageBitmap;
let sequence = 0;

function imageLayer(id: string, source: BitmapSource): Layer {
  return {
    ...createMockLayer({ id, name: id, pos: { x: 0, y: 0, ...size } }),
    bitmap: source,
    source: { kind: 'image', bitmap: source, pos: { x: 0, y: 0, ...size } },
    operations: [],
  } as Layer;
}

function openText() {
  const documentId = `text-census-${++sequence}`;
  const source = bitmap();
  const layers: LayersRecord = { base: imageLayer('base', source) };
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
          toolName: 'text',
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
  installTrackedCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearTextRasterCache();
});

describe('Add Photo census after accepted Text raster settlement', () => {
  it('refuses selected Text but counts the settled cache backing after switching to Move', () => {
    const { result, sources, source } = openText();
    const textArgs = {
      toolName: 'text',
      text: 'settled',
      fontFamily: 'serif',
      fontSize: 12,
      color: '#102030',
    } as TextToolArgs;
    const cachedRaster = text({ size: { width: 11, height: 3 } })(textArgs)[0];

    const refused = takeOutgoingPhotoCensus(sources);
    expect(refused).toMatchObject({ ok: false, reason: 'unsupported-tool' });
    expect((refused as { detail: string }).detail).toContain('text');

    act(() => {
      result.current[1]({ type: 'SET_TOOL_NAME', payload: 'reposition' });
    });

    const admitted = takeOutgoingPhotoCensus(sources);
    expect(admitted).toMatchObject({ ok: true });
    if (!admitted.ok) return;
    expect(admitted.holdings.some((holding) => holding.identity === cachedRaster)).toBe(true);
    expect(admitted.totals.workspace['gpu-or-display']).toBeGreaterThanOrEqual(11 * 3 * 4);
    expect(admitted.holdings.some((holding) => holding.identity === source)).toBe(true);
  });
});
