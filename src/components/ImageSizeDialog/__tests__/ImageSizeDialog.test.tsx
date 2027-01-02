import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ImageSizeDialog from '../ImageSizeDialog.tsx';
import type { Size } from '../../../contexts/general-types.ts';

const setup = (
  applied: string | null = null,
  currentSize: Size = { width: 800, height: 600 },
  currentResolution: number | null = null
) => {
  const onApply = vi.fn((_size: Size, _method: string | null, _resolution?: number) => applied);
  const onClose = vi.fn();
  const refusalFor = (size: Size) =>
    [size.width, size.height].every((side) => Number.isInteger(side) && side >= 1 && side <= 30000)
      ? null
      : 'Bad size.';
  render(
    <ImageSizeDialog
      currentSize={currentSize}
      currentResolution={currentResolution}
      refusalFor={refusalFor}
      onApply={onApply}
      onClose={onClose}
    />
  );
  return { onApply, onClose };
};
const width = () => screen.getByLabelText('Width');
const height = () => screen.getByLabelText('Height');
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const units = (value: string) => type(screen.getByLabelText('Units'), value);
const resolution = () => screen.getByLabelText('Resolution (pixels/inch)');
const resample = (value: string) => type(screen.getByLabelText('Resample'), value);
const newSize = () => screen.getByTestId('image-size-new');
const submit = () => fireEvent.submit(screen.getByTestId('image-size-dialog-form'));

