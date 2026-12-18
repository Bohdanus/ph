import { describe, expect, it } from 'vitest';
import { FilterGpuUnavailableError, FilterShaderError } from '../../filters/webgl2-filter-runner.ts';
import { GPU_FAILURE_REASONS, type GpuRunnerState } from '../../filters/gpu-runner-lifecycle.ts';
import * as refusals from '../raster-command-refusal.ts';
import {
  filterDialogGpuRefusal,
  filterGpuRefusal,
  filterGpuRefusalForError,
  filterMenuGpuRefusal,
} from '../filter-gpu-refusal.ts';

/**
 * PEWORK-1027 (audit A1/A2): the `needs-gpu` refusals. The expected sentences are written out here,
 * not built from the code's templates.
 */

const label = 'Gaussian Blur';

describe('filterGpuRefusal: every reason is needs-gpu with a sentence', () => {
  it.each([
    [
      'no-webgl2',
      {},
      'Gaussian Blur needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.',
    ],
    [
      'context-lost',
      {},
      'Gaussian Blur needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed.',
    ],
    [
      'context-lost',
      { blocked: true },
      'Gaussian Blur needs the GPU, and the GPU was lost too often. Reload the page to use it again. Nothing was changed.',
    ],
    [
      'out-of-memory',
      {},
      'Gaussian Blur needs more GPU memory than is free for a layer this size. Try a smaller layer or close other tabs. Nothing was changed.',
    ],
    [
      'texture-limit',
      { width: 20_000, height: 100, gpuMaxSide: 16_384 },
      `Gaussian Blur cannot run on this GPU for a layer ${(20_000).toLocaleString()} x 100 pixels: a side is over its texture limit of ${(16_384).toLocaleString()} pixels. Nothing was changed.`,
    ],
    [
      'texture-limit',
      { height: 9 },
      'Gaussian Blur cannot run on this GPU for a layer ? x 9 pixels: a side is over its texture limit. Nothing was changed.',
    ],
    ['compile', {}, 'Gaussian Blur could not prepare its GPU program on this device. Nothing was changed.'],
    ['gl-error', {}, 'Gaussian Blur failed on the GPU. Nothing was changed.'],
    // Blocked by a GPU that is there and could not be set up: not "not available in this browser".
    [
      'gl-error',
      { blocked: true },
      'Gaussian Blur needs the GPU, and the GPU could not be set up for filters in this session. Reload the page to try again. Nothing was changed.',
    ],
    [
      'compile',
      { blocked: true },
      'Gaussian Blur needs the GPU, and the GPU could not be set up for filters in this session. Reload the page to try again. Nothing was changed.',
    ],
  ] as const)('%s %o', (reason, detail, message) => {
    const refused = filterGpuRefusal(reason, label, detail);
    expect(refused).toEqual({ code: 'needs-gpu', message });
    expect(Object.isFrozen(refused)).toBe(true);
  });

  it('covers every reason the runner can give', () => {
    for (const reason of GPU_FAILURE_REASONS) {
      expect(filterGpuRefusal(reason, label).code).toBe('needs-gpu');
      expect(filterGpuRefusal(reason, label).message).toMatch(/^Gaussian Blur .*Nothing was changed\.$/);
    }
  });

  it('maps a thrown GPU refusal to its sentence, and nothing else', () => {
    expect(filterGpuRefusalForError(new FilterGpuUnavailableError('out-of-memory', 'x'), label)).toEqual(
      filterGpuRefusal('out-of-memory', label)
    );
    expect(filterGpuRefusalForError(new FilterShaderError('plain'), label)).toBeNull();
    expect(filterGpuRefusalForError(new RangeError('radius'), label)).toBeNull();
    expect(filterGpuRefusalForError('a string', label)).toBeNull();
  });
});

