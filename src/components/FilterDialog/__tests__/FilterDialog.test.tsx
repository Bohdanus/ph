import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import FilterDialog from '../FilterDialog.tsx';
import { clampFilterParam } from '../../../filters/filter-contract.ts';
import { getFilterDefinition, type FilterParams, type RegisteredFilterType } from '../../../filters/filter-registry.ts';
import type { RasterCommandRefusal, RasterCommandResult } from '../../../hooks/raster-command-refusal.ts';

/**
 * The dialog as a form generated from the schema: its controls (Gaussian Blur's one Radius, Unsharp
 * Mask's Amount, Radius and Threshold, High Pass's Radius), its keyboard (Enter is OK, Escape is
 * Cancel) and its focus. The session behind it is stubbed here with the hook's own clamping; what
 * OK, Cancel and the preview do to the document is `useFilterDialog.store.test.tsx`'s.
 */

const session = vi.hoisted(() => ({
  ok: vi.fn<() => Promise<RasterCommandResult>>(),
  cancel: vi.fn(),
  status: null as RasterCommandRefusal | null,
  initial: { radius: 1 } as FilterParams,
  progress: null as { percent: number; etaMs: number | null } | null,
  pixelCount: 0,
  estimateMs: null as number | null,
}));

vi.mock('../../../hooks/useFilterDialog.ts', () => ({
  useFilterDialog: ({ type }: { type: RegisteredFilterType }) => {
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
      sliced: definition.execution === 'async-cpu-sliced',
      progress: session.progress,
      pixelCount: session.pixelCount,
      estimateMs: session.estimateMs,
    };
  },
}));

