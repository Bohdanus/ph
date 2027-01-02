import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import CreateShapeDialog, { type CreateShapeParams } from '../CreateShapeDialog.tsx';

/**
 * Unit coverage for the dialog in isolation, so the field contract is pinned by the component
 * that owns it rather than only through `ShapeToolArea`'s gesture tests.
 *
 * `useDialogFocusContainment` is NOT mocked: it is the reason a dialog owns its keyboard in
 * this app, and a suite that stubbed it would pass whatever the component forgot to wire.
 * jsdom gives the hook a real document to own.
 */

const renderDialog = (props: Partial<React.ComponentProps<typeof CreateShapeDialog>> = {}) => {
  const onClose = vi.fn();
  const onCreate = vi.fn<(params: CreateShapeParams) => boolean | void>();
  const view = render(<CreateShapeDialog figure="rectangle" onClose={onClose} onCreate={onCreate} {...props} />);
  return { view, onClose, onCreate };
};

/** Replaces a number input's value the way a user typing into it would. */
const setNumber = (testId: string, value: string) => {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
};

const submit = () => {
  act(() => {
    fireEvent.click(screen.getByTestId('create-shape-dialog-submit-button'));
  });
};

describe('CreateShapeDialog', () => {
  describe('titles', () => {
    it.each([
      ['rectangle', 'Create Rectangle'],
      ['oval', 'Create Ellipse'],
      ['triangle', 'Create Triangle'],
      ['polygon', 'Create Polygon'],
    ] as const)('names the %s figure', (figure, title) => {
      renderDialog({ figure });
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    });
  });

  describe('fields', () => {
    it('offers Width, Height and From Center to every figure', () => {
      renderDialog({ figure: 'triangle' });
      expect(screen.getByTestId('create-shape-width-input')).toBeInTheDocument();
      expect(screen.getByTestId('create-shape-height-input')).toBeInTheDocument();
      expect(screen.getByTestId('create-shape-from-center')).toBeInTheDocument();
    });

    // `drawShape` reads `cornerRadius` in its rectangle branch only (`src/tools/shape.ts:240`),
    // so a radius on any other figure is a control that accepts a value and drops it.
    it('offers Corner Radius to the rectangle, whose renderer honours it', () => {
      renderDialog({ figure: 'rectangle' });
      expect(screen.getByTestId('create-shape-radius-input')).toBeInTheDocument();
    });

    it.each(['oval', 'triangle', 'polygon'] as const)('withholds Corner Radius from %s', (figure) => {
      renderDialog({ figure });
      expect(screen.queryByTestId('create-shape-radius-input')).not.toBeInTheDocument();
    });

    it('seeds the radius from the bar so the dialog opens on what the bar shows', () => {
      renderDialog({ figure: 'rectangle', cornerRadius: 9 });
      expect(screen.getByTestId('create-shape-radius-input')).toHaveValue(9);
    });

    it('defaults a rectangle with no radius from the bar to a square corner', () => {
      renderDialog({ figure: 'rectangle' });
      expect(screen.getByTestId('create-shape-radius-input')).toHaveValue(0);
    });
  });

  describe('the size it reports', () => {
    it('seeds 100 x 100, continuing the prompt default this dialog replaced', () => {
      renderDialog();
      expect(screen.getByTestId('create-shape-width-input')).toHaveValue(100);
      expect(screen.getByTestId('create-shape-height-input')).toHaveValue(100);
    });

    it('stays open with the typed size when the caller reports the write was refused (PEWORK-617)', () => {
      const { onClose, onCreate } = renderDialog();
      onCreate.mockReturnValueOnce(false);

      setNumber('create-shape-width-input', '240');
      setNumber('create-shape-height-input', '160');
      submit();

      expect(onCreate).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('create-shape-width-input')).toHaveValue(240);
      expect(screen.getByTestId('create-shape-height-input')).toHaveValue(160);

      // The same fields retry, and an accepted retry closes.
      submit();
      expect(onCreate).toHaveBeenCalledTimes(2);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('says so when the write is refused, and drops the notice once a field is edited', () => {
      const { onCreate } = renderDialog();
      onCreate.mockReturnValue(false);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      submit();
      expect(screen.getByRole('alert')).toHaveTextContent('The shape could not be applied. Nothing was changed.');

      setNumber('create-shape-width-input', '50');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      submit();
      expect(screen.getByRole('alert')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('create-shape-from-center'));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('inserts a new notice for a second refusal, so it is announced again', () => {
      const { onCreate } = renderDialog();
      onCreate.mockReturnValue(false);

      submit();
      const first = screen.getByRole('alert');
      submit();

      expect(screen.getByRole('alert')).not.toBe(first);
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    });

    it.each([true, undefined])('shows no notice when the caller returns %s', (answer) => {
      const { onCreate } = renderDialog();
      onCreate.mockReturnValue(answer);

      submit();

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('reports the typed size and closes', () => {
      const { onClose, onCreate } = renderDialog();

      setNumber('create-shape-width-input', '240');
      setNumber('create-shape-height-input', '160');
      submit();

      expect(onCreate).toHaveBeenCalledWith({ width: 240, height: 160, fromCenter: false, cornerRadius: 0 });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('reports From Center when it is checked', () => {
      const { onCreate } = renderDialog();

      fireEvent.click(screen.getByTestId('create-shape-from-center'));
      submit();

      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ fromCenter: true }));
    });

    it('seeds From Center from the Alt held at the press, and lets the user clear it', () => {
      const { onCreate } = renderDialog({ initialFromCenter: true });
      expect(screen.getByTestId('create-shape-from-center')).toBeChecked();

      fireEvent.click(screen.getByTestId('create-shape-from-center'));
      submit();

      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ fromCenter: false }));
    });

    it('reports a typed radius for a rectangle', () => {
      const { onCreate } = renderDialog({ figure: 'rectangle' });

      setNumber('create-shape-radius-input', '14');
      submit();

      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ cornerRadius: 14 }));
    });

    it('omits cornerRadius entirely for a figure that has no radius field', () => {
      const { onCreate } = renderDialog({ figure: 'polygon' });

      submit();

      // The key is absent rather than zero: a figure whose renderer has no radius branch must
      // not be handed a radius of 0 that reads as a deliberate value.
      expect(onCreate.mock.calls[0][0]).not.toHaveProperty('cornerRadius');
    });

    it('clamps a negative radius to zero', () => {
      const { onCreate } = renderDialog({ figure: 'rectangle' });

      setNumber('create-shape-radius-input', '-5');
      submit();

      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ cornerRadius: 0 }));
    });
  });

  describe('a size that cannot be drawn', () => {
    it.each([
      ['zero width', 'create-shape-width-input', '0', '100'],
      ['zero height', 'create-shape-height-input', '100', '0'],
      ['a negative width', 'create-shape-width-input', '-40', '100'],
    ])('refuses to submit on %s', (_label, widthId, width, height) => {
      const { onCreate } = renderDialog();

      setNumber(widthId, width);
      setNumber('create-shape-height-input', height);

      expect(screen.getByTestId('create-shape-dialog-submit-button')).toBeDisabled();
      fireEvent.submit(screen.getByTestId('create-shape-dialog-form'));
      expect(onCreate).not.toHaveBeenCalled();
    });

    // An emptied `<input type="number">` reports '', which `Number` would read as 0.
    it('refuses to submit on an emptied field', () => {
      const { onCreate } = renderDialog();

      setNumber('create-shape-width-input', '');

      expect(screen.getByTestId('create-shape-dialog-submit-button')).toBeDisabled();
      fireEvent.submit(screen.getByTestId('create-shape-dialog-form'));
      expect(onCreate).not.toHaveBeenCalled();
    });

    it('re-enables OK once the size is drawable again', () => {
      renderDialog();

      setNumber('create-shape-width-input', '0');
      expect(screen.getByTestId('create-shape-dialog-submit-button')).toBeDisabled();

      setNumber('create-shape-width-input', '10');
      expect(screen.getByTestId('create-shape-dialog-submit-button')).toBeEnabled();
    });
  });

  describe('a field being typed', () => {
    const input = (field: 'width' | 'height' | 'radius') => screen.getByTestId(`create-shape-${field}-input`);
    const okButton = () => screen.getByTestId('create-shape-dialog-submit-button');
    const directSubmit = () => fireEvent.submit(screen.getByTestId('create-shape-dialog-form'));

    /** What a browser reports for `-` or `1e`: an empty value marked `badInput`, which jsdom cannot produce. */
    const typeUnreadable = (field: 'width' | 'height' | 'radius') => {
      Object.defineProperty(input(field), 'validity', { configurable: true, get: () => ({ badInput: true }) });
      // `input` only: the value stays '', so React raises no `onChange` for it.
      fireEvent.input(input(field));
    };

    const expectRefused = async (onCreate: ReturnType<typeof vi.fn>) => {
      expect(okButton()).toBeDisabled();
      await userEvent.click(okButton());
      directSubmit();
      expect(onCreate).not.toHaveBeenCalled();
    };

    it.each(['width', 'height'] as const)('shows an emptied %s as blank and refuses it', async (field) => {
      const { onCreate } = renderDialog();

      await userEvent.click(input(field));
      await userEvent.keyboard('{End}{Backspace}{Backspace}{Backspace}');

      expect(input(field)).toHaveValue(null);
      expect(input(field)).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent('Width and Height must be whole numbers of 1 px or more.');
      await expectRefused(onCreate);
    });

    it('submits a size typed digit by digit exactly once', async () => {
      const { onCreate, onClose } = renderDialog({ figure: 'oval' });

      await userEvent.clear(input('width'));
      await userEvent.type(input('width'), '12');
      await userEvent.clear(input('height'));
      await userEvent.type(input('height'), '240');
      await userEvent.click(okButton());

      expect(onCreate.mock.calls).toEqual([[{ width: 12, height: 240, fromCenter: false }]]);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it.each(
      (['width', 'height'] as const).flatMap((field) => ['0', '-3', '1.5', '1e400'].map((value) => [field, value]))
    )('refuses a %s of %s', async (field, value) => {
      const { onCreate } = renderDialog();

      setNumber(`create-shape-${field}-input`, value as string);

      await expectRefused(onCreate);
    });

    it.each(['width', 'height'] as const)('refuses a %s the browser cannot read', async (field) => {
      const { onCreate } = renderDialog();

      await userEvent.clear(input(field));
      typeUnreadable(field);

      await expectRefused(onCreate);
    });

    it.each([
      ['an emptied', ''],
      ['a zero', '0'],
      ['a negative', '-5'],
    ])('commits %s radius as a square corner, keeping the text until then', async (_label, text) => {
      const { onCreate } = renderDialog({ cornerRadius: 9 });

      await userEvent.clear(input('radius'));
      if (text !== '') await userEvent.type(input('radius'), text);
      expect(input('radius')).toHaveValue(text === '' ? null : Number(text));
      await userEvent.click(okButton());

      expect(onCreate.mock.calls).toEqual([[{ width: 100, height: 100, fromCenter: false, cornerRadius: 0 }]]);
    });

    it('refuses a radius the browser cannot read rather than committing 0', async () => {
      const { onCreate } = renderDialog({ cornerRadius: 9 });

      await userEvent.clear(input('radius'));
      typeUnreadable('radius');

      expect(input('radius')).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent('Corner Radius must be a whole number.');
      await expectRefused(onCreate);
    });

    it.each(['2.5', '-2.5'])('refuses a radius of %s', async (value) => {
      const { onCreate } = renderDialog();

      setNumber('create-shape-radius-input', value);

      await expectRefused(onCreate);
    });

    it('keeps the typed text through a refused write, and one retry calls once', async () => {
      const { onCreate, onClose } = renderDialog({ cornerRadius: 9 });
      onCreate.mockReturnValueOnce(false);

      await userEvent.clear(input('radius'));
      await userEvent.type(input('radius'), '-5');
      await userEvent.click(okButton());

      expect(input('radius')).toHaveValue(-5);
      expect(screen.getByRole('alert')).toHaveTextContent('The shape could not be applied.');
      expect(onClose).not.toHaveBeenCalled();

      await userEvent.click(okButton());
      expect(onCreate).toHaveBeenCalledTimes(2);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('drops the refusal notice for an edit that only the browser can see', async () => {
      const { onCreate } = renderDialog({ cornerRadius: 9 });
      onCreate.mockReturnValue(false);

      await userEvent.clear(input('radius'));
      await userEvent.click(okButton());
      typeUnreadable('radius');

      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(screen.getByRole('alert')).toHaveTextContent('Corner Radius must be a whole number.');
    });
  });

  describe('close routes', () => {
    it('closes on Cancel without creating anything', () => {
      const { onClose, onCreate } = renderDialog();

      fireEvent.click(screen.getByTestId('create-shape-dialog-cancel-button'));

      expect(onCreate).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('closes on the backdrop click', () => {
      const { onClose, onCreate } = renderDialog();

      fireEvent.click(screen.getByTestId('create-shape-dialog-backdrop'));

      expect(onCreate).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('closes on the header close button', () => {
      const { onClose, onCreate } = renderDialog();

      fireEvent.click(screen.getByTestId('create-shape-dialog-close-button'));

      expect(onCreate).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('closes on Escape, from inside the panel', () => {
      const { onClose, onCreate } = renderDialog();

      fireEvent.keyDown(screen.getByTestId('create-shape-dialog'), { key: 'Escape' });

      expect(onCreate).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('stops the keys it eats from reaching the app shortcuts', () => {
      const { onClose, onCreate } = renderDialog();

      // The whole reason `useDialogFocusContainment` exists: the app's shortcut layer is one
      // document-level keydown whose only suppression test is whether the target is editable,
      // so an un-swallowed Cmd+Z here would undo whatever the user did before opening a dialog.
      fireEvent.keyDown(screen.getByTestId('create-shape-width-input'), { key: 'z', metaKey: true });

      expect(onCreate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('accessibility wiring', () => {
    it('is a modal dialog labelled by its own heading', () => {
      renderDialog();

      const dialog = screen.getByTestId('create-shape-dialog');
      expect(dialog).toHaveAttribute('role', 'dialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');

      const labelledBy = dialog.getAttribute('aria-labelledby');
      expect(labelledBy).not.toBeNull();
      expect(labelledBy!.length).toBeGreaterThan(0);
      expect(document.getElementById(labelledBy!)?.tagName).toBe('H2');
    });

    it('labels every field through a real label', () => {
      renderDialog({ figure: 'rectangle' });

      expect(screen.getByLabelText('Width (px)')).toBe(screen.getByTestId('create-shape-width-input'));
      expect(screen.getByLabelText('Height (px)')).toBe(screen.getByTestId('create-shape-height-input'));
      expect(screen.getByLabelText('Corner Radius (px)')).toBe(screen.getByTestId('create-shape-radius-input'));
      expect(screen.getByLabelText('From Center')).toBe(screen.getByTestId('create-shape-from-center'));
    });

    // `useDialogFocusContainment` opens focus on the first `input[type="number"]`, which is the
    // dialog's only job. A focus that started anywhere else means a keystroke would be lost.
    it('opens focus on the Width field', () => {
      renderDialog();
      expect(screen.getByTestId('create-shape-width-input')).toHaveFocus();
    });
  });

  describe('lifecycle', () => {
    // The caller is a tool area whose mount is not the dialog's, so an unmount-close here
    // would fire `onClose` a second time after the OK path already fired it.
    it('does not close itself on unmount', () => {
      const { view, onClose } = renderDialog();

      view.unmount();

      expect(onClose).not.toHaveBeenCalled();
    });
  });
});
