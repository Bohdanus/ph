// Open defect tripwire (PEWORK-2227): a layer preview may rebuild a full-size raster, yet its effect clears the canvas
// and calls the renderer without asking the page for an optional heavy operation.
//
// Real component, renderer and page scope. The preview canvas and OffscreenCanvas are tracked doubles, so a "start" is
// a constructed raster and nothing here measures native memory. `it.fails` states the wanted behaviour; a fix removes
// the `.fails`.
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LayerThumbnail from '../LayerThumbnail.tsx';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import type { Layer, ToolLayerSource } from '../../../contexts/layer-types.ts';
import { openPhysicalScope } from '../../../contexts/open-physical-scope.ts';
import { createMockCanvasContext } from '../../../test/setup.ts';
import { clearTextRasterCache } from '../../../tools/text.ts';

const scope = openPhysicalScope();
let starts: [number, number][] = [];

beforeEach(() => {
  starts = [];
  clearTextRasterCache();
  const Base = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Base {
      constructor(width: number, height: number) {
        super(width, height);
        starts.push([width, height]);
      }
    }
  );
  // One context per canvas, so the preview's clears and draws can be counted.
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const context = contexts.get(this) ?? createMockCanvasContext(this);
    contexts.set(this, context);
    return context;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearTextRasterCache();
});

/** A committed Type layer whose pending canvas is gone, so drawing it rasterizes the text again. */
const typeLayer = (width: number, height: number, text: string): Layer => {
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

// Each size gives a different preview raster, which tells the layers apart.
const first = () => typeLayer(1000, 500, 'HI'); // 48 x 24
const between = () => typeLayer(1000, 800, 'HO'); // 40 x 32
const latest = () => typeLayer(1000, 1000, 'HA'); // 32 x 32

const show = (layer: Layer) => <LayerThumbnail layer={layer} touchReorderEnabled={false} />;

function mount(layer: Layer) {
  const view = render(show(layer));
  const context = (view.getByTestId('layer-thumbnail') as HTMLCanvasElement).getContext('2d')!;
  const clears = vi.mocked(context.clearRect);
  const draws = vi.mocked(context.drawImage);
  return {
    update: (next: Layer) => view.rerender(show(next)),
    context,
    draws,
    work: () => ({ starts: [...starts], clears: clears.mock.calls.length, draws: draws.mock.calls.length }),
    forget: () => {
      starts = [];
      clears.mockClear();
      draws.mockClear();
    },
  };
}

type Busy = { held: () => boolean; end: () => void };

const busyCases: [string, () => Busy][] = [
  [
    'an operation is held',
    () => {
      const result = scope.holdOperation('History');
      if (!('held' in result)) throw new Error(`operation refused: ${result.refused}`);
      return { held: () => scope.operationHeld(), end: () => result.held.release() };
    },
  ],
  [
    'a file is decoding',
    () => {
      const token = Symbol('decode');
      const lane = {};
      if (!scope.hold(token) || !scope.startDecoding(token, 'big.png')) throw new Error('decode refused');
      return {
        held: () => scope.decoding() === 'big.png',
        // As the Open lane ends a custody: release, then tell the others.
        end: () => {
          scope.release(token);
          scope.notifyIdle(lane);
        },
      };
    },
  ],
  [
    'memory debt is owed',
    () => {
      let freed = false;
      scope.retire({}, () => freed);
      return {
        held: () => scope.hasUnsettledMemory(),
        end: () => {
          freed = true;
          scope.retryUnsettledMemory();
        },
      };
    },
  ],
  [
    'a release is executing',
    () => {
      const end = scope.beginRelease();
      return { held: () => scope.releaseExecuting(), end };
    },
  ],
];

describe('layer preview on an idle page', () => {
  it('draws once and leaves the page free', () => {
    const preview = mount(first());

    expect(preview.work()).toEqual({ starts: [[48, 24]], clears: 1, draws: 1 });
    expect(scope.heavyHeld()).toBe(false);
  });

  it('draws the next layer after the renderer threw', () => {
    const preview = mount(first());
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('native refusal');
    preview.draws.mockImplementationOnce(() => {
      throw failure;
    });

    preview.update(between());
    expect(logged.mock.calls).toEqual([['Unable to render layer thumbnail', 'type', failure]]);
    expect(vi.mocked(preview.context.restore).mock.calls.length).toBe(
      vi.mocked(preview.context.save).mock.calls.length
    );

    preview.forget();
    preview.update(latest());
    expect(preview.work()).toEqual({ starts: [[32, 32]], clears: 1, draws: 1 });
    expect(scope.heavyHeld()).toBe(false);
    logged.mockRestore();
  });

  it('writes nothing to the layer it draws', () => {
    const layer = first();
    const { bitmap } = layer;
    const before = JSON.stringify(layer);

    mount(layer).update(layer);

    expect(JSON.stringify(layer)).toBe(before);
    expect(layer.bitmap).toBe(bitmap);
    expect((bitmap as ImageBitmap).close).not.toHaveBeenCalled();
  });
});

describe('layer preview on a busy page', () => {
  // Guards the `it.fails` cases below: a setup that did not hold the page would make them fail for the wrong reason.
  it.each(busyCases)('the page is really held while %s, and free afterwards', async (_, begin) => {
    const busy = begin();
    try {
      expect(busy.held()).toBe(true);
    } finally {
      await act(async () => busy.end());
    }
    expect(busy.held()).toBe(false);
    const release = scope.holdHeavy('after', { optional: true });
    expect(release).not.toBeNull();
    release!();
  });

  for (const [name, begin] of busyCases) {
    it.fails(`waits while ${name}, then draws the latest layer once`, async () => {
      const preview = mount(first());
      preview.forget();
      const busy = begin();
      try {
        preview.update(between());
        preview.update(latest());

        expect(preview.work()).toEqual({ starts: [], clears: 0, draws: 0 });
      } finally {
        await act(async () => busy.end());
      }

      const once = { starts: [[32, 32]], clears: 1, draws: 1 };
      await vi.waitFor(() => expect(preview.work()).toEqual(once));
      await act(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          })
      );
      expect(preview.work()).toEqual(once);
    });
  }
});
