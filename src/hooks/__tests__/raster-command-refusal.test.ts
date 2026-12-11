import { describe, expect, it } from 'vitest';
import type { Layer, LayersRecord } from '../../contexts/layer-types.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import {
  canConvertBackgroundLayer,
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

  it('points at Layer from Background when the panel offers it', () => {
    const layer = makeLayer('bg', { isBedrock: true });
    const refusal = rasterCommandRefusal('filter', { layer, layers: only(layer), foreignPreview: false });
    expect(refusal).toEqual({
      code: 'background',
      message:
        'Filter Gallery cannot change the background image. Use Layer from Background in the Layers panel first.',
    });
  });

  it('says plainly that Layer from Background is unavailable with another layer in the document', () => {
    const background = makeLayer('bg', { isBedrock: true });
    const other = makeLayer('other', { order: 1 });
    const refusal = rasterCommandRefusal('curves', {
      layer: background,
      layers: { bg: background, other },
      foreignPreview: false,
    });
    expect(refusal?.code).toBe('background-in-stack');
    expect(refusal?.message).toBe(
      'Curves cannot change the background image, and Layer from Background is only available while it is the only layer.'
    );
  });

  it('asks to show a hidden background before Layer from Background', () => {
    const layer = makeLayer('bg', { isBedrock: true, visible: false });
    expect(rasterCommandRefusal('invert', { layer, layers: only(layer), foreignPreview: false })?.code).toBe(
      'background-hidden'
    );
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
      const layer = makeLayer('a', { pos: { x: 0, y: 0, width: 4100, height: 4100 } });
      const refusal = rasterCommandRefusal(command, { layer, layers: only(layer), foreignPreview: false });
      expect(refusal).toEqual({
        code: 'over-pixel-limit',
        message: `${label} works on layers up to ${MAX_RASTER_SELECTION_PIXELS.toLocaleString()} pixels. This layer has ${(4100 * 4100).toLocaleString()} pixels.`,
      });
    }
  );

  it('accepts a layer at exactly the limit', () => {
    const layer = makeLayer('a', { pos: { x: 0, y: 0, width: 4096, height: 4096 } });
    expect(4096 * 4096).toBe(MAX_RASTER_SELECTION_PIXELS);
    expect(rasterCommandRefusal('invert', { layer, layers: only(layer), foreignPreview: false })).toBeNull();
  });

  it('counts the raster the command would stage, rounded up to whole pixels', () => {
    expect(rasterCommandPixelCount(makeLayer('a', { pos: { x: 0.5, y: 0, width: 10.2, height: 3.1 } }))).toBe(44);
  });

  it('reports the pixel limit before the background rule, because converting would only reach the limit', () => {
    const layer = makeLayer('bg', { isBedrock: true, pos: { x: 0, y: 0, width: 6000, height: 4000 } });
    expect(rasterCommandRefusal('invert', { layer, layers: only(layer), foreignPreview: false })?.code).toBe(
      'over-pixel-limit'
    );
  });

  it('reports the background rule before the lock and the pending preview', () => {
    const layer = makeLayer('bg', { isBedrock: true, locked: true });
    expect(rasterCommandRefusal('invert', { layer, layers: only(layer), foreignPreview: true })?.code).toBe(
      'background'
    );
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
