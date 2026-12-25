import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ImageSizeDialog from '../ImageSizeDialog.tsx';
import type { Size } from '../../../contexts/general-types.ts';

const setup = (applied: string | null = null, currentSize: Size = { width: 800, height: 600 }) => {
  const onApply = vi.fn((_size: Size, _method: string) => applied);
  const onClose = vi.fn();
  const refusalFor = (size: Size) =>
    [size.width, size.height].every((side) => Number.isInteger(side) && side >= 1 && side <= 30000)
      ? null
      : 'Bad size.';
  render(<ImageSizeDialog currentSize={currentSize} refusalFor={refusalFor} onApply={onApply} onClose={onClose} />);
  return { onApply, onClose };
};
const width = () => screen.getByLabelText('Width');
const height = () => screen.getByLabelText('Height');
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const units = (value: string) => type(screen.getByLabelText('Units'), value);
const submit = () => fireEvent.submit(screen.getByTestId('image-size-dialog-form'));

describe('ImageSizeDialog', () => {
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