beforeEach(() => {
  session.ok.mockReset().mockResolvedValue({ ok: true });
  session.cancel.mockReset();
  session.status = null;
  session.initial = { radius: 1 };
  session.progress = null;
  session.pixelCount = 0;
  session.estimateMs = null;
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
    expect(field().value, 'invalid text remains visible so it cannot masquerade as the applied value').toBe('abc');
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(slider()).toHaveAttribute('aria-valuetext', '64.0 pixels');
  });

  it.each(['', 'abc', 'Infinity', '0x10', '1e2'])(
    'keeps invalid draft %j open on Enter and pointer OK',
    async (draft) => {
      renderDialog();
      fireEvent.change(field(), { target: { value: '6.5' } });
      fireEvent.change(field(), { target: { value: draft } });

      await act(async () => fireEvent.keyDown(field(), { key: 'Enter' }));
      expect(session.ok).not.toHaveBeenCalled();
      expect(field()).toHaveAttribute('aria-invalid', 'true');
      expect(field()).toHaveAccessibleDescription('Enter a finite decimal number.');
      expect(field().value).toBe(draft);
      expect(slider()).toHaveAttribute('aria-valuetext', '6.5 pixels');

      const ok = screen.getByRole('button', { name: 'OK' });
      fireEvent.pointerDown(ok);
      fireEvent.blur(field());
      await act(async () => fireEvent.click(ok));
      expect(session.ok).not.toHaveBeenCalled();
      expect(field().value).toBe(draft);
      expect(field()).toHaveAttribute('aria-invalid', 'true');
    }
  );

  it('normalizes an out-of-range numeric draft before Enter submits the clamped value', async () => {
    session.ok.mockImplementation(async () => {
      expect(field().value, 'the visible value is normalized before the command starts').toBe('64.0');
      return { ok: true };
    });
    renderDialog();
    fireEvent.change(field(), { target: { value: '100' } });
    expect(field().value).toBe('100');
    expect(slider()).toHaveAttribute('aria-valuetext', '64.0 pixels');
    await act(async () => fireEvent.keyDown(field(), { key: 'Enter' }));
    expect(field().value).toBe('64.0');
    expect(session.ok).toHaveBeenCalledTimes(1);
  });

  it('normalizes excess decimal precision to the displayed schema step before Enter submits', async () => {
    session.ok.mockImplementation(async () => {
      expect(field().value, 'the visible value matches the schema-clamped command value').toBe('6.6');
      return { ok: true };
    });
    renderDialog();
    fireEvent.change(field(), { target: { value: '6.55' } });
    expect(field().value).toBe('6.55');
    expect(slider()).toHaveAttribute('aria-valuetext', '6.6 pixels');
    await act(async () => fireEvent.keyDown(field(), { key: 'Enter' }));
    expect(field().value).toBe('6.6');
    expect(session.ok).toHaveBeenCalledTimes(1);
  });

  it('clears invalid text when a keyboard slider step replaces the draft', async () => {
    renderDialog();
    fireEvent.change(field(), { target: { value: 'abc' } });
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    fireEvent.keyDown(slider(), { key: 'ArrowRight' });
    expect(field().value).toBe('1.1');
    expect(field()).not.toHaveAttribute('aria-invalid', 'true');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'OK' })));
    expect(session.ok).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a pointer drag', () => fireEvent.change(slider(), { target: { value: '500' } })],
    ['Home', () => fireEvent.keyDown(slider(), { key: 'Home' })],
    ['End', () => fireEvent.keyDown(slider(), { key: 'End' })],
  ])('drops an invalid draft when the slider is moved by %s', (_, move) => {
    renderDialog();
    fireEvent.change(field(), { target: { value: 'abc' } });

    move();

    expect(field()).not.toHaveAttribute('aria-invalid');
    expect(field().value).not.toBe('abc');
  });

  it('leaves the draft as typed while Enter is finishing a composition in the field', async () => {
    renderDialog();
    fireEvent.change(field(), { target: { value: '100' } });

    await act(async () => fireEvent.keyDown(field(), { key: 'Enter', keyCode: 229 }));

    expect(field().value, 'not yet normalized to the clamped value').toBe('100');
    expect(session.ok).not.toHaveBeenCalled();
  });

  it.each([
    { key: 'Enter', isComposing: true },
    { key: 'Enter', keyCode: 229 },
  ])('does not submit while Enter is finishing an input composition (%o)', async (event) => {
    renderDialog();
    fireEvent.change(field(), { target: { value: '7.5' } });
    await act(async () => fireEvent.keyDown(field(), event));
    expect(session.ok).not.toHaveBeenCalled();
    expect(field().value).toBe('7.5');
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

describe('FilterDialog for Unsharp Mask: an integer percent, a decimal radius and an integer level', () => {
  const amount = () => screen.getByTestId('filter-dialog-param-amount-input') as HTMLInputElement;
  const amountSlider = () => screen.getByTestId('filter-dialog-param-amount-slider') as HTMLInputElement;
  const threshold = () => screen.getByTestId('filter-dialog-param-threshold-input') as HTMLInputElement;
  const thresholdSlider = () => screen.getByTestId('filter-dialog-param-threshold-slider') as HTMLInputElement;

  beforeEach(() => {
    session.initial = { amount: 100, radius: 1, threshold: 0 };
  });

  const renderUnsharp = () => render(<FilterDialog type="sharpen.unsharp-mask" onClose={vi.fn()} />);

  it('is titled Unsharp Mask, with Amount, Radius and Threshold in that order, then Preview, OK and Cancel', () => {
    renderUnsharp();
    expect(screen.getByRole('dialog', { name: 'Unsharp Mask' })).toBeInTheDocument();
    const form = screen.getByTestId('filter-dialog-form');
    expect(
      Array.from(
        form.querySelectorAll(
          '[data-testid^="filter-dialog-param-"]:not([data-testid$="-input"]):not([data-testid$="-slider"])'
        )
      ).map((node) => node.getAttribute('data-testid'))
    ).toEqual(['filter-dialog-param-amount', 'filter-dialog-param-radius', 'filter-dialog-param-threshold']);
    expect(screen.getByLabelText('Amount:')).toBe(amount());
    expect(screen.getByLabelText('Radius:')).toBe(field());
    expect(screen.getByLabelText('Threshold:')).toBe(threshold());
    expect(screen.getByRole('checkbox', { name: 'Preview' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('shows each value as its type formats it, and each unit Photoshop shows beside it', () => {
    renderUnsharp();
    expect(amount().value).toBe('100');
    expect(field().value).toBe('1.0');
    expect(threshold().value).toBe('0');
    expect(screen.getByTestId('filter-dialog-param-amount')).toHaveTextContent('%');
    expect(screen.getByTestId('filter-dialog-param-radius')).toHaveTextContent('Pixels');
    expect(screen.getByTestId('filter-dialog-param-threshold').textContent).toBe('Threshold:');
    expect(amountSlider()).toHaveAttribute('aria-valuetext', '100 %');
    expect(slider()).toHaveAttribute('aria-valuetext', '1.0 pixels');
    expect(thresholdSlider()).toHaveAttribute('aria-valuetext', '0');
    expect(amountSlider()).toHaveAccessibleName('Amount');
    expect(thresholdSlider()).toHaveAccessibleName('Threshold');
    expect(amount()).toHaveAttribute('inputmode', 'numeric');
    expect(field()).toHaveAttribute('inputmode', 'decimal');
    expect(threshold()).toHaveAttribute('inputmode', 'numeric');
  });

  it('starts with focus in the Amount field', () => {
    renderUnsharp();
    expect(document.activeElement).toBe(amount());
  });

  it('maps Amount and Threshold linearly over their ranges and Radius logarithmically', () => {
    renderUnsharp();
    expect([amountSlider().min, amountSlider().max, amountSlider().step]).toEqual(['1', '500', '1']);
    expect([thresholdSlider().min, thresholdSlider().max, thresholdSlider().step]).toEqual(['0', '255', '1']);
    expect([slider().min, slider().max, slider().step]).toEqual(['0', '1000', '1']);

    fireEvent.change(amountSlider(), { target: { value: '250' } });
    expect(amount().value).toBe('250');
    expect(amountSlider().value).toBe('250');
    fireEvent.change(thresholdSlider(), { target: { value: '255' } });
    expect(threshold().value).toBe('255');
    fireEvent.change(slider(), { target: { value: '500' } });
    expect(field().value, 'sqrt(0.1 * 64) = 2.53, on the 0.1 grid').toBe('2.5');
  });

  it('clamps a typed Amount to 1..500 and a typed Threshold to 0..255, whole numbers, shown on blur', () => {
    renderUnsharp();
    fireEvent.change(amount(), { target: { value: '600' } });
    expect(amountSlider()).toHaveAttribute('aria-valuetext', '500 %');
    fireEvent.blur(amount());
    expect(amount().value).toBe('500');

    fireEvent.change(amount(), { target: { value: '0' } });
    fireEvent.blur(amount());
    expect(amount().value).toBe('1');

    fireEvent.change(amount(), { target: { value: '12.7' } });
    fireEvent.blur(amount());
    expect(amount().value, 'a fraction is rounded to a whole percent').toBe('13');

    fireEvent.change(threshold(), { target: { value: '999' } });
    fireEvent.blur(threshold());
    expect(threshold().value).toBe('255');
    fireEvent.change(threshold(), { target: { value: '-5' } });
    fireEvent.blur(threshold());
    expect(threshold().value).toBe('0');

    fireEvent.change(amount(), { target: { value: 'abc' } });
    fireEvent.blur(amount());
    expect(amount().value).toBe('abc');
    expect(amount()).toHaveAttribute('aria-invalid', 'true');
    expect(amountSlider()).toHaveAttribute('aria-valuetext', '13 %');
  });

  it('steps Amount and Threshold by one, ten with Page keys, and to their ends with Home and End', () => {
    renderUnsharp();
    fireEvent.keyDown(amountSlider(), { key: 'ArrowRight' });
    expect(amount().value).toBe('101');
    fireEvent.keyDown(amountSlider(), { key: 'PageUp' });
    expect(amount().value).toBe('111');
    fireEvent.keyDown(amountSlider(), { key: 'ArrowLeft' });
    fireEvent.keyDown(amountSlider(), { key: 'PageDown' });
    expect(amount().value).toBe('100');
    fireEvent.keyDown(amountSlider(), { key: 'End' });
    expect(amount().value).toBe('500');
    fireEvent.keyDown(amountSlider(), { key: 'ArrowUp' });
    expect(amount().value, 'one step past the end stays at the end').toBe('500');
    fireEvent.keyDown(amountSlider(), { key: 'Home' });
    expect(amount().value).toBe('1');
    fireEvent.keyDown(amountSlider(), { key: 'ArrowDown' });
    expect(amount().value, 'one step before the start stays at the start').toBe('1');

    fireEvent.keyDown(thresholdSlider(), { key: 'ArrowUp' });
    fireEvent.keyDown(thresholdSlider(), { key: 'PageUp' });
    expect(threshold().value).toBe('11');
    fireEvent.keyDown(thresholdSlider(), { key: 'End' });
    expect(threshold().value).toBe('255');
    fireEvent.keyDown(thresholdSlider(), { key: 'Home' });
    expect(threshold().value).toBe('0');
  });

  it.each([
    ['the Amount field', () => amount()],
    ['the Radius field', () => field()],
    ['the Threshold field', () => threshold()],
    ['the Threshold slider', () => thresholdSlider()],
  ])('Enter in %s is OK', async (_name, target) => {
    renderUnsharp();
    await act(async () => {
      fireEvent.keyDown(target(), { key: 'Enter' });
    });
    expect(session.ok).toHaveBeenCalledTimes(1);
    expect(session.cancel).not.toHaveBeenCalled();
  });
});

describe('FilterDialog for High Pass: one decimal radius, as Gaussian Blur', () => {
  it('is titled High Pass with only a Radius in pixels, logarithmic, 1.0 to start', () => {
    session.initial = { radius: 1 };
    render(<FilterDialog type="other.high-pass" onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'High Pass' })).toBeInTheDocument();
    expect(screen.getByTestId('filter-dialog-form').querySelectorAll('input[type="range"]')).toHaveLength(1);
    expect(screen.getByLabelText('Radius:')).toBe(field());
    expect(field().value).toBe('1.0');
    expect(screen.getByText('Pixels')).toBeInTheDocument();
    expect([slider().min, slider().max]).toEqual(['0', '1000']);
    expect(document.activeElement).toBe(field());
  });
});

describe('FilterDialog for Reduce Color Fringing (PEWORK-1039): four integer controls', () => {
  const DEFAULTS = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };
  const input = (key: string) => screen.getByTestId(`filter-dialog-param-${key}-input`) as HTMLInputElement;
  const range = (key: string) => screen.getByTestId(`filter-dialog-param-${key}-slider`) as HTMLInputElement;
  const renderFringe = () => render(<FilterDialog type="other.fringe-reduction" onClose={vi.fn()} />);

  beforeEach(() => {
    session.initial = { ...DEFAULTS };
  });

  it('is titled Reduce Color Fringing, never Defringe, with its four controls in order, linear, whole numbers', () => {
    renderFringe();
    expect(screen.getByRole('dialog', { name: 'Reduce Color Fringing' })).toBeInTheDocument();
    expect(screen.getByTestId('filter-dialog')).not.toHaveTextContent(/defringe/i);
    const form = screen.getByTestId('filter-dialog-form');
    expect(
      [...form.querySelectorAll('input[type="range"]')].map((control) => control.getAttribute('aria-label'))
    ).toEqual(['Purple Amount', 'Green Amount', 'Fringe Width', 'Reach']);
    for (const [key, label, value, min, max, unit] of [
      ['purpleAmount', 'Purple Amount:', '100', '0', '100', '%'],
      ['greenAmount', 'Green Amount:', '100', '0', '100', '%'],
      ['fringeWidth', 'Fringe Width:', '1', '0', '3', 'Pixels'],
      ['reach', 'Reach:', '4', '1', '8', 'Pixels'],
    ] as const) {
      expect(screen.getByLabelText(label)).toBe(input(key));
      expect(input(key).value, key).toBe(value);
      expect(input(key)).toHaveAttribute('inputmode', 'numeric');
      expect([range(key).min, range(key).max, range(key).step], key).toEqual([min, max, '1']);
      expect(screen.getByTestId(`filter-dialog-param-${key}`), key).toHaveTextContent(unit);
    }
    // A synchronous GPU filter: a live preview, on by default; no sliced note.
    expect(screen.getByRole('checkbox', { name: 'Preview' })).toBeChecked();
    expect(screen.queryByTestId('filter-dialog-sliced-note')).toBeNull();
    expect(document.activeElement).toBe(input('purpleAmount'));
  });

  it('clamps typed values to each range and to whole numbers', () => {
    renderFringe();
    const type = (key: string, value: string) => {
      fireEvent.change(input(key), { target: { value } });
      fireEvent.blur(input(key));
      return input(key).value;
    };
    expect(type('reach', '9')).toBe('8');
    expect(type('reach', '0')).toBe('1');
    expect(type('fringeWidth', '4')).toBe('3');
    expect(type('fringeWidth', '1.6')).toBe('2');
    expect(type('purpleAmount', '-5')).toBe('0');
    expect(type('greenAmount', '250')).toBe('100');
    expect(type('greenAmount', 'abc')).toBe('abc');
    expect(input('greenAmount')).toHaveAttribute('aria-invalid', 'true');
    expect(range('greenAmount')).toHaveAttribute('aria-valuetext', '100 %');
  });

  it('shows the needs-GPU refusal its session reports, and OK and Cancel stay', () => {
    session.status = {
      code: 'needs-gpu',
      message:
        'Reduce Color Fringing needs the GPU, and the GPU was lost. Try again when it is back. Nothing was changed.',
    };
    renderFringe();
    expect(screen.getByTestId('filter-dialog-status')).toHaveTextContent(
      'Reduce Color Fringing needs the GPU, and the GPU was lost.'
    );
    expect(screen.getByRole('dialog', { name: 'Reduce Color Fringing' })).toHaveAttribute(
      'aria-describedby',
      screen.getByTestId('filter-dialog-status').id
    );
    fireEvent.click(screen.getByTestId('filter-dialog-cancel'));
    expect(session.cancel).toHaveBeenCalledTimes(1);
  });
});

describe('FilterDialog for the filters that run in slices (PEWORK-248)', () => {
  const renderSliced = (type: RegisteredFilterType) => render(<FilterDialog type={type} onClose={vi.fn()} />);
  const text = (id: string) => screen.getByTestId(id).textContent;

  beforeEach(() => {
    session.initial = { radius: 1 };
  });

  it('Median: states its radius cap as this app’s, has no Preview box and says there is no live preview', () => {
    renderSliced('noise.median');
    expect(screen.getByRole('dialog', { name: 'Median' })).toBeInTheDocument();
    expect(text('filter-dialog-param-radius-range')).toBe("Radius 1 to 100 px (this app's limit)");
    expect(screen.queryByRole('checkbox', { name: 'Preview' })).toBeNull();
    expect(text('filter-dialog-sliced-note')).toContain('No live preview.');
    expect(text('filter-dialog-sliced-note')).toContain('Nothing changes until it has finished.');
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('Surface Blur: Radius 1 to 64 px and Threshold 1 to 255 levels, each with its range and unit', () => {
    session.initial = { radius: 5, threshold: 15 };
    renderSliced('blur.surface');
    expect(text('filter-dialog-param-radius-range')).toBe("Radius 1 to 64 px (this app's limit)");
    expect(text('filter-dialog-param-threshold-range')).toBe('Threshold 1 to 255 levels');
    expect(screen.getByTestId('filter-dialog-param-threshold')).toHaveTextContent('Levels');
    expect(screen.getByLabelText('Threshold:')).toHaveProperty('value', '15');
  });

  it('Dust & Scratches: Radius 1 to 16 px and Threshold 0 to 255 levels', () => {
    session.initial = { radius: 1, threshold: 0 };
    renderSliced('noise.dust-and-scratches');
    expect(screen.getByRole('dialog', { name: 'Dust & Scratches' })).toBeInTheDocument();
    expect(text('filter-dialog-param-radius-range')).toBe("Radius 1 to 16 px (this app's limit)");
    expect(text('filter-dialog-param-threshold-range')).toBe('Threshold 0 to 255 levels');
  });

  it('refuses what is outside the range: typed values are clamped to the cap and to whole numbers', () => {
    renderSliced('noise.median');
    fireEvent.change(field(), { target: { value: '500' } });
    expect(slider()).toHaveAttribute('aria-valuetext', '100 pixels');
    fireEvent.blur(field());
    expect(field().value).toBe('100');
    fireEvent.change(field(), { target: { value: '0' } });
    fireEvent.blur(field());
    expect(field().value).toBe('1');
    fireEvent.change(field(), { target: { value: '12.6' } });
    fireEvent.blur(field());
    expect(field().value, 'a radius is a whole number of pixels').toBe('13');
    fireEvent.change(field(), { target: { value: 'abc' } });
    fireEvent.blur(field());
    expect(field().value).toBe('abc');
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(slider()).toHaveAttribute('aria-valuetext', '13 pixels');
  });

  it('shows the layer size and the estimated time, and warns when it is long', () => {
    session.pixelCount = 12_000_000;
    session.estimateMs = 9_400;
    const { unmount } = renderSliced('noise.median');
    expect(text('filter-dialog-estimate')).toContain('This layer has 12.0 megapixels.');
    expect(text('filter-dialog-estimate')).toContain('takes about 9 s');
    expect(text('filter-dialog-estimate')).not.toContain('long time');
    unmount();

    session.estimateMs = 170_000;
    renderSliced('noise.median');
    expect(text('filter-dialog-estimate')).toContain('takes about 3 min');
    expect(text('filter-dialog-estimate')).toContain('That is a long time');
  });

  it('says "under a second" for a small layer, counting its pixels, and hours for a very long run', () => {
    session.pixelCount = 1_000;
    session.estimateMs = 400;
    const { unmount } = renderSliced('noise.median');
    expect(text('filter-dialog-estimate')).toContain('This layer has 1,000 pixels.');
    expect(text('filter-dialog-estimate')).toContain('under a second');
    unmount();
    session.pixelCount = 20_000_000;
    session.estimateMs = 6_000_000;
    renderSliced('noise.median');
    expect(text('filter-dialog-estimate')).toContain('This layer has 20.0 megapixels.');
    expect(text('filter-dialog-estimate')).toContain('1.7 h');
  });

  it('shows no estimate when the session has none (no pixels)', () => {
    renderSliced('noise.median');
    expect(screen.queryByTestId('filter-dialog-estimate')).toBeNull();
    expect(screen.queryByTestId('filter-dialog-progress-block')).toBeNull();
  });

  it('while it runs: a progress bar, OK and the fields disabled, Cancel and Escape working', async () => {
    let resolve!: (result: RasterCommandResult) => void;
    session.ok.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      })
    );
    const view = renderSliced('noise.median');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    });
    expect(screen.getByRole('button', { name: 'OK' })).toBeDisabled();
    expect(field()).toBeDisabled();
    expect(slider()).toBeDisabled();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel, 'Cancel stays enabled so the run can be stopped').not.toBeDisabled();
    expect(document.activeElement, 'and holds the focus').toBe(cancel);

    session.progress = { percent: 42, etaMs: 12_000 };
    view.rerender(<FilterDialog type="noise.median" onClose={vi.fn()} />);
    const bar = screen.getByRole('progressbar', { name: 'Median progress' });
    expect(bar).toHaveAttribute('aria-valuenow', '42');
    expect(bar).toHaveAttribute('aria-valuemin', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
    expect(text('filter-dialog-progress-text')).toContain('Applying… 42 %, about 12 s left.');
    expect(text('filter-dialog-progress-text')).toContain('Cancel or Escape stops it.');

    fireEvent.click(cancel);
    expect(session.cancel).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(session.cancel).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Enter' });
    });
    expect(session.ok, 'Enter does not start a second run').toHaveBeenCalledTimes(1);
    await act(async () => resolve({ ok: false, refusal: { code: 'cancelled', message: 'x' } }));
    expect(
      screen.getByRole('button', { name: 'OK' }),
      'after a cancelled run OK is available again'
    ).not.toBeDisabled();
    expect(field()).not.toBeDisabled();
  });

  it('shows no time left before the session has one', () => {
    session.progress = { percent: 3, etaMs: null };
    renderSliced('blur.surface');
    expect(text('filter-dialog-progress-text')).toContain('Applying… 3 %.');
    expect(text('filter-dialog-progress-text')).not.toContain('left');
  });

  it('shows the cancelled notice in neutral colours, and a failure in the error colour', () => {
    session.status = { code: 'cancelled', message: 'Median was cancelled. Nothing was changed.' };
    const { unmount } = renderSliced('noise.median');
    const notice = screen.getByTestId('filter-dialog-status');
    expect(notice).toHaveTextContent('Median was cancelled. Nothing was changed.');
    expect(notice.className).not.toContain('red');
    unmount();
    session.status = {
      code: 'commit-refused',
      message: 'Median could not be applied to this layer. Nothing was changed.',
    };
    renderSliced('noise.median');
    expect(screen.getByTestId('filter-dialog-status').className).toContain('red');
  });

  it('the filters with a live preview have no range hints, no note and no progress', () => {
    renderDialog();
    expect(screen.queryByTestId('filter-dialog-param-radius-range')).toBeNull();
    expect(screen.queryByTestId('filter-dialog-sliced-note')).toBeNull();
    expect(screen.queryByTestId('filter-dialog-progress-block')).toBeNull();
  });
});
