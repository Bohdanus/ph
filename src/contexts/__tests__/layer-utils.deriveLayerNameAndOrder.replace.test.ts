// Goes next to layer-utils.createLayerSource.test.ts (src/contexts/__tests__/). PEWORK-1345 review additions.
//
// deriveLayerNameAndOrder is the one rule that live creation, legacy replay and the durable shadow share. A create
// naming a layer that is already there takes that layer's order; an insertion anchor still decides where a layer goes
// when both are given, and any other id goes on top.
import { describe, expect, it, vi } from 'vitest';

import { deriveLayerNameAndOrder, type LayerOrderRecord } from '../layer-utils.ts';
import { sourceToRuntimeLayer } from '../history-adapter.ts';
import type { ImageLayerSource } from '../layer-types.ts';

const source = (name = 'Background 1'): ImageLayerSource =>
  ({
    kind: 'image',
    bitmap: { width: 4, height: 4, close: vi.fn() } as unknown as ImageBitmap,
    name,
    pos: { x: 0, y: 0, width: 4, height: 4 },
    isBedrock: false,
  }) as ImageLayerSource;

const stack = (): LayerOrderRecord => ({
  bottom: { order: 1, name: 'Background 1' },
  middle: { order: 2, name: 'Blank 2' },
  top: { order: 3, name: 'Blank 3' },
});

describe('deriveLayerNameAndOrder naming an existing layer', () => {
  it('keeps the order of the named layer, wherever it sits, and puts an unknown id on top', () => {
    expect(deriveLayerNameAndOrder(stack(), source(), undefined, 'bottom').order).toBe(1);
    expect(deriveLayerNameAndOrder(stack(), source(), undefined, 'middle').order).toBe(2);
    expect(deriveLayerNameAndOrder(stack(), source(), undefined, 'top').order).toBe(3);
    expect(deriveLayerNameAndOrder(stack(), source(), undefined, 'absent').order).toBe(4);
    expect(deriveLayerNameAndOrder(stack(), source()).order).toBe(4);
  });

  it('lets an insertion anchor decide the order when the id is also there', () => {
    expect(deriveLayerNameAndOrder(stack(), source(), 'bottom', 'top').order).toBe(1.5);
    expect(deriveLayerNameAndOrder(stack(), source(), 'top', 'bottom').order).toBe(4);
  });

  it('is not fooled by ids that are properties of every object', () => {
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(deriveLayerNameAndOrder(stack(), source(), undefined, id).order).toBe(4);
    }
  });

  it('numbers the name from the highest order and skips a name the document already uses', () => {
    expect(deriveLayerNameAndOrder(stack(), source('Background 1'), undefined, 'bottom').name).toBe('Background 1 4');
    const taken = { ...stack(), other: { order: 0, name: 'Background 1 4' } };
    expect(deriveLayerNameAndOrder(taken, source('Background 1'), undefined, 'bottom').name).toBe('Background 1 5');
  });

  it('gives the durable converter the same order and name as the runtime rule for the same id', () => {
    const layers = stack();
    const runtime = deriveLayerNameAndOrder(layers, source(), undefined, 'middle');
    const durable = sourceToRuntimeLayer('middle', source(), layers);
    expect({ name: durable.name, order: durable.order }).toEqual(runtime);
  });
});