describe('ImageSizeDialog', () => {
  // PEWORK-2292: changing units must not complete an entry the user left empty or unusable.
  it.each([
    ['percent', 150],
    ['inches', 900 / 72],
  ])('keeps an empty width empty when switching from pixels to %s', (next, shownHeight) => {
    const { onApply } = setup(null, { width: 800, height: 600 }, 72);
    fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
    type(width(), '');
    type(height(), '900');

    units(next);

    expect(width()).toHaveValue(null);
    expect(height()).toHaveValue(shownHeight);
    submit();
    expect(onApply).not.toHaveBeenCalled();
    units('pixels');
    expect(width()).toHaveValue(null);
    type(width(), '1000');
    submit();
    expect(onApply.mock.calls[0]?.[0]).toEqual({ width: 1000, height: 900 });
  });

  it('keeps an empty resolution and the unit on show instead of restoring one', () => {
    const { onApply } = setup();
    type(resolution(), '');

    units('inches');

    expect(screen.getByLabelText('Units')).toHaveValue('pixels');
    expect(resolution()).toHaveValue(null);
    expect(width()).toHaveValue(800);
    submit();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('starts from the current size in pixels, linked and smooth, and focuses Width', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Image Size' })).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('image-size-current')).toHaveTextContent('800 × 600 px');
    expect(width()).toHaveValue(800);
    expect(height()).toHaveValue(600);
    expect(screen.getByLabelText('Constrain aspect ratio')).toBeChecked();
    expect(screen.getByLabelText('Resample')).toHaveValue('smooth');
    expect(width()).toHaveFocus();
  });

  it('keeps the aspect ratio from either side, at least one pixel', () => {
    setup();
    type(width(), '400');
    expect(height()).toHaveValue(300);
    type(height(), '150');
    expect(width()).toHaveValue(200);
    type(width(), '1');
    expect(height()).toHaveValue(1);
  });

  it('changes one side alone when unlinked, and follows Width when linked again', () => {
    const { onApply } = setup();
    fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
    type(width(), '400');
    expect(height()).toHaveValue(600);
    submit();
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ width: 400, height: 600 }, 'smooth');
    fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
    expect(height()).toHaveValue(300);
  });

  it('reads percent, linked and unlinked, and applies whole pixels', () => {
    const { onApply, onClose } = setup(null, { width: 7, height: 5 });
    units('percent');
    expect(width()).toHaveValue(100);
    type(width(), '50');
    expect(height()).toHaveValue(50);
    expect(screen.getByTestId('image-size-new')).toHaveTextContent('4 × 3 px');
    fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
    type(height(), '200');
    type(screen.getByLabelText('Resample'), 'nearest');
    submit();
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ width: 4, height: 10 }, 'nearest');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the exact pixel size when the units are switched there and back', () => {
    setup(null, { width: 30000, height: 7 });
    fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
    type(width(), '12347');
    type(height(), '3');
    units('percent');
    expect(screen.getByTestId('image-size-new')).toHaveTextContent('12347 × 3 px');
    units('pixels');
    expect(width()).toHaveValue(12347);
    expect(height()).toHaveValue(3);
  });

  describe('with a resolution', () => {
    const REFERENCE = { width: 1200, height: 600 };

    it('keeps the pixels with Resample off: 4 x 2 in at 300 becomes 8 x 4 in at 150', () => {
      const { onApply } = setup(null, REFERENCE, 300);
      resample('off');
      expect(screen.getByLabelText('Units')).toHaveValue('inches');
      expect(width()).toHaveValue(4);
      expect(height()).toHaveValue(2);
      type(resolution(), '150');
      expect(width()).toHaveValue(8);
      expect(height()).toHaveValue(4);
      expect(newSize()).toHaveTextContent('1200 × 600 px');
      submit();
      expect(onApply).toHaveBeenCalledExactlyOnceWith(REFERENCE, null, 150);
    });

    it('sets the resolution from a physical size with Resample off', () => {
      const { onApply } = setup(null, REFERENCE, 300);
      resample('off');
      type(width(), '8');
      expect(height()).toHaveValue(4);
      expect(resolution()).toHaveValue(150);
      submit();
      expect(onApply).toHaveBeenCalledExactlyOnceWith(REFERENCE, null, 150);
    });

    it('keeps the physical size with Resample on: 4 x 2 in at 150 is 600 x 300', () => {
      const { onApply } = setup(null, REFERENCE, 300);
      units('inches');
      type(resolution(), '150');
      expect(width()).toHaveValue(4);
      expect(newSize()).toHaveTextContent('600 × 300 px');
      submit();
      expect(onApply).toHaveBeenCalledExactlyOnceWith({ width: 600, height: 300 }, 'smooth', 150);
    });

    it('keeps the pixels when they are the unit on show', () => {
      const { onApply } = setup(null, REFERENCE, 300);
      type(resolution(), '150');
      expect(screen.getByTestId('image-size-physical')).toHaveTextContent('8 × 4 in');
      submit();
      expect(onApply).toHaveBeenCalledExactlyOnceWith(REFERENCE, 'smooth', 150);
    });

    it('reads centimetres, and gives the exact pixels back', () => {
      setup(null, { width: 1201, height: 601 }, 300);
      units('cm');
      expect(width()).toHaveValue(10.1685);
      expect(newSize()).toHaveTextContent('1201 × 601 px');
      type(width(), '2.54');
      expect(newSize()).toHaveTextContent('300 × 150 px');
    });

    it('says a missing resolution is assumed, and stores one only once the user depends on it', () => {
      const { onApply } = setup(null, { width: 720, height: 360 });
      expect(resolution()).toHaveValue(72);
      expect(screen.getByTestId('image-size-assumed')).toBeInTheDocument();
      units('inches');
      submit();
      expect(onApply).toHaveBeenLastCalledWith({ width: 720, height: 360 }, 'smooth');
      type(width(), '5');
      expect(screen.queryByTestId('image-size-assumed')).toBeNull();
      submit();
      expect(onApply).toHaveBeenLastCalledWith({ width: 360, height: 180 }, 'smooth', 72);
    });

    it.each(['', '0', '-300', '32768'])('refuses the resolution "%s"', (value) => {
      const { onApply } = setup(null, REFERENCE, 300);
      type(resolution(), value);
      expect(screen.getByRole('alert')).toHaveTextContent('from 1 to 32,767');
      submit();
      expect(onApply).not.toHaveBeenCalled();
      // A physical unit is not entered at a resolution that cannot be divided by (PEWORK-2292).
      units('inches');
      expect(screen.getByLabelText('Units')).toHaveValue('pixels');
      expect(resolution()).toHaveValue(value === '' ? null : Number(value));
      expect(screen.getByRole('alert')).toHaveTextContent('from 1 to 32,767');
      type(resolution(), '300');
      units('inches');
      expect(screen.getByLabelText('Units')).toHaveValue('inches');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('does not check the pixels with Resample off', () => {
      const { onApply } = setup(null, { width: 40000, height: 10 }, 300);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      resample('off');
      expect(screen.queryByRole('alert')).toBeNull();
      type(resolution(), '72');
      submit();
      expect(onApply).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ['an empty field', ''],
    ['zero', '0'],
    ['a size the document refuses', '30001'],
  ])('refuses %s with the reason and applies nothing', (_label, value) => {
    const { onApply, onClose } = setup();
    type(width(), value);
    expect(screen.getByRole('alert')).toHaveTextContent('Bad size.');
    expect(screen.getByRole('button', { name: 'OK' })).toBeDisabled();
    submit();
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open and shows why when the command refuses, until the entry changes', () => {
    const { onClose } = setup('Layer "Title" is a text layer.');
    submit();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Layer "Title" is a text layer.');
    type(width(), '400');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Close', () => fireEvent.click(screen.getByRole('button', { name: 'Close Image Size' }))],
    ['Escape', () => fireEvent.keyDown(width(), { key: 'Escape' })],
    ['the backdrop', () => fireEvent.click(screen.getByTestId('image-size-dialog-backdrop'))],
  ])('closes on %s without applying', (_label, close) => {
    const { onApply, onClose } = setup();
    type(width(), '900');
    close();
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('ImageSizeDialog, entries that are dropped', () => {
  it.each(['cm', 'pixels', 'percent'])(
    'does not turn a refused resolution into a pixel size on a change to %s',
    (next) => {
      const { onApply } = setup(null, { width: 1200, height: 600 }, 300);
      units('inches');
      type(resolution(), '0.5');
      units(next);
      // The change is refused whole, so the inches on show are read at the resolution typed next.
      expect(screen.getByLabelText('Units')).toHaveValue('inches');
      submit();
      expect(onApply).not.toHaveBeenCalled();
      type(resolution(), '300');
      units(next);
      expect(newSize()).toHaveTextContent('1200 × 600 px');
      submit();
      expect(onApply.mock.lastCall![0]).toEqual({ width: 1200, height: 600 });
    }
  );

  it('stores no assumed resolution once the physical size that used it is dropped', () => {
    const { onApply } = setup(null, { width: 1200, height: 600 });
    units('inches');
    type(width(), '10');
    resample('off');
    submit();
    expect(onApply.mock.lastCall).toHaveLength(2);
  });

  it('keeps a typed resolution when resampling is turned off', () => {
    const { onApply } = setup(null, { width: 1200, height: 600 });
    units('inches');
    type(resolution(), '150');
    type(width(), '10');
    resample('off');
    submit();
    expect(onApply.mock.lastCall![2]).toBe(150);
  });
});

describe('ImageSizeDialog fractional pixel entries (PEWORK-2322)', () => {
  it.each(['100.5', '0.6', '0', '-3'])('keeps %s px and refuses every other unit', (entry) => {
    const { onApply } = setup(null, { width: 800, height: 600 }, 300);
    fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
    type(width(), entry);
    for (const next of ['percent', 'inches', 'cm']) {
      units(next);
      expect(screen.getByLabelText('Units')).toHaveValue('pixels');
    }
    expect(width()).toHaveValue(Number(entry));
    expect(height()).toHaveValue(600);
    submit();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('switches units again once the pixels are whole, and rounds a fractional percentage once', () => {
    const { onApply } = setup(null, { width: 800, height: 600 }, 300);
    fireEvent.click(screen.getByLabelText('Constrain aspect ratio'));
    type(width(), '100.5');
    type(width(), '101');
    units('percent');
    units('inches');
    units('pixels');
    expect(width()).toHaveValue(101);
    units('percent');
    type(width(), '12.5625');
    submit();
    expect(onApply.mock.calls[0]?.[0]).toEqual({ width: 101, height: 600 });
  });
});
