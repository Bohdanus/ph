/**
 * PEWORK-2433: a photo stays admitted after opacity, blend, visibility and lock are changed from the Layers
 * panel, and the census holds the same pixels as before.
 *
 * Mounted Layers panel, real Store and census. No canvas is painted and no second photo is decoded, so this
 * says nothing about how the properties look.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import LayersTab from '@/components/SidebarRight/LayersTab.tsx';
import { OPEN_DOCUMENT_ACTION } from '@/util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';

vi.mock('@/contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({
    toolArgs: { toolName: 'move' },
    getToolArgs: () => ({ toolName: 'move' }),
    setToolArgs: () => undefined,
  }),
}));

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };

let api: ReturnType<typeof useStore>;
function Harness() {
  const current = useStore();
  useEffect(() => {
    api = current;
  });
  return <LayersTab />;
}

const live = () => api[0].getCurrentState();

// A class standing in for ImageBitmap: the census refuses the shared mock bitmap, which carries a function.
class PlainBitmap {
  readonly width = size.width;
  readonly height = size.height;
  close() {}
}

function openPhoto(): PhotoCensusSources {
  render(
    <StoreProvider>
      <Harness />
    </StoreProvider>
  );
  const bitmap = new PlainBitmap() as unknown as ImageBitmap;
  const layers = {
    a: {
      ...createMockLayer({ id: 'a', name: 'Photo', order: 0, isBedrock: false, pos: frame }),
      bitmap,
      source: { kind: 'image' as const, bitmap, pos: frame },
    },
  };
  act(() =>
    api[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'properties',
        history: [
          { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'a',
          hasImage: true,
          totalSize: size,
          documentFrame: frame,
          fileName: 'a.png',
        },
      },
    })
  );
  return {
    get store() {
      return api[0];
    },
    registry: getAssetRegistry(),
    openDocumentIds: () => ['properties'],
  };
}

function admitted(sources: PhotoCensusSources) {
  const census = takeOutgoingPhotoCensus(sources);
  if (!census.ok) throw new Error(`${census.reason}: ${census.detail}`);
  return census;
}

const slide = (value: string) => {
  const input = screen.getByLabelText('Layer opacity');
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
};

const changes: [string, () => void, Record<string, unknown>][] = [
  ['opacity', () => slide('40'), { opacity: 0.4 }],
  [
    'blend mode',
    () => fireEvent.change(screen.getByLabelText('Blend mode for Photo'), { target: { value: 'multiply' } }),
    { blendMode: 'multiply' },
  ],
  ['hiding the layer', () => fireEvent.click(screen.getByLabelText('Hide layer')), { visible: false }],
  ['locking the layer', () => fireEvent.click(screen.getByLabelText('Lock Photo')), { locked: true }],
];

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', PlainBitmap);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the census after a layer property change', () => {
  it.each(changes)('admits the photo after %s, holding the same pixels', (_label, change, accepted) => {
    const sources = openPhoto();
    const before = admitted(sources);

    change();

    expect(live().layers.a).toMatchObject(accepted);
    expect(live().layers.a!.operations ?? []).toHaveLength(0);
    expect(live().history).toHaveLength(2);
    const after = admitted(sources);
    expect(before.holdings.length).toBeGreaterThan(0);
    expect(after.holdings).toHaveLength(before.holdings.length);
    for (const [index, holding] of after.holdings.entries()) {
      expect(holding.identity).toBe(before.holdings[index]!.identity);
      expect(holding.bytes).toBe(before.holdings[index]!.bytes);
    }
  });

  it('admits the photo after all of them in turn, and after showing and unlocking it again', () => {
    const sources = openPhoto();

    for (const [, change] of changes.slice(0, 3)) change();
    fireEvent.click(screen.getByLabelText('Show layer'));
    fireEvent.click(screen.getByLabelText('Lock Photo'));
    fireEvent.click(screen.getByLabelText('Unlock Photo'));

    expect(live().layers.a).toMatchObject({ opacity: 0.4, blendMode: 'multiply', visible: true, locked: false });
    expect(live().history).toHaveLength(7);
    expect(admitted(sources).holdings.length).toBeGreaterThan(0);
  });
});
