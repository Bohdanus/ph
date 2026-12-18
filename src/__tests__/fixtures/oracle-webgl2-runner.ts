import { reduceColorFringingInt } from '../../filters/defringe-int.ts';
import { applyFilterStackCpu, type FilterStack } from '../../filters/filter-stack.ts';
import type { ReduceColorFringingParams } from '../../filters/reduce-color-fringing.ts';
import { gaussianBlurRgba8 } from '../../filters/gaussian.ts';
import { invertPixels } from '../../tools/invert.ts';
import type { WebGL2FilterRunner } from '../../filters/webgl2-filter-runner.ts';

/**
 * A stand-in for the WebGL2 runner in jsdom, which has no GPU (PEWORK-1027). Filters with a GPU form
 * run on the GPU only, so a test that drives the filter processor through a dialog, the gallery or
 * replay needs a runner; this one answers each runner method with its CPU oracle. That the real
 * runner's bytes equal these oracles is proven elsewhere: the shader transcriptions in
 * `webgl2-gaussian.test.ts` and the Chrome specs (`e2e/filter-gaussian-webgl2.spec.ts`); for `defringe`
 * (PEWORK-1039), `webgl2-defringe.test.ts` (the shader translated and run on a software context).
 *
 * Install it inside `vi.mock('…/webgl2-filter-runner.ts', async (importOriginal) => …)` as
 * `getWebGL2FilterRunner: () => oracleWebGL2Runner(actual)`, passing the real module (this file does
 * not import it, so the mock factory does not import the module it is mocking). It is test code: the
 * only place outside the oracle definitions that calls them for a GPU-form filter.
 */
export function oracleWebGL2Runner(
  runnerModule: Readonly<{ INVERT_FRAGMENT_SHADER: string }>,
  maxTextureSize = 16384
): WebGL2FilterRunner {
  const runner = {
    contextLost: false,
    maxTextureSize,
    run: (pixels: Uint8ClampedArray, _width: number, _height: number, stack: FilterStack, mask: Uint8Array | null) => {
      const out = new Uint8ClampedArray(pixels);
      applyFilterStackCpu(out, stack, mask);
      return out;
    },
    runFragment: (pixels: Uint8ClampedArray, _width: number, _height: number, fragmentShader: string) => {
      if (fragmentShader !== runnerModule.INVERT_FRAGMENT_SHADER)
        throw new Error('The oracle runner knows only the Invert shader');
      const out = pixels.slice();
      invertPixels(out, null);
      return out;
    },
    gaussianBlur: (pixels: Uint8ClampedArray, width: number, height: number, radius: number) =>
      gaussianBlurRgba8(pixels, width, height, radius),
    defringe: (pixels: Uint8ClampedArray, width: number, height: number, params: ReduceColorFringingParams) =>
      reduceColorFringingInt({ width, height, data: pixels }, params),
  };
  return runner as unknown as WebGL2FilterRunner;
}
