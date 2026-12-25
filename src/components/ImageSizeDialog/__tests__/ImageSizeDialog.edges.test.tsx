// Goes to: src/components/ImageSizeDialog/__tests__/ImageSizeDialog.edges.test.tsx (a new file under src/, no registration needed).
//
// The linked side of Image Size at the extreme a real photo can reach: a very wide strip, where the exact
// other side is a fraction of one pixel.
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ImageSizeDialog from '../ImageSizeDialog.tsx';
import type { Size } from '../../../contexts/general-types.ts';

const setup = (currentSize: Size) => {
  const onApply = vi.fn((_size: Size, _method: string | null, _resolution?: number) => null);
  render(
    <ImageSizeDialog
      currentSize={currentSize}
      currentResolution={null}
      refusalFor={() => null}
      onApply={onApply}
      onClose={vi.fn()}
    />
  );
  return { onApply };
};
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

describe('ImageSizeDialog on a very wide image', () => {
  it('never lets the linked side fall to 0 pixels, whichever side is typed', () => {
    const { onApply } = setup({ width: 10000, height: 3 });
    type(screen.getByLabelText('Width'), '1');
    expect(screen.getByLabelText('Height')).toHaveValue(1);
    fireEvent.submit(screen.getByTestId('image-size-dialog-form'));
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ width: 1, height: 1 }, 'smooth');
  });

  it('follows the other way round too: a tall strip typed by its height', () => {
    setup({ width: 3, height: 10000 });
    type(screen.getByLabelText('Height'), '1');
    expect(screen.getByLabelText('Width')).toHaveValue(1);
  });

  it('rounds the linked side to the nearest pixel, halves up, from the size it had on opening', () => {
    setup({ width: 7, height: 5 });
    type(screen.getByLabelText('Width'), '3');
    expect(screen.getByLabelText('Height')).toHaveValue(2);
    type(screen.getByLabelText('Width'), '4');
    expect(screen.getByLabelText('Height')).toHaveValue(3);
    type(screen.getByLabelText('Width'), '7');
    expect(screen.getByLabelText('Height')).toHaveValue(5);
  });
});
