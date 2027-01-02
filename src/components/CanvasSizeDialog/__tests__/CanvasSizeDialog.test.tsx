import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import CanvasSizeDialog from '../CanvasSizeDialog.tsx';

const setup = (applied = true) => {
  const onApply = vi.fn(() => applied);
  const onClose = vi.fn();
  render(<CanvasSizeDialog currentSize={{ width: 800, height: 600 }} onApply={onApply} onClose={onClose} />);
  return { onApply, onClose };
};
const width = () => screen.getByLabelText('Width (px)');
const height = () => screen.getByLabelText('Height (px)');
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const submit = () => fireEvent.submit(screen.getByTestId('canvas-size-dialog-form'));

describe('CanvasSizeDialog', () => {
  it('shows the current size, starts from it with the centre anchor, and focuses Width', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Canvas Size' })).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('canvas-size-current')).toHaveTextContent('800 × 600 px');
    expect(width()).toHaveValue(800);
    expect(height()).toHaveValue(600);
    expect(screen.getAllByRole('radio')).toHaveLength(9);
    expect(screen.getByRole('radio', { name: 'Center' })).toBeChecked();
    expect(width()).toHaveFocus();
  });

  it('applies the absolute size at the chosen anchor once and closes', () => {
    const { onApply, onClose } = setup();
    type(width(), '900');
    type(height(), '500');
    fireEvent.click(screen.getByRole('radio', { name: 'Bottom right' }));
    submit();
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ width: 900, height: 500 }, 'bottom-right');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('reads signed deltas in Relative mode', () => {
    const { onApply } = setup();
    fireEvent.click(screen.getByLabelText('Relative'));
    expect(width()).toHaveValue(0);
    type(width(), '-50');
    type(height(), '25');
    expect(screen.getByTestId('canvas-size-new')).toHaveTextContent('750 × 625 px');
    submit();
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ width: 750, height: 625 }, 'center');
  });

  it('keeps the entered result when Relative is switched on and off', () => {
    setup();
    type(width(), '850');
    fireEvent.click(screen.getByLabelText('Relative'));
    expect(width()).toHaveValue(50);
    fireEvent.click(screen.getByLabelText('Relative'));
    expect(width()).toHaveValue(850);
  });

  // PEWORK-2286: an emptied field stays empty across the switch, and the other axis keeps its value.
  it.each([
    [false, '900', '300'],
    [true, '300', '900'],
  ])('keeps an empty width empty when Relative is switched from %s', (startRelative, before, after) => {
    const { onApply, onClose } = setup();
    if (startRelative) fireEvent.click(screen.getByLabelText('Relative'));
    type(width(), '');
    type(height(), before);
    fireEvent.click(screen.getByLabelText('Relative'));

    expect(width()).toHaveValue(null);
    expect(height()).toHaveValue(Number(after));
    submit();
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    type(width(), startRelative ? '825' : '25');
    submit();
    expect(onApply).toHaveBeenCalledExactlyOnceWith({ width: 825, height: 900 }, 'center');
  });

  it('keeps a refused fractional size as it is across the switch', () => {
    setup();
    type(width(), '850.5');
    fireEvent.click(screen.getByLabelText('Relative'));
    expect(width()).toHaveValue(50.5);
    expect(screen.getByRole('alert')).not.toBeEmptyDOMElement();
  });

  it.each([
    ['an empty field', '', false],
    ['zero', '0', false],
    ['a size past the limit', '30001', false],
    ['a delta that leaves nothing', '-800', true],
  ])('refuses %s with a reason and applies nothing', (_label, value, relative) => {
    const { onApply, onClose } = setup();
    if (relative) fireEvent.click(screen.getByLabelText('Relative'));
    type(width(), value);
    expect(screen.getByRole('alert')).not.toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'OK' })).toBeDisabled();
    submit();
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open with a reason when the document refuses the change', () => {
    const { onClose } = setup(false);
    submit();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/could not be changed/);
  });

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Close', () => fireEvent.click(screen.getByRole('button', { name: 'Close Canvas Size' }))],
    ['Escape', () => fireEvent.keyDown(width(), { key: 'Escape' })],
    ['the backdrop', () => fireEvent.click(screen.getByTestId('canvas-size-dialog-backdrop'))],
  ])('closes on %s without applying', (_label, act) => {
    const { onApply, onClose } = setup();
    type(width(), '900');
    act();
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
