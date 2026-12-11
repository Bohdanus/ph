import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import FilterDialog from '../FilterDialog.tsx';
import { clampFilterParam } from '../../../filters/filter-contract.ts';
import { getFilterDefinition, type FilterParams } from '../../../filters/filter-registry.ts';
import type { RasterCommandRefusal, RasterCommandResult } from '../../../hooks/raster-command-refusal.ts';

/**
 * The dialog as a form generated from the schema: its controls, its keyboard (Enter is OK, Escape is
 * Cancel) and its focus. The session behind it is stubbed here with the hook's own clamping; what
 * OK, Cancel and the preview do to the document is `useFilterDialog.store.test.tsx`'s.
 */

const session = vi.hoisted(() => ({
  ok: vi.fn<() => Promise<RasterCommandResult>>(),
  cancel: vi.fn(),
  status: null as RasterCommandRefusal | null,
  initial: { radius: 1 } as FilterParams,
}));

vi.mock('../../../hooks/useFilterDialog.ts', () => ({
  useFilterDialog: ({ type }: { type: 'blur.gaussian' }) => {
    const definition = getFilterDefinition(type);
    const [params, setParams] = useState<FilterParams>(session.initial);
    const [preview, setPreview] = useState(true);
    const setParam = (key: string, value: number) => {
      const schema = definition.params.find((candidate) => candidate.key === key)!;
      setParams((current) => ({ ...current, [key]: clampFilterParam(value, schema) }));
    };
    return {
      definition,
      params,
      setParam,
      preview,
      setPreview,
      ok: session.ok,
      cancel: session.cancel,
      status: session.status,
    };
  },
}));

beforeEach(() => {
  session.ok.mockReset().mockResolvedValue({ ok: true });
  session.cancel.mockReset();
  session.status = null;
  session.initial = { radius: 1 };
});

const field = () => screen.getByTestId('filter-dialog-param-radius-input') as HTMLInputElement;
const slider = () => screen.getByTestId('filter-dialog-param-radius-slider') as HTMLInputElement;

function renderDialog() {
  return render(<FilterDialog type="blur.gaussian" onClose={vi.fn()} />);
}

