import { describe, expect, it, vi } from 'vitest';

import { DocumentPresentationScope } from '../layer-presentation.ts';
import { AssetRegistry } from '../asset-registry.ts';
import type { BitmapSource } from '../general-types.ts';

const bitmap = (close = vi.fn()) => ({ width: 4, height: 4, close }) as unknown as BitmapSource;

describe('disposal with throwing resources', () => {
  it.each([0, 1, 2])('attempts all presentation releases when release %i throws', (failure) => {
    const scope = new DocumentPresentationScope();
    const error = new Error('close');
    const close = [0, 1, 2].map((i) =>
      vi.fn(() => {
        if (i === failure) throw error;
      })
    );
    for (const fn of close) scope.trackPublished('doc', bitmap(fn));
    expect(() => scope.releaseDocument('doc')).toThrow(error);
    scope.releaseDocument('doc');
    for (const fn of close) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('disposes later documents even when an earlier bitmap throws', () => {
    const registry = new AssetRegistry();
    const error = new Error('close');
    const first = vi.fn(() => {
      throw error;
    });
    const second = vi.fn();
    registry.registerBaseline('a', bitmap(first));
    registry.registerBaseline('b', bitmap(second));
    expect(() => registry.shutdown()).toThrow(error);
    registry.shutdown();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('surfaces multiple failures after attempting all releases', () => {
    const scope = new DocumentPresentationScope();
    const first = new Error('first');
    const second = new Error('second');
    scope.trackPublished(
      'a',
      bitmap(
        vi.fn(() => {
          throw first;
        })
      )
    );
    scope.trackPublished(
      'b',
      bitmap(
        vi.fn(() => {
          throw second;
        })
      )
    );
    try {
      scope.dispose();
      throw new Error('expected disposal failure');
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([first, second]);
    }
  });
});
