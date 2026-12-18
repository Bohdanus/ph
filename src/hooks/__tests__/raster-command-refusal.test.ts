import { describe, expect, it } from 'vitest';
import type { Layer, LayersRecord } from '../../contexts/layer-types.ts';
import { MAX_RASTER_FILTER_PIXELS } from '../../util/raster-filter-limit.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import { findToolProcessor } from '../../tools/toolProcessors.ts';
import {
  FILTER_DIALOG_CPU_MAX_PIXELS,
  canConvertBackgroundLayer,
  filterDialogGpuRefusal,
  rasterCommandFailure,
  rasterCommandPixelCount,
  rasterCommandRefusal,
  type RasterCommand,
} from '../raster-command-refusal.ts';

const bitmap = { width: 10, height: 10 } as unknown as Layer['bitmap'];

function makeLayer(id: string, overrides: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    bitmap,
    tmpCanvas: null,
    isBedrock: false,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: 10, height: 10 },
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
}

const only = (layer: Layer): LayersRecord => ({ [layer.id]: layer });
const COMMANDS: readonly [RasterCommand, string][] = [
  ['invert', 'Invert'],
  ['curves', 'Curves'],
  ['filter', 'Filter Gallery'],
];

describe('rasterCommandRefusal', () => {
  it.each(COMMANDS)('lets %s run on an ordinary, unlocked layer with pixels', (command) => {
    const layer = makeLayer('a');
    expect(rasterCommandRefusal(command, { layer, layers: only(layer), foreignPreview: false })).toBeNull();
  });

  it.each(COMMANDS)('names %s in every reason', (command, label) => {
    const layer = makeLayer('a', { locked: true });
    expect(rasterCommandRefusal(command, { layer, layers: only(layer), foreignPreview: false })?.message).toContain(
      label
    );
  });

  it('asks for a layer when there is none', () => {
    expect(rasterCommandRefusal('invert', { layer: undefined, layers: {}, foreignPreview: false })).toEqual({
      code: 'no-layer',
      message: 'Invert needs an active layer. Select one in the Layers panel.',
    });
  });

  it('says so when the layer has no pixels', () => {
    const layer = makeLayer('a', { bitmap: null, tmpCanvas: null });
    expect(rasterCommandRefusal('invert', { layer, layers: only(layer), foreignPreview: false })?.code).toBe(
      'no-pixels'
    );
  });

  it.each(COMMANDS)('lets %s edit the background (bedrock) layer in place, as the only layer', (command) => {
    const layer = makeLayer('bg', { isBedrock: true });
    expect(rasterCommandRefusal(command, { layer, layers: only(layer), foreignPreview: false })).toBeNull();
  });

  it.each(COMMANDS)('lets %s edit the background with another layer in the document', (command) => {
    const background = makeLayer('bg', { isBedrock: true });
    const other = makeLayer('other', { order: 1 });
    expect(
      rasterCommandRefusal(command, { layer: background, layers: { bg: background, other }, foreignPreview: false })
    ).toBeNull();
  });

  it.each(COMMANDS)('lets %s edit a hidden background', (command) => {
    const layer = makeLayer('bg', { isBedrock: true, visible: false });
    expect(rasterCommandRefusal(command, { layer, layers: only(layer), foreignPreview: false })).toBeNull();
  });

  it('refuses a locked layer', () => {
    const layer = makeLayer('a', { locked: true });
    expect(rasterCommandRefusal('curves', { layer, layers: only(layer), foreignPreview: false })).toEqual({
      code: 'locked',
      message: 'Curves cannot change a locked layer. Unlock it in the Layers panel first.',
    });
  });

  it("refuses a layer holding another tool's uncommitted preview", () => {
    const layer = makeLayer('a');
    expect(rasterCommandRefusal('invert', { layer, layers: only(layer), foreignPreview: true })?.code).toBe(
      'pending-preview'
    );
  });

  it.each(COMMANDS)(
    'states the pixel limit and the layer size for %s, from the registered staging budget',
    (command, label) => {
      const layer = makeLayer('a', { pos: { x: 0, y: 0, width: 5001, height: 5000 } });
      const refusal = rasterCommandRefusal(command, { layer, layers: only(layer), foreignPreview: false });
      expect(refusal).toEqual({
        code: 'over-pixel-limit',
        message: `${label} works on layers up to ${MAX_RASTER_FILTER_PIXELS.toLocaleString()} pixels. This layer has ${(5001 * 5000).toLocaleString()} pixels.`,
      });
    }
  );

  it.each(COMMANDS)('registers the whole-layer budget for %s, apart from the selection mask bound', (command) => {
    expect(findToolProcessor(command)?.maxStagingPixelCount).toBe(MAX_RASTER_FILTER_PIXELS);
    expect(MAX_RASTER_FILTER_PIXELS).toBe(25_000_000);
    // The mask bound is not raised with it: a mask is a byte per pixel kept in history.
    expect(MAX_RASTER_SELECTION_PIXELS).toBe(16_777_216);
  });

  it.each(COMMANDS)('accepts %s on a layer at exactly the limit and refuses one pixel above it', (command) => {
    const atLimit = makeLayer('a', { pos: { x: 0, y: 0, width: 5000, height: 5000 } });
    expect(5000 * 5000).toBe(MAX_RASTER_FILTER_PIXELS);
    expect(rasterCommandRefusal(command, { layer: atLimit, layers: only(atLimit), foreignPreview: false })).toBeNull();

    // 25,000,001 = 13 x 1,923,077, a layer one pixel past the limit rather than a convenient round size.
    const onePast = makeLayer('b', { pos: { x: 0, y: 0, width: 1_923_077, height: 13 } });
    expect(1_923_077 * 13).toBe(MAX_RASTER_FILTER_PIXELS + 1);
    const refusal = rasterCommandRefusal(command, { layer: onePast, layers: only(onePast), foreignPreview: false });
    expect(refusal?.code).toBe('over-pixel-limit');
    expect(refusal?.message).toContain(`${MAX_RASTER_FILTER_PIXELS.toLocaleString()} pixels`);
    expect(refusal?.message).toContain(`${(MAX_RASTER_FILTER_PIXELS + 1).toLocaleString()} pixels.`);
  });

  it.each([
    ['6000 x 4000', 6000, 4000],
    ['6016 x 4016', 6016, 4016],
    ['a wide, thin 25000 x 1000', 25_000, 1000],
  ])('takes a %s layer whole', (_label, width, height) => {
    const layer = makeLayer('a', { pos: { x: 0, y: 0, width, height } });
    for (const [command] of COMMANDS) {
      expect(rasterCommandRefusal(command, { layer, layers: only(layer), foreignPreview: false })).toBeNull();
    }
  });

  describe('inside a selection', () => {
    const big = makeLayer('a', { pos: { x: 0, y: 0, width: 6000, height: 4000 } });

    it.each(COMMANDS)(
      'keeps the selection mask bound for %s, with a reason that says how to proceed',
      (command, label) => {
        expect(
          rasterCommandRefusal(command, { layer: big, layers: only(big), foreignPreview: false, hasSelection: true })
        ).toEqual({
          code: 'selection-over-pixel-limit',
          message: `${label} inside a selection works on layers up to ${MAX_RASTER_SELECTION_PIXELS.toLocaleString()} pixels. This layer has ${(6000 * 4000).toLocaleString()} pixels. Deselect to apply it to the whole layer.`,
        });
      }
    );

    it('lets the same layer through once the selection is gone', () => {
      expect(rasterCommandRefusal('invert', { layer: big, layers: only(big), foreignPreview: false })).toBeNull();
      expect(
        rasterCommandRefusal('invert', { layer: big, layers: only(big), foreignPreview: false, hasSelection: false })
      ).toBeNull();
    });

    it('accepts a layer at exactly the mask bound', () => {
      const atBound = makeLayer('a', { pos: { x: 0, y: 0, width: 4096, height: 4096 } });
      expect(4096 * 4096).toBe(MAX_RASTER_SELECTION_PIXELS);
      expect(
        rasterCommandRefusal('curves', {
          layer: atBound,
          layers: only(atBound),
          foreignPreview: false,
          hasSelection: true,
        })
      ).toBeNull();
      const onePast = makeLayer('b', { pos: { x: 0, y: 0, width: 4097, height: 4096 } });
      expect(
        rasterCommandRefusal('curves', {
          layer: onePast,
          layers: only(onePast),
          foreignPreview: false,
          hasSelection: true,
        })?.code
      ).toBe('selection-over-pixel-limit');
    });

    it.each(COMMANDS)(
      'refuses %s on a layer one pixel past the mask bound, not only one that is far past it',
      (command) => {
        // 257 x 65,281 = 16,777,217 = MAX_RASTER_SELECTION_PIXELS + 1 exactly (4097 x 4096 is 4,096 pixels over).
        const onePast = makeLayer('b', { pos: { x: 0, y: 0, width: 257, height: 65_281 } });
        expect(257 * 65_281).toBe(MAX_RASTER_SELECTION_PIXELS + 1);
        expect(
          rasterCommandRefusal(command, {
            layer: onePast,
            layers: only(onePast),
            foreignPreview: false,
            hasSelection: true,
          })?.code
        ).toBe('selection-over-pixel-limit');
        expect(
          rasterCommandRefusal(command, { layer: onePast, layers: only(onePast), foreignPreview: false })
        ).toBeNull();
      }
    );

    it.each(COMMANDS)(
      'applies the mask bound to the Background too: %s inside a selection on a 6000 x 4000 one',
      (command) => {
        const background = makeLayer('bg', { isBedrock: true, pos: { x: 0, y: 0, width: 6000, height: 4000 } });
        expect(
          rasterCommandRefusal(command, {
            layer: background,
            layers: only(background),
            foreignPreview: false,
            hasSelection: true,
          })?.code
        ).toBe('selection-over-pixel-limit');
        expect(
          rasterCommandRefusal(command, { layer: background, layers: only(background), foreignPreview: false })
        ).toBeNull();
      }
    );

    it('reports the whole-layer limit first when the layer is past it too', () => {
      const huge = makeLayer('a', { pos: { x: 0, y: 0, width: 5001, height: 5000 } });
      expect(
        rasterCommandRefusal('filter', { layer: huge, layers: only(huge), foreignPreview: false, hasSelection: true })
          ?.code
      ).toBe('over-pixel-limit');
    });

    it('is answered before a lock, so the reason that decides whether the command can run at all comes first', () => {
      const locked = makeLayer('a', { locked: true, pos: { x: 0, y: 0, width: 6000, height: 4000 } });
      expect(
        rasterCommandRefusal('invert', {
          layer: locked,
          layers: only(locked),
          foreignPreview: false,
          hasSelection: true,
        })?.code
      ).toBe('selection-over-pixel-limit');
    });
  });

  it('counts the raster the command would stage, rounded up to whole pixels', () => {
    expect(rasterCommandPixelCount(makeLayer('a', { pos: { x: 0.5, y: 0, width: 10.2, height: 3.1 } }))).toBe(44);
  });

  it('applies the pixel limit to the background as to any layer', () => {
    const layer = makeLayer('bg', { isBedrock: true, pos: { x: 0, y: 0, width: 5001, height: 5000 } });
    expect(rasterCommandRefusal('invert', { layer, layers: only(layer), foreignPreview: false })?.code).toBe(
      'over-pixel-limit'
    );
    const camera = makeLayer('bg', { isBedrock: true, pos: { x: 0, y: 0, width: 6000, height: 4000 } });
    expect(rasterCommandRefusal('invert', { layer: camera, layers: only(camera), foreignPreview: false })).toBeNull();
  });

  it('applies the lock and the pending preview to the background as to any layer', () => {
    const locked = makeLayer('bg', { isBedrock: true, locked: true });
    expect(rasterCommandRefusal('invert', { layer: locked, layers: only(locked), foreignPreview: true })?.code).toBe(
      'locked'
    );
    const unlocked = makeLayer('bg', { isBedrock: true });
    expect(
      rasterCommandRefusal('invert', { layer: unlocked, layers: only(unlocked), foreignPreview: true })?.code
    ).toBe('pending-preview');
  });
});