describe('filterDialogGpuRefusal: no CPU tier', () => {
  it('the CPU tier is gone from the shared refusals', () => {
    expect('FILTER_DIALOG_CPU_MAX_PIXELS' in refusals).toBe(false);
    expect('filterDialogGpuRefusal' in refusals).toBe(false);
  });

  it.each([[{ width: 1, height: 1 }], [{ width: 256, height: 256 }], [{ width: 6_000, height: 4_000 }], [{}]])(
    'without a GPU refuses at every size: %o',
    (size) => {
      expect(filterDialogGpuRefusal({ gpuAvailable: false, ...size }, label)).toEqual(
        filterGpuRefusal('no-webgl2', label)
      );
    }
  );

  it.each([
    ['unknown', null, 'no-webgl2', false],
    ['lost', 'context-lost', 'context-lost', false],
    // Lost after a failed creation: the GPU is gone for now, whatever failed on the way.
    ['lost', 'gl-error', 'context-lost', false],
    ['blocked', 'context-lost', 'context-lost', true],
    ['blocked', 'no-webgl2', 'no-webgl2', true],
    ['blocked', 'gl-error', 'gl-error', true],
    ['restoring', 'context-lost', 'context-lost', false],
  ] as const)('without a GPU, state %s / %s reads as %s', (state, reason, expected, blocked) => {
    expect(
      filterDialogGpuRefusal({ gpuAvailable: false, gpuState: { state: state as GpuRunnerState, reason } }, label)
    ).toEqual(filterGpuRefusal(expected, label, { blocked }));
  });

  it('with a GPU: a side over the limit is refused, the limit itself is not', () => {
    const at = (width: number, height: number) =>
      filterDialogGpuRefusal({ gpuAvailable: true, width, height, gpuMaxSide: 8 }, label);
    expect(at(8, 8)).toBeNull();
    expect(at(1, 1)).toBeNull();
    expect(at(9, 1)).toEqual(filterGpuRefusal('texture-limit', label, { width: 9, height: 1, gpuMaxSide: 8 }));
    expect(at(1, 9)).toEqual(filterGpuRefusal('texture-limit', label, { width: 1, height: 9, gpuMaxSide: 8 }));
    // A small raster is no longer let through to a CPU tier when a side is over the limit.
    expect(at(20, 2)?.code).toBe('needs-gpu');
  });

  it('with a GPU and an unknown limit, or no sides, nothing is refused', () => {
    expect(filterDialogGpuRefusal({ gpuAvailable: true, width: 1e9, height: 1e9, gpuMaxSide: null }, label)).toBeNull();
    expect(filterDialogGpuRefusal({ gpuAvailable: true, gpuMaxSide: 8 }, label)).toBeNull();
    expect(filterDialogGpuRefusal({ gpuAvailable: true, height: 9, gpuMaxSide: 8 }, label)?.code).toBe('needs-gpu');
  });
});

describe('filterMenuGpuRefusal', () => {
  it.each(['unknown', 'available', 'lost', 'restoring'] as const)('offers the item while the GPU is %s', (state) => {
    expect(filterMenuGpuRefusal({ state, reason: 'context-lost' }, label)).toBeNull();
  });

  it('disables the item with its reason once the GPU is blocked', () => {
    expect(filterMenuGpuRefusal({ state: 'blocked', reason: 'no-webgl2' }, label)).toEqual(
      filterGpuRefusal('no-webgl2', label, { blocked: true })
    );
    expect(filterMenuGpuRefusal({ state: 'blocked', reason: 'context-lost' }, label)?.message).toContain(
      'Reload the page'
    );
    // A blocked GPU that failed to set up says so, not that WebGL2 is missing (review finding 12).
    expect(filterMenuGpuRefusal({ state: 'blocked', reason: 'gl-error' }, label)?.message).toBe(
      'Gaussian Blur needs the GPU, and the GPU could not be set up for filters in this session. Reload the page to try again. Nothing was changed.'
    );
    expect(filterMenuGpuRefusal({ state: 'blocked', reason: null }, label)).toEqual(
      filterGpuRefusal('no-webgl2', label, { blocked: true })
    );
  });
});
