// PEWORK-1529: an allocation the driver refuses only sets a flag. The runner asks after each texture, so nothing more
// is allocated on top of a failure, and before it reserves the readback.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilterGpuUnavailableError,
  gaussianBlurRgba8Accelerated,
  getWebGL2FilterRunner,
  hasWebGL2FilterRunResources,
  resetWebGL2FilterRunnerForTests,
} from '../webgl2-filter-runner.ts';
import { GL, fakeGl, installCanvas, type FakeGl } from '../../__tests__/fixtures/fake-webgl2.ts';

const INVALID_VALUE = 0x0501;
/** A radius-1 Gaussian allocates: source, weights, pass-1 target, result target, pack target. */
const TEXTURES = 5;

beforeEach(() => resetWebGL2FilterRunnerForTests());
afterEach(() => {
  vi.unstubAllGlobals();
  resetWebGL2FilterRunnerForTests();
});

function install() {
  const gl = fakeGl();
  installCanvas(() => gl);
  getWebGL2FilterRunner();
  const readPixels = vi.fn(gl.readPixels);
  gl.readPixels = readPixels;
  return { gl, readPixels };
}

/** One run, counting the byte buffers reserved during it (the readback is the only one). */
function run() {
  const pixels = new Uint8ClampedArray(4 * 3 * 4);
  const Real = Uint8ClampedArray;
  let buffers = 0;
  vi.stubGlobal(
    'Uint8ClampedArray',
    class extends Real {
      constructor(length: number) {
        super(length);
        buffers += 1;
      }
    }
  );
  let error: unknown = null;
  let output: Uint8ClampedArray | null = null;
  try {
    output = gaussianBlurRgba8Accelerated(pixels, 4, 3, 1).pixels;
  } catch (thrown) {
    error = thrown;
  } finally {
    vi.stubGlobal('Uint8ClampedArray', Real);
  }
  return { output, buffers, reason: error instanceof FilterGpuUnavailableError ? error.reason : error };
}

/** Runs `raise` when the `nth` texture is given its storage. */
function atAllocation(gl: FakeGl, nth: number, raise: () => void) {
  let calls = 0;
  gl.texImage2D = () => {
    calls += 1;
    if (calls === nth) raise();
  };
}

/** Runs `raise` at the `nth` draw. A Gaussian draws three times: horizontal, vertical, pack. */
function atDraw(gl: FakeGl, nth: number, raise: () => void) {
  let calls = 0;
  gl.drawArrays = () => {
    calls += 1;
    if (calls === nth) raise();
  };
}

describe('GPU allocation failure', () => {
  it('a healthy run asks the context once per allocation, plus once on each side of the readback', () => {
    const { gl } = install();

    const { output, buffers, reason } = run();

    expect(reason).toBeNull();
    expect(output).toHaveLength(48);
    expect(buffers).toBe(1);
    expect(gl.calls.createTexture).toBe(TEXTURES);
    // The stale-flag drain, the allocations, before and after the readback. None per draw.
    expect(gl.calls.getError).toBe(1 + TEXTURES + 2);
  });

  it.each(Array.from({ length: TEXTURES }, (_, i) => i + 1))(
    'out of memory at texture %i: nothing more is allocated or read, and each texture is deleted once',
    (nth) => {
      const { gl, readPixels } = install();
      atAllocation(gl, nth, () => gl.options.errors.push(GL.OUT_OF_MEMORY));

      const { output, buffers, reason } = run();

      expect(reason).toBe('out-of-memory');
      expect(output).toBeNull();
      expect(buffers).toBe(0);
      expect(readPixels).not.toHaveBeenCalled();
      expect([gl.calls.createTexture, gl.calls.deleteTexture]).toEqual([nth, nth]);
      expect(hasWebGL2FilterRunResources()).toBe(false);
    }
  );

  it('OUT_OF_MEMORY wins over another flag raised before it', () => {
    const { gl } = install();
    atAllocation(gl, 2, () => gl.options.errors.push(INVALID_VALUE, GL.OUT_OF_MEMORY));

    expect(run().reason).toBe('out-of-memory');
  });

  it('another flag at an allocation is gl-error, and stops there too', () => {
    const { gl } = install();
    atAllocation(gl, 2, () => gl.options.errors.push(INVALID_VALUE));

    expect(run().reason).toBe('gl-error');
    expect(gl.calls.createTexture).toBe(2);
  });

  it('a context lost at an allocation is context-lost, whatever the flags say', () => {
    const { gl } = install();
    atAllocation(gl, 2, () => {
      gl.options.errors.push(GL.OUT_OF_MEMORY);
      gl.options.lost = true;
    });

    expect(run().reason).toBe('context-lost');
  });

  it('a texture the driver will not create leaves the earlier one deleted', () => {
    const { gl } = install();
    const create = gl.createTexture;
    gl.createTexture = (() => (gl.calls.createTexture === 1 ? null : create())) as never;

    expect(run().reason).toBe('gl-error');
    expect(gl.calls.deleteTexture).toBe(1);
  });

  it.each<[string, (gl: FakeGl) => void, string]>([
    ['out of memory', (gl) => void gl.options.errors.push(GL.OUT_OF_MEMORY), 'out-of-memory'],
    ['a lost context', (gl) => void (gl.options.lost = true), 'context-lost'],
    ['an invalid draw', (gl) => void gl.options.errors.push(INVALID_VALUE), 'gl-error'],
  ])('%s at the last draw: the readback is never reserved', (_label, raise, expected) => {
    const { gl, readPixels } = install();
    atDraw(gl, 3, () => raise(gl));

    const { buffers, reason } = run();

    expect(reason).toBe(expected);
    expect(buffers).toBe(0);
    expect(readPixels).not.toHaveBeenCalled();
    expect(gl.calls.deleteTexture).toBe(TEXTURES);
  });

  it('a context lost during the readback gives no pixels', () => {
    const { gl } = install();
    gl.readPixels = () => {
      gl.options.lost = true;
    };

    const { output, reason } = run();

    expect(reason).toBe('context-lost');
    expect(output).toBeNull();
  });
});

// Last: a failed delete leaves the run counted as live for the rest of this module, which is the point.
describe('cleanup that fails', () => {
  function breakDelete(gl: FakeGl) {
    const deleted: unknown[] = [];
    gl.deleteTexture = ((texture: unknown) => {
      deleted.push(texture);
      if (deleted.length === 1) throw new Error('delete failed');
    }) as never;
    return deleted;
  }

  it('does not replace the run’s own failure, and the other textures are still deleted once', () => {
    const { gl } = install();
    const deleted = breakDelete(gl);
    atAllocation(gl, 3, () => gl.options.errors.push(GL.OUT_OF_MEMORY));

    expect(run().reason).toBe('out-of-memory');
    expect(deleted).toHaveLength(3);
    expect(new Set(deleted).size).toBe(3);
    expect(hasWebGL2FilterRunResources()).toBe(true);
  });

  it('does not discard pixels already read back', () => {
    const { gl } = install();
    const deleted = breakDelete(gl);

    const { output, reason } = run();

    expect(reason).toBeNull();
    expect(output).toHaveLength(48);
    expect(deleted).toHaveLength(TEXTURES);
  });
});