describe('rasterCommandFailure', () => {
  it.each([
    ['nothing-to-apply', 'Curves has nothing to apply yet.'],
    ['stage-failed', "Curves could not read this layer's pixels. Nothing was changed."],
    ['preview-failed', 'Curves could not preview on this layer.'],
    ['commit-refused', 'Curves could not be applied to this layer. Nothing was changed.'],
  ] as const)('words %s', (code, message) => {
    expect(rasterCommandFailure('curves', code)).toEqual({ code, message });
  });
});

describe('canConvertBackgroundLayer', () => {
  it('is true only for a visible background that is the only layer', () => {
    const background = makeLayer('bg', { isBedrock: true });
    expect(canConvertBackgroundLayer(background, only(background))).toBe(true);
    expect(canConvertBackgroundLayer({ ...background, visible: false }, only(background))).toBe(false);
    expect(canConvertBackgroundLayer(background, { bg: background, other: makeLayer('other') })).toBe(false);
    expect(canConvertBackgroundLayer(makeLayer('a'), only(makeLayer('a')))).toBe(false);
    expect(canConvertBackgroundLayer(null, {})).toBe(false);
  });
});

describe('filterDialogGpuRefusal', () => {
  const label = 'Gaussian Blur';

  it('allows any size while WebGL2 can run', () => {
    expect(filterDialogGpuRefusal({ pixels: 16_000_000, gpuAvailable: true }, label)).toBeNull();
  });

  it('allows the CPU reference up to the limit, inclusive, without WebGL2', () => {
    expect(FILTER_DIALOG_CPU_MAX_PIXELS).toBe(65_536);
    expect(filterDialogGpuRefusal({ pixels: 65_536, gpuAvailable: false }, label)).toBeNull();
    expect(filterDialogGpuRefusal({ pixels: 1, gpuAvailable: false }, label)).toBeNull();
  });

  it('refuses one pixel over the limit without WebGL2, naming the reason and the sizes', () => {
    expect(filterDialogGpuRefusal({ pixels: 65_537, gpuAvailable: false }, label)).toEqual({
      code: 'needs-gpu',
      message: `Gaussian Blur needs WebGL2 on layers over ${(65_536).toLocaleString()} pixels, and WebGL2 is not available in this browser right now. This layer has ${(65_537).toLocaleString()} pixels. Nothing was changed.`,
    });
  });

  // PEWORK-325 (review of PEWORK-245): the runner takes a raster only when both sides fit the GPU's texture limit;
  // a long narrow layer falls back to the CPU reference with WebGL2 reported available, and froze the page.
  it('refuses a raster whose side is over the GPU texture limit, though WebGL2 runs', () => {
    const refused = filterDialogGpuRefusal(
      { pixels: 20_000 * 100, gpuAvailable: true, width: 20_000, height: 100, gpuMaxSide: 16_384 },
      label
    );
    expect(refused?.code).toBe('needs-gpu');
    expect(refused?.message).toContain('16,384');
    expect(refused?.message).toContain('Nothing was changed.');
    expect(
      filterDialogGpuRefusal(
        { pixels: 100 * 20_000, gpuAvailable: true, width: 100, height: 20_000, gpuMaxSide: 16_384 },
        label
      )?.code
    ).toBe('needs-gpu');
  });

  // PEWORK-245 follow-up: a caller that gives only one side must get a refusal, not a TypeError from a non-null assertion.
  it('refuses with only one side given instead of throwing', () => {
    const onlyHeight = filterDialogGpuRefusal(
      { pixels: 20_000 * 100, gpuAvailable: true, height: 20_000, gpuMaxSide: 16_384 },
      label
    );
    expect(onlyHeight?.code).toBe('needs-gpu');
    expect(onlyHeight?.message).toContain('20,000');
    const onlyWidth = filterDialogGpuRefusal(
      { pixels: 20_000 * 100, gpuAvailable: true, width: 20_000, gpuMaxSide: 16_384 },
      label
    );
    expect(onlyWidth?.code).toBe('needs-gpu');
    expect(onlyWidth?.message).toContain('20,000');
  });

  it('allows a raster whose sides fit the GPU texture limit, at the limit inclusive, and a small raster either way', () => {
    expect(
      filterDialogGpuRefusal(
        { pixels: 16_384 * 16, gpuAvailable: true, width: 16_384, height: 16, gpuMaxSide: 16_384 },
        label
      )
    ).toBeNull();
    expect(
      filterDialogGpuRefusal(
        { pixels: 4_000 * 3_000, gpuAvailable: true, width: 4_000, height: 3_000, gpuMaxSide: 16_384 },
        label
      )
    ).toBeNull();
    // Small enough for the CPU reference: not refused even when a side is over the limit.
    expect(
      filterDialogGpuRefusal(
        { pixels: 20_000 * 2, gpuAvailable: true, width: 20_000, height: 2, gpuMaxSide: 8_192 },
        label
      )
    ).toBeNull();
    // A caller that does not say the sides keeps the old answer.
    expect(filterDialogGpuRefusal({ pixels: 2_000_000, gpuAvailable: true }, label)).toBeNull();
  });

  it('takes the limit it is given', () => {
    expect(filterDialogGpuRefusal({ pixels: 101, gpuAvailable: false }, label, 100)?.code).toBe('needs-gpu');
    expect(filterDialogGpuRefusal({ pixels: 100, gpuAvailable: false }, label, 100)).toBeNull();
  });
});