describe('FilterDialog', () => {
  it('is a modal dialog titled for the filter, with Radius in pixels, Preview on, OK and Cancel', () => {
    renderDialog();
    const dialog = screen.getByRole('dialog', { name: 'Gaussian Blur' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByLabelText('Radius:')).toBe(field());
    expect(field().value).toBe('1.0');
    expect(screen.getByText('Pixels')).toBeInTheDocument();
    expect(slider()).toHaveAccessibleName('Radius');
    expect(slider()).toHaveAttribute('aria-valuetext', '1.0 pixels');
    expect(screen.getByRole('checkbox', { name: 'Preview' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('starts with focus in the Radius field', () => {
    renderDialog();
    expect(document.activeElement).toBe(field());
  });

  it('maps the slider logarithmically: its ends are the range’s, its middle the geometric mean', () => {
    renderDialog();
    expect(slider()).toHaveAttribute('min', '0');
    expect(slider()).toHaveAttribute('max', '1000');
    fireEvent.change(slider(), { target: { value: '0' } });
    expect(field().value).toBe('0.1');
    fireEvent.change(slider(), { target: { value: '1000' } });
    expect(field().value).toBe('64.0');
    fireEvent.change(slider(), { target: { value: '500' } });
    // sqrt(0.1 * 64) = 2.53, on the 0.1 grid.
    expect(field().value).toBe('2.5');
    expect(slider().value).toBe(String(Math.round((1000 * Math.log(25)) / Math.log(640))));
  });

  it('steps the slider by the schema’s step from the keyboard, even at the bottom of the log scale', () => {
    session.initial = { radius: 0.1 };
    renderDialog();
    fireEvent.keyDown(slider(), { key: 'ArrowRight' });
    expect(field().value).toBe('0.2');
    fireEvent.keyDown(slider(), { key: 'ArrowUp' });
    fireEvent.keyDown(slider(), { key: 'PageUp' });
    expect(field().value).toBe('1.3');
    fireEvent.keyDown(slider(), { key: 'ArrowLeft' });
    fireEvent.keyDown(slider(), { key: 'PageDown' });
    expect(field().value).toBe('0.2');
    fireEvent.keyDown(slider(), { key: 'End' });
    expect(field().value).toBe('64.0');
    fireEvent.keyDown(slider(), { key: 'Home' });
    expect(field().value).toBe('0.1');
  });

  it('takes typed values as they are typed, clamped to the range, and shows the value on blur', () => {
    renderDialog();
    fireEvent.change(field(), { target: { value: '12.3' } });
    expect(field().value).toBe('12.3');
    expect(slider()).toHaveAttribute('aria-valuetext', '12.3 pixels');

    fireEvent.change(field(), { target: { value: '100' } });
    expect(field().value, 'the draft stays as typed while editing').toBe('100');
    expect(slider()).toHaveAttribute('aria-valuetext', '64.0 pixels');
    fireEvent.blur(field());
    expect(field().value).toBe('64.0');

    fireEvent.change(field(), { target: { value: 'abc' } });
    fireEvent.blur(field());
    expect(field().value, 'text that is not a number changes nothing').toBe('64.0');
  });

  it.each([
    ['the Radius field', () => field()],
    ['the slider', () => slider()],
    ['the Preview box', () => screen.getByRole('checkbox', { name: 'Preview' })],
  ])('Enter in %s is OK', async (_label, target) => {
    renderDialog();
    await act(async () => {
      fireEvent.keyDown(target(), { key: 'Enter' });
    });
    expect(session.ok).toHaveBeenCalledTimes(1);
    expect(session.cancel).not.toHaveBeenCalled();
  });

  it('the OK button submits once', async () => {
    renderDialog();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    });
    expect(session.ok).toHaveBeenCalledTimes(1);
  });

  it('Enter on the Cancel button is not OK', () => {
    renderDialog();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Enter' });
    expect(session.ok).not.toHaveBeenCalled();
  });

  it('Escape is Cancel, from a control and from outside the panel', () => {
    renderDialog();
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(session.cancel).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(session.cancel).toHaveBeenCalledTimes(2);
    expect(session.ok).not.toHaveBeenCalled();
  });

  it('the Cancel button is Cancel', () => {
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(session.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps app shortcuts from reaching the document while open', () => {
    const shortcut = vi.fn();
    document.addEventListener('keydown', shortcut);
    try {
      renderDialog();
      fireEvent.keyDown(slider(), { key: 'z', ctrlKey: true });
      fireEvent.keyDown(document.body, { key: 'b' });
      expect(shortcut).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', shortcut);
    }
  });

  it('turns Preview off and on', () => {
    renderDialog();
    const box = screen.getByRole('checkbox', { name: 'Preview' });
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(box).toBeChecked();
  });

  it('shows the session’s refusal as the dialog’s description and stays open after a refused OK', async () => {
    const refusal = {
      code: 'locked',
      message: 'Gaussian Blur cannot change a locked layer. Unlock it in the Layers panel first.',
    } as RasterCommandRefusal;
    session.status = refusal;
    session.ok.mockResolvedValue({ ok: false, refusal });
    renderDialog();

    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(refusal.message);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    });
    expect(screen.getByRole('button', { name: 'OK' })).not.toBeDisabled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('disables its controls while OK commits', async () => {
    let resolve!: (result: RasterCommandResult) => void;
    session.ok.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      })
    );
    renderDialog();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    });
    expect(screen.getByRole('button', { name: 'OK' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(field()).toBeDisabled();
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('checkbox', { name: 'Preview' }), { key: 'Enter' });
    });
    expect(session.ok).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ ok: true }));
  });
});
