import { afterEach, describe, expect, it, vi } from 'vitest';

import { armCanvasFaults, installFaultCanvas, releaseAttempts } from '../../__tests__/fixtures/canvasFaults.ts';
import { shape } from '../shape.ts';

afterEach(() => {
  armCanvasFaults([]);
  vi.unstubAllGlobals();
});

type Surface = new (width: number, height: number) => { getContext(...args: unknown[]): object | null };

const create = () => {
  const made = installFaultCanvas();
  const run = shape({ size: { width: 8, height: 6 } } as never);
  const args = { toolName: 'shape', figure: 'rectangle', alpha: 1, lineWidth: 2, color: '#000000' };
  const draw = (points: object = {}) => run({ ...args, ...points } as never);
  return { made, draw };
};

describe('the surface the Shape tool makes when it cannot be set up', () => {
  it('is returned whole when nothing fails', () => {
    const { made, draw } = create();
    expect(draw()).toEqual([made[0]]);
    expect(releaseAttempts(made[0]!)).toEqual({ width: 0, height: 0 });
  });

  it('is given back once per side when it has no 2D context, and the failure stands', () => {
    const { made, draw } = create();
    armCanvasFaults([{ kind: 'nullContext', ordinal: 0 }]);
    expect(draw).toThrow(TypeError);
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });

  it('is given back when drawing on it fails, and the first error stands', () => {
    const { made, draw } = create();
    const Base = globalThis.OffscreenCanvas as unknown as Surface;
    const strokeRect = () => {
      throw new Error('stroke refused');
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Base {
        override getContext(...args: unknown[]) {
          const context = super.getContext(...args);
          return context && Object.assign(context, { strokeRect });
        }
      }
    );
    expect(() => draw({ start: { x: 1, y: 1 }, end: { x: 5, y: 4 } })).toThrow('stroke refused');
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });
});
