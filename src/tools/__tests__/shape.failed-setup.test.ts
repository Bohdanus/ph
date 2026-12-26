import { afterEach, describe, expect, it, vi } from 'vitest';

import { armCanvasFaults, installFaultCanvas, releaseAttempts } from '../../__tests__/fixtures/canvasFaults.ts';
import { shape } from '../shape.ts';

afterEach(() => {
  armCanvasFaults([]);
  vi.unstubAllGlobals();
});

const create = () => {
  const made = installFaultCanvas();
  const run = shape({ size: { width: 8, height: 6 } } as never);
  const draw = () => run({ toolName: 'shape', figure: 'rectangle', alpha: 1, lineWidth: 2 } as never);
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
});
