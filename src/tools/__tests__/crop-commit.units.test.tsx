/**
 * PLACE IN: src/tools/__tests__/crop-commit.units.test.tsx (no registration needed under src/).
 *
 * The one commit path of the Crop tool, with no component in the way: with Delete Cropped Pixels OFF (the default,
 * and the state of every crop made before the option existed) the commit is the plain call and never asks for a
 * deletion; ON, it asks once and publishes why it was refused; a reason belongs to the draft that was refused.
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { commitCropDraft, cropDraftKey, useCropRefusal } from '../crop-commit.ts';
import type { CropToolArgs } from '../crop.ts';

const RECT = { x1: 10, y1: 20, x2: 110, y2: 220 };
const args = (extra: Partial<CropToolArgs> = {}): CropToolArgs =>
  ({ toolName: 'crop', rect: { ...RECT }, preRatioRect: null, aspectRatio: null, ...extra }) as CropToolArgs;

describe('commitCropDraft with the option off', () => {
  it('is the plain call, with no third argument, whether or not the angle is set', () => {
    const apply = vi.fn((_rect: unknown, _angle?: number, _options?: unknown) => true);
    expect(commitCropDraft(apply, args(), 'draft')).toBe(true);
    expect(apply).toHaveBeenLastCalledWith(RECT);
    expect(apply.mock.lastCall).toHaveLength(1);

    expect(commitCropDraft(apply, args({ angle: 12 }), 'draft')).toBe(true);
    expect(apply.mock.lastCall).toEqual([RECT, 12]);
  });

  it('is the plain call when the option was explicitly turned off', () => {
    const apply = vi.fn((_rect: unknown, _angle?: number, _options?: unknown) => true);
    commitCropDraft(apply, args({ deleteCroppedPixels: false }), 'draft');
    expect(apply.mock.lastCall).toEqual([RECT]);
  });

  it('reports what the plain call answered, and does nothing without a box', () => {
    expect(commitCropDraft(() => false, args(), 'draft')).toBe(false);
    const apply = vi.fn((_rect: unknown, _angle?: number, _options?: unknown) => true);
    expect(commitCropDraft(apply, args({ rect: null }), 'draft')).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('commitCropDraft with the option on', () => {
  it('asks for the deletion with an angle of zero when none is set, and with a refusal channel', () => {
    const apply = vi.fn((_rect: unknown, _angle?: number, _options?: unknown) => true);
    commitCropDraft(apply, args({ deleteCroppedPixels: true }), 'draft');
    expect(apply).toHaveBeenLastCalledWith(RECT, 0, { deleteCropped: true, onRefused: expect.any(Function) });
    commitCropDraft(apply, args({ deleteCroppedPixels: true, angle: 7 }), 'draft');
    expect(apply.mock.lastCall![1]).toBe(7);
  });

  it('shows a refusal only to the draft that was refused, and clears it at the next commit even if that one says nothing', () => {
    const { result, rerender } = renderHook(({ draft }) => useCropRefusal(draft), { initialProps: { draft: 'a' } });
    expect(result.current).toBeNull();

    act(() => {
      commitCropDraft(
        (_rect, _angle, options) => {
          options?.onRefused?.('Finish the current edit.');
          return false;
        },
        args({ deleteCroppedPixels: true }),
        'a'
      );
    });
    expect(result.current).toBe('Finish the current edit.');
    rerender({ draft: 'b' });
    expect(result.current).toBeNull();
    rerender({ draft: 'a' });
    expect(result.current).toBe('Finish the current edit.');

    // The next attempt at the same draft is refused for no stated reason: the old reason is not shown for it.
    act(() => {
      commitCropDraft(() => false, args({ deleteCroppedPixels: true }), 'a');
    });
    expect(result.current).toBeNull();
  });
});

describe('cropDraftKey', () => {
  const base = cropDraftKey('doc', 3, args());
  it.each([
    ['the document', cropDraftKey('other', 3, args())],
    ['the history position', cropDraftKey('doc', 4, args())],
    ['the box', cropDraftKey('doc', 3, args({ rect: { x1: 1, y1: 2, x2: 3, y2: 4 } }))],
    ['the angle', cropDraftKey('doc', 3, args({ angle: 5 }))],
    ['the option', cropDraftKey('doc', 3, args({ deleteCroppedPixels: true }))],
  ])('changes with %s', (_name, other) => {
    expect(other).not.toBe(base);
  });

  it('treats an absent option and an absent angle as off and zero', () => {
    expect(cropDraftKey('doc', 3, args({ deleteCroppedPixels: false, angle: 0 }))).toBe(base);
  });
});
