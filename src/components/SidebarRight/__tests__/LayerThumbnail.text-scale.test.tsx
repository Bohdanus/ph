/** PEWORK-2225: a Type layer thumbnail rasterizes its text at the size it is shown, not at the size of the layer. */
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import type { Layer, ToolLayerSource } from '../../../contexts/layer-types.ts';
import { clearTextRasterCache } from '../../../tools/text.ts';
import LayerThumbnail from '../LayerThumbnail.tsx';

let made: [number, number][] = [];

beforeEach(() => {
  made = [];
  clearTextRasterCache();
  const Base = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Base {
      constructor(width: number, height: number) {
        super(width, height);
        made.push([width, height]);
      }
    }
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearTextRasterCache();
});

/** A committed Type layer whose pending canvas has been promoted away. */
const typeLayer = (width: number, height: number, text = 'HI'): Layer => {
  const pos = { x: 30, y: 40, width, height };
  const source: ToolLayerSource = {
    kind: 'tool',
    pos,
    backingScale: 2,
    args: { toolName: 'text', text, kind: 'point', color: '#ff0000', fontSize: 80 } as ToolLayerSource['args'],
  };
  return createMockLayer({
    id: 'type',
    pos,
    source,
    tmpCanvas: null,
    bitmap: { width: width * 2, height: height * 2, close: vi.fn() } as unknown as ImageBitmap,
  });
};

const show = (layer: Layer) => <LayerThumbnail layer={layer} touchReorderEnabled={false} />;

describe('Type layer thumbnail', () => {
  it.each<[string, number, number, [number, number]]>([
    ['a 12 MP layer', 4000, 3000, [43, 32]],
    ['a wide layer', 1000, 500, [48, 24]],
    ['a layer smaller than the thumbnail', 12, 8, [12, 8]],
  ])('rasterizes %s no larger than it is shown', (_, width, height, size) => {
    const view = render(show(typeLayer(width, height)));

    expect(made).toEqual([size]);
    view.unmount();
  });

  it('reuses the small raster for an unchanged layer and makes a new one when the text changes', () => {
    const view = render(show(typeLayer(1000, 500)));
    view.rerender(show(typeLayer(1000, 500)));

    expect(made).toEqual([[48, 24]]);

    view.rerender(show(typeLayer(1000, 500, 'HO')));

    expect(made).toEqual([
      [48, 24],
      [48, 24],
    ]);
  });

  it('draws a pending canvas as it is, without rasterizing the text', () => {
    const pending = { width: 2000, height: 1000 } as unknown as OffscreenCanvas;

    render(show({ ...typeLayer(1000, 500), tmpCanvas: pending }));

    expect(made).toEqual([]);
  });
});
