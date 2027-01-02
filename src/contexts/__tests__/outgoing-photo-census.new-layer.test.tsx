/**
 * PEWORK-2416: the ticket expects the census to refuse a photo after New Layer. It does not: the Layers
 * panel's command leaves a photo the census admits.
 *
 * Mounted Layers panel, real Store and census, with no canvas painted and no second photo decoded. The
 * running app gave the same verdict after New Layer and after one stroke on the new layer, run by hand.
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
        documentId: 'layered',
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
    openDocumentIds: () => ['layered'],
  };
}

const newLayer = () => fireEvent.click(screen.getByTestId('layers-new-layer-button'));

beforeEach(() => {
  vi.stubGlobal('ImageBitmap', PlainBitmap);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the census and a new layer', () => {
  it('control: the opened photo is admitted', () => {
    expect(takeOutgoingPhotoCensus(openPhoto())).toMatchObject({ ok: true });
  });

  it('admits the photo after New Layer, with one blank layer and one History entry more', () => {
    const sources = openPhoto();

    newLayer();

    const state = live();
    const added = Object.values(state.layers).filter((layer) => layer.id !== 'a');
    expect(added).toHaveLength(1);
    expect(state.activeLayerId).toBe(added[0].id);
    expect(state.history).toHaveLength(2);
    expect(takeOutgoingPhotoCensus(sources)).toMatchObject({ ok: true });
  });
});
