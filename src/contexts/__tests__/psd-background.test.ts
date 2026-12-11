import { describe, expect, it } from 'vitest';

import { psdBackgroundMarker, psdLayerOrder, readPsdBackgroundMarker } from '../psd-background.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';

/** PEWORK-259: the autosave record's versioned Background marker. */

const layer = (id: string, order: number, isBedrock = false) =>
  ({ id, name: id, order, isBedrock, locked: false }) as unknown as Layer;
const record = (...layers: Layer[]): LayersRecord => Object.fromEntries(layers.map((entry) => [entry.id, entry]));

describe('psdBackgroundMarker', () => {
  it('names the Background’s position in the bottom-first order `savePsd` writes', () => {
    const layers = record(layer('top', 7), layer('background', 0, true), layer('middle', 3));

    expect(psdLayerOrder(layers).map(({ id }) => id)).toEqual(['background', 'middle', 'top']);
    expect(psdBackgroundMarker(layers)).toEqual({ version: 1, layerCount: 3, backgroundIndex: 0 });
  });

  it('names no layer in a document without a Background, whatever its layers are called or locked', () => {
    const named = { ...layer('ordinary', 0), name: 'Background', locked: true } as Layer;

    expect(psdBackgroundMarker(record(named, layer('top', 1)))).toBeUndefined();
    expect(psdBackgroundMarker({})).toBeUndefined();
  });
});

describe('readPsdBackgroundMarker', () => {
  it('reads a version 1 marker', () => {
    expect(readPsdBackgroundMarker({ version: 1, layerCount: 2, backgroundIndex: 1 })).toEqual({
      version: 1,
      layerCount: 2,
      backgroundIndex: 1,
    });
  });

  it.each([
    ['a record without a marker', undefined],
    ['null', null],
    ['a string', 'background'],
    ['an unknown version', { version: 2, layerCount: 1, backgroundIndex: 0 }],
    ['an index past the last layer', { version: 1, layerCount: 1, backgroundIndex: 1 }],
    ['a negative index', { version: 1, layerCount: 1, backgroundIndex: -1 }],
    ['no layers', { version: 1, layerCount: 0, backgroundIndex: 0 }],
    ['a fractional index', { version: 1, layerCount: 2, backgroundIndex: 0.5 }],
    ['a numeric string', { version: 1, layerCount: '1', backgroundIndex: 0 }],
    [
      'an accessor',
      Object.defineProperty({ version: 1, layerCount: 1 }, 'backgroundIndex', { get: () => 0, enumerable: true }),
    ],
  ])('ignores %s', (_label, value) => {
    expect(readPsdBackgroundMarker(value)).toBeUndefined();
  });
});
