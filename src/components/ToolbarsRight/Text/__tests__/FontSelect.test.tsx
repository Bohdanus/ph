import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import { FONT_FAMILIES } from '../../../../tools/text.ts';
import FontSelect from '../FontSelect.tsx';

const EXPECTED_FONT_FAMILIES = [
  'Arial',
  'Helvetica',
  'Times New Roman',
  'Courier New',
  'Verdana',
  'Georgia',
  'Palatino',
  'Garamond',
  'Comic Sans MS',
  'Roboto',
  'Impact',
  'Trebuchet MS',
  'Tahoma',
  'Brush Script MT',
  'Inter',
  'Poppins',
  'Montserrat',
  'Open Sans',
  'Lato',
  'Source Sans Pro',
  'Nunito',
  'Merriweather',
  'Playfair Display',
  'Raleway',
  'Oswald',
  'Roboto Slab',
  'Ubuntu',
  'PT Sans',
  'Work Sans',
  'Muli',
  'Quicksand',
  'DM Sans',
  'Space Grotesk',
  'Outfit',
  'Plus Jakarta Sans',
  'Manrope',
  'Instrument Sans',
  'Syne',
  'Clash Display',
];

afterEach(cleanup);

function ControlledFontSelect({
  initial,
  onChange,
  onCommit,
}: {
  initial: string;
  onChange: (value: string, options?: { preview: boolean }) => void;
  onCommit: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <KeyboardEventsProvider>
      <FontSelect
        value={value}
        onChange={(next, options) => {
          onChange(next, options);
          setValue(next);
        }}
        onCommit={onCommit}
      />
    </KeyboardEventsProvider>
  );
}

function renderFontSelect(initial: string, onChange = vi.fn(), onCommit = vi.fn()) {
  const view = render(<ControlledFontSelect initial={initial} onChange={onChange} onCommit={onCommit} />);
  return { onChange, onCommit, view };
}

/** The trigger is identified by its production `id`, never by accessible name. */
const trigger = () => document.getElementById('font-family-select') as HTMLButtonElement;

/**
 * Popup options live in a list portalled to `document.body`, so they are addressed by that
 * list's own id rather than as siblings of the trigger. The list is `position: fixed` and
 * rendered outside the toolbar precisely so the toolbar's `overflow` cannot clip it.
 */
const popupList = () => document.getElementById('font-family-list');

const options = () => Array.from(document.querySelectorAll<HTMLButtonElement>('#font-family-list [role="option"]'));

const hasOption = (font: string) => options().some((el) => el.textContent === font);

const option = (font: string) => {
  const found = options().find((el) => el.textContent === font);
  if (!found) throw new Error(`no popup option rendered for ${font}`);
  return found;
};

const searchInput = () => document.querySelector<HTMLInputElement>('#font-family-list input[type="text"]');

const triggerText = () => trigger().textContent ?? '';

function press(key: string) {
  fireEvent.keyDown(document, { key, bubbles: true, cancelable: true });
}

describe('FontSelect closed state', () => {
  it('renders the current value and no font list', () => {
    renderFontSelect('Georgia');

    expect(triggerText()).toBe('Georgia');
    expect(options()).toHaveLength(0);
    for (const font of FONT_FAMILIES) {
      expect(hasOption(font)).toBe(false);
    }
  });

  it('exposes the trigger as a plain button with no popup or list semantics', () => {
    renderFontSelect('Arial');

    expect(trigger().tagName).toBe('BUTTON');
    expect(screen.getByRole('button', { name: 'Arial' })).toBe(trigger());
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('styles the trigger with the selected font family', () => {
    renderFontSelect('Impact');

    expect(trigger()).toHaveStyle({ fontFamily: 'Impact' });
  });

  // This was an `it.fails` tripwire. The pin is removed in the same change that adds the
  // attribute, rather than left to fail loudly at some later, unrelated edit.
  it('reports the open/closed state through aria-expanded', () => {
    renderFontSelect('Arial');

    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    expect(trigger()).toHaveAttribute('aria-haspopup', 'listbox');
    expect(trigger()).not.toHaveAttribute('aria-controls');

    fireEvent.click(trigger());

    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    expect(trigger()).toHaveAttribute('aria-controls', 'font-family-options');
  });

  it('exposes the popup as a listbox (FontSelect.tsx, the portalled popup)', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });
});

describe('FontSelect popup rendering', () => {
  it('renders the full font list on the first open', () => {
    renderFontSelect('Arial');

    fireEvent.click(trigger());

    expect(FONT_FAMILIES).toEqual(EXPECTED_FONT_FAMILIES);
    expect(options().map((el) => el.textContent)).toEqual(FONT_FAMILIES);
  });

  it('highlights the active font with a selected background class', () => {
    renderFontSelect('Georgia');

    fireEvent.click(trigger());

    expect(option('Georgia')).toHaveClass('bg-blue-600');
    expect(option('Arial')).not.toHaveClass('bg-blue-600');
  });

  it('styles every option with its own font family', () => {
    renderFontSelect('Arial');

    fireEvent.click(trigger());

    expect(option('Impact')).toHaveStyle({ fontFamily: 'Impact' });
    expect(option('Courier New')).toHaveStyle({ fontFamily: 'Courier New' });
  });

  it('rotates the chevron while the popup is open', () => {
    renderFontSelect('Arial');
    expect(trigger().querySelector('svg')).not.toHaveClass('rotate-180');

    fireEvent.click(trigger());

    expect(trigger().querySelector('svg')).toHaveClass('rotate-180');
  });

  it('marks the active font with aria-selected (the portalled popup options)', () => {
    renderFontSelect('Georgia');
    fireEvent.click(trigger());

    expect(option('Georgia')).toHaveAttribute('aria-selected', 'true');
    expect(option('Arial')).toHaveAttribute('aria-selected', 'false');
  });
});

describe('FontSelect open/close toggling', () => {
  it('opens and closes on repeated trigger clicks without calling onChange', () => {
    const { onChange } = renderFontSelect('Arial');

    fireEvent.click(trigger());
    expect(hasOption('Impact')).toBe(true);

    fireEvent.click(trigger());
    expect(hasOption('Impact')).toBe(false);

    fireEvent.click(trigger());
    expect(hasOption('Impact')).toBe(true);

    expect(onChange).not.toHaveBeenCalled();
    expect(triggerText()).toBe('Arial');
  });

  it('re-opens without re-emitting the current font', () => {
    const { onChange } = renderFontSelect('Arial');

    fireEvent.click(trigger());
    fireEvent.click(trigger());
    fireEvent.click(trigger());

    expect(onChange).not.toHaveBeenCalled();
  });

  it('restores a hover preview when the trigger closes the popup without committing it', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');

    fireEvent.click(trigger());
    fireEvent.mouseEnter(option('Impact'));
    expect(triggerText()).toBe('Impact');

    fireEvent.click(trigger());

    expect(triggerText()).toBe('Arial');
    expect(onChange).toHaveBeenLastCalledWith('Arial', { preview: false });
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe('FontSelect search functionality', () => {
  it('shows search input when dropdown opens', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const input = searchInput();
    expect(input).not.toBeNull();
    expect(input?.placeholder).toBe('Search fonts...');
  });

  it('focuses search input when dropdown opens', async () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    // The focus effect runs after render, so we need to wait for it
    await vi.waitFor(() => {
      const input = searchInput();
      expect(document.activeElement).toBe(input);
    });
  });

  it('filters fonts as user types', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'rob' } });

    expect(hasOption('Roboto')).toBe(true);
    expect(hasOption('Roboto Slab')).toBe(true);
    expect(hasOption('Arial')).toBe(false);
    expect(hasOption('Helvetica')).toBe(false);
  });

  it('shows all fonts when search is cleared', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'rob' } });
    expect(hasOption('Roboto')).toBe(true);
    expect(hasOption('Arial')).toBe(false);

    fireEvent.change(input, { target: { value: '' } });
    expect(hasOption('Arial')).toBe(true);
    expect(hasOption('Helvetica')).toBe(true);
    expect(hasOption('Roboto')).toBe(true);
  });

  it('is case-insensitive when filtering', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'INTER' } });

    expect(hasOption('Inter')).toBe(true);
    expect(hasOption('Arial')).toBe(false);
  });

  it('filters with partial matches', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'sans' } });

    expect(hasOption('Open Sans')).toBe(true);
    expect(hasOption('Source Sans Pro')).toBe(true);
    expect(hasOption('Work Sans')).toBe(true);
    expect(hasOption('DM Sans')).toBe(true);
    expect(hasOption('Arial')).toBe(false);
  });

  it('clears search when Escape is pressed', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'rob' } });
    expect(input.value).toBe('rob');

    press('Escape');

    // Popup closes on Escape; re-open and verify search was cleared
    fireEvent.click(trigger());
    const reopenedInput = searchInput()!;
    expect(reopenedInput.value).toBe('');
    expect(hasOption('Arial')).toBe(true);
    expect(hasOption('Roboto')).toBe(true);
  });
});

describe('FontSelect selection', () => {
  it('commits the clicked font, updates the trigger and closes the popup', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());

    fireEvent.click(option('Impact'));

    expect(onChange).toHaveBeenCalledExactlyOnceWith('Impact', { preview: false });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith('Impact');
    expect(hasOption('Impact')).toBe(false);
    expect(triggerText()).toBe('Impact');
  });

  it('previews the hovered font without committing a preference', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());

    fireEvent.mouseEnter(option('Garamond'));

    expect(onChange).toHaveBeenCalledExactlyOnceWith('Garamond', { preview: true });
    expect(onCommit).not.toHaveBeenCalled();
    expect(triggerText()).toBe('Garamond');
    expect(hasOption('Garamond')).toBe(true);
  });

  it('emits one onChange per hovered font in order', () => {
    const { onChange } = renderFontSelect('Arial');
    fireEvent.click(trigger());

    fireEvent.mouseEnter(option('Verdana'));
    fireEvent.mouseEnter(option('Tahoma'));

    expect(onChange.mock.calls).toEqual([
      ['Verdana', { preview: true }],
      ['Tahoma', { preview: true }],
    ]);
  });

  it('moves the highlight to the newly committed font on the next open', () => {
    const { onChange } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    fireEvent.click(option('Palatino'));

    fireEvent.click(trigger());

    expect(option('Palatino')).toHaveClass('bg-blue-600');
    expect(option('Arial')).not.toHaveClass('bg-blue-600');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('Palatino', { preview: false });
  });
});

describe('FontSelect dismissals', () => {
  it('restores the font that was active when the popup opened on Escape without committing', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    fireEvent.mouseEnter(option('Impact'));
    onChange.mockClear();

    press('Escape');

    expect(onChange).toHaveBeenCalledExactlyOnceWith('Arial', { preview: false });
    expect(onCommit).not.toHaveBeenCalled();
    expect(hasOption('Impact')).toBe(false);
    expect(triggerText()).toBe('Arial');
  });

  it('rolls back after A to B to A hover even when the last preview equals the opening font', () => {
    const { onChange } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    fireEvent.mouseEnter(option('Impact'));
    fireEvent.mouseEnter(option('Arial'));
    onChange.mockClear();

    press('Escape');

    expect(onChange).toHaveBeenCalledExactlyOnceWith('Arial', { preview: false });
    expect(triggerText()).toBe('Arial');
  });

  it('restores a hover preview when Escape is pressed in the focused search input', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());

    const input = searchInput()!;
    expect(document.activeElement).toBe(input);
    fireEvent.mouseEnter(option('Impact'));
    expect(triggerText()).toBe('Impact');

    fireEvent.keyDown(input, { key: 'Escape', bubbles: true, cancelable: true });

    expect(popupList()).toBeNull();
    expect(triggerText()).toBe('Arial');
    expect(onChange).toHaveBeenLastCalledWith('Arial', { preview: false });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('reverts to the committed font, not the value at open time, on Escape', () => {
    const { onChange } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    fireEvent.click(option('Impact'));
    onChange.mockClear();

    fireEvent.click(trigger());
    fireEvent.mouseEnter(option('Roboto'));
    onChange.mockClear();
    press('Escape');

    expect(onChange).toHaveBeenCalledExactlyOnceWith('Impact', { preview: false });
    expect(triggerText()).toBe('Impact');
  });

  it('ignores Escape while the popup is closed', () => {
    const { onChange } = renderFontSelect('Arial');

    press('Escape');

    expect(onChange).not.toHaveBeenCalled();
    expect(triggerText()).toBe('Arial');
  });

  it('restores the open-time font and closes on a mousedown outside the dropdown', () => {
    const { onChange } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    fireEvent.mouseEnter(option('Comic Sans MS'));
    onChange.mockClear();

    fireEvent.mouseDown(document.body);

    expect(onChange).toHaveBeenCalledExactlyOnceWith('Arial', { preview: false });
    expect(hasOption('Comic Sans MS')).toBe(false);
  });

  it('ignores a mousedown inside the dropdown', () => {
    const { onChange } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    onChange.mockClear();

    fireEvent.mouseDown(trigger());
    fireEvent.mouseDown(option('Roboto'));

    expect(onChange).not.toHaveBeenCalled();
    expect(hasOption('Roboto')).toBe(true);
  });

  it('ignores a mousedown outside the dropdown while the popup is already closed', () => {
    const { onChange } = renderFontSelect('Arial');

    fireEvent.mouseDown(document.body);

    expect(onChange).not.toHaveBeenCalled();
    expect(options()).toHaveLength(0);
  });

  it('does not fire the outside-mousedown handler after unmount', () => {
    const onChange = vi.fn();
    const { view } = renderFontSelect('Arial', onChange);
    fireEvent.click(trigger());
    onChange.mockClear();

    view.unmount();
    fireEvent.mouseDown(document.body);

    expect(onChange).not.toHaveBeenCalled();
  });
});

const compositionCases = [
  { label: 'native composition flag', isComposing: true, keyCode: 0 },
  { label: 'legacy composition key code', isComposing: false, keyCode: 229 },
];

function composingSearchKey(
  input: HTMLInputElement,
  key: 'Enter' | 'Escape',
  composition: (typeof compositionCases)[number]
) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    isComposing: composition.isComposing,
  });
  Object.defineProperty(event, 'keyCode', { value: composition.keyCode });
  expect(event.isComposing || event.keyCode === 229).toBe(true);
  fireEvent(input, event);
  return event;
}

describe('FontSelect keyboard interaction', () => {
  it('selects the highlighted search result once using the focused input', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    const input = searchInput()!;
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Roboto' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(option('Roboto').id);
    const editorKey = vi.fn();
    document.addEventListener('keydown', editorKey);
    try {
      fireEvent.keyDown(input, { key: 'Enter', bubbles: true, cancelable: true });
    } finally {
      document.removeEventListener('keydown', editorKey);
    }
    expect(onCommit).toHaveBeenCalledExactlyOnceWith('Roboto');
    expect(onChange).toHaveBeenLastCalledWith('Roboto', { preview: false });
    expect(editorKey).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger());
    expect(popupList()).toBeNull();
  });

  it.each(compositionCases)('keeps the active preview on composing Escape ($label)', (composition) => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    const input = searchInput()!;
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Roboto' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', option('Roboto').id);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('Roboto', { preview: true });

    const documentKey = vi.fn();
    document.addEventListener('keydown', documentKey);
    try {
      expect(composingSearchKey(input, 'Escape', composition).defaultPrevented).toBe(false);
    } finally {
      document.removeEventListener('keydown', documentKey);
    }
    expect(searchInput()).toBe(input);
    expect(documentKey).not.toHaveBeenCalled();
    expect(input).toHaveValue('Roboto');
    expect(document.activeElement).toBe(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onChange.mock.calls).toEqual([
      ['Roboto', { preview: true }],
      ['Arial', { preview: false }],
    ]);
    expect(onCommit).not.toHaveBeenCalled();
    expect(popupList()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    fireEvent.click(trigger());
    expect(searchInput()).toHaveValue('');
  });

  it.each(compositionCases)(
    'waits for ordinary Enter before committing a highlighted result ($label)',
    (composition) => {
      const { onChange, onCommit } = renderFontSelect('Arial');
      fireEvent.click(trigger());
      const input = searchInput()!;
      expect(document.activeElement).toBe(input);
      fireEvent.change(input, { target: { value: 'Roboto' } });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input).toHaveAttribute('aria-activedescendant', option('Roboto').id);
      expect(onChange).toHaveBeenCalledExactlyOnceWith('Roboto', { preview: true });

      const documentKey = vi.fn();
      document.addEventListener('keydown', documentKey);
      try {
        expect(composingSearchKey(input, 'Enter', composition).defaultPrevented).toBe(false);
        expect(documentKey).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', documentKey);
      }
      expect(onCommit).not.toHaveBeenCalled();
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(searchInput()).toBe(input);
      expect(document.activeElement).toBe(input);

      expect(fireEvent.keyDown(input, { key: 'Enter', bubbles: true, cancelable: true })).toBe(false);
      expect(onCommit).toHaveBeenCalledExactlyOnceWith('Roboto');
      expect(onChange.mock.calls).toEqual([
        ['Roboto', { preview: true }],
        ['Roboto', { preview: false }],
      ]);
      expect(document.activeElement).toBe(trigger());
      expect(popupList()).toBeNull();
    }
  );

  it('does not commit without a highlighted result or when no fonts match', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'Roboto' } });
    expect(hasOption('Roboto')).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: 'no-such-font' } });
    expect(options()).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(searchInput()).toBe(input);
  });

  it('restores a keyboard preview when focus leaves without committing or stealing focus', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'Roboto' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(onChange).toHaveBeenLastCalledWith('Roboto', { preview: true });
    const outside = document.createElement('button');
    document.body.append(outside);
    act(() => outside.focus());
    expect(popupList()).toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(onChange).toHaveBeenLastCalledWith('Arial', { preview: false });
    expect(onCommit).not.toHaveBeenCalled();
    outside.remove();
  });

  it('closes on a trigger click after a keyboard preview without reopening', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    const input = searchInput()!;
    fireEvent.change(input, { target: { value: 'Roboto' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    // The trigger must keep the input focused through mousedown until its click closes.
    expect(fireEvent.mouseDown(trigger(), { cancelable: true })).toBe(false);
    fireEvent.click(trigger());
    expect(popupList()).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith('Arial', { preview: false });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('keeps keyboard highlighting when scrolling moves an option under the pointer', () => {
    const { onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    const input = searchInput()!;
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const last = option(FONT_FAMILIES[FONT_FAMILIES.length - 1]);
    expect(input.getAttribute('aria-activedescendant')).toBe(last.id);
    fireEvent.mouseEnter(option('Arial'));
    expect(input.getAttribute('aria-activedescendant')).toBe(last.id);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(FONT_FAMILIES[FONT_FAMILIES.length - 1]);
  });

  it('keeps the popup open for unrelated keys', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    press('a');

    expect(hasOption('Impact')).toBe(true);
  });

  it('opens the popup from the keyboard through native button activation', () => {
    renderFontSelect('Arial');

    fireEvent.click(trigger(), { detail: 0 });

    expect(hasOption('Impact')).toBe(true);
  });
});

describe('FontSelect popup portal', () => {
  /** jsdom reports a zero rect for everything, so the trigger's geometry is stubbed. */
  function stubTriggerRect(rect: Partial<DOMRect>) {
    const full = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, ...rect } as DOMRect;
    vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue(full);
    return full;
  }

  it('renders the popup outside the toolbar so no ancestor can clip it', () => {
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const list = popupList();
    expect(list).not.toBeNull();
    // The list is a child of <body>, not a descendant of the trigger's wrapper. A popup
    // anchored `absolute` inside the toolbar renders as an 8px sliver the moment the
    // toolbar becomes a scroll container, which is what the tablet band does.
    expect(list?.parentElement).toBe(document.body);
    expect(trigger().contains(list as Node)).toBe(false);
  });

  it('anchors the popup just below the trigger, matching its width', () => {
    stubTriggerRect({ top: 120, left: 300, bottom: 156, width: 220 });
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    const list = popupList() as HTMLElement;
    // `fixed` is a Tailwind class, so jsdom has no computed style for it; only the
    // coordinates are inline, and those are what the anchor is actually made of.
    expect(list).toHaveClass('fixed');
    expect(list.style.left).toBe('300px');
    expect(list.style.width).toBe('220px');
    expect(list.style.top).toBe('160px');
    expect(list.style.bottom).toBe('');
  });

  it('flips above the trigger when the list would not fit below it', () => {
    // A trigger near the bottom of a short window: 700px tall, trigger bottom at 680.
    // The list wants 240px, so it opens upward instead of off-screen.
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true, writable: true });
    stubTriggerRect({ top: 644, left: 40, bottom: 680, width: 200 });

    try {
      renderFontSelect('Arial');
      fireEvent.click(trigger());

      const list = popupList() as HTMLElement;
      // The list's bottom edge sits one gutter (4px) above the trigger's TOP edge
      // (700 - 644 + 4), not above its bottom edge.
      expect(list.style.bottom).toBe('60px');
      expect(list.style.top).toBe('');
    } finally {
      Object.defineProperty(window, 'innerHeight', {
        value: originalInnerHeight,
        configurable: true,
        writable: true,
      });
    }
  });

  it('keeps the popup inside the right edge on a narrow window', () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 300, configurable: true, writable: true });
    // A trigger that would place the list 20px from a 300px-wide window.
    stubTriggerRect({ top: 40, left: 200, bottom: 76, width: 180 });

    try {
      renderFontSelect('Arial');
      fireEvent.click(trigger());

      const list = popupList() as HTMLElement;
      const left = Number.parseFloat(list.style.left);
      expect(left + 180).toBeLessThanOrEqual(300);
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        value: originalInnerWidth,
        configurable: true,
        writable: true,
      });
    }
  });

  it('repositions on window resize while open, and stops once closed', () => {
    stubTriggerRect({ top: 100, left: 50, bottom: 136, width: 200 });
    renderFontSelect('Arial');
    fireEvent.click(trigger());
    expect((popupList() as HTMLElement).style.top).toBe('140px');

    // Move the trigger, then resize: the portal must follow its anchor.
    stubTriggerRect({ top: 300, left: 50, bottom: 336, width: 200 });
    fireEvent(window, new Event('resize'));
    expect((popupList() as HTMLElement).style.top).toBe('340px');

    fireEvent.click(trigger());
    stubTriggerRect({ top: 500, left: 50, bottom: 536, width: 200 });
    fireEvent(window, new Event('resize'));
    expect(popupList()).toBeNull();
  });

  it('removes its resize and scroll listeners on close', () => {
    const removeEventListener = vi.spyOn(window, 'removeEventListener');
    renderFontSelect('Arial');
    fireEvent.click(trigger());

    fireEvent.click(trigger());

    const removed = removeEventListener.mock.calls.map((call) => call[0]);
    expect(removed).toContain('resize');
    expect(removed).toContain('scroll');
  });
});

describe('FontSelect viewport fit', () => {
  /** jsdom reports a zero rect for everything, so the trigger's geometry is stubbed. */
  function stubTriggerRect(rect: Partial<DOMRect>) {
    const full = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, ...rect } as DOMRect;
    vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue(full);
  }

  const withInnerHeight = (height: number, run: () => void) => {
    const original = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
    try {
      run();
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: original, configurable: true, writable: true });
    }
  };

  it('caps the list to the room below when neither side fits', () => {
    // A 300px window with the trigger at y=100 leaves 200px below and 100px above — neither
    // is the 240px the list wants. The old rule opened downward at a fixed `top` and let the
    // tail run below the fold, unreachable.
    withInnerHeight(300, () => {
      stubTriggerRect({ top: 100, left: 40, bottom: 136, width: 200 });
      renderFontSelect('Arial');
      fireEvent.click(trigger());

      const list = popupList() as HTMLElement;
      const maxHeight = Number.parseFloat(list.style.maxHeight);
      // Room below is innerHeight - bottom - GUTTER = 300 - 136 - 4 = 160; room above is
      // top - GUTTER - margin = 100 - 4 - 8 = 88. The side with more room wins.
      expect(maxHeight).toBe(160);
      expect(maxHeight, 'the list must fit the space it opens into').toBeLessThanOrEqual(160);
    });
  });

  it('flips upward and caps to the room above when the room above is larger', () => {
    // Trigger near the bottom: 80px below, 300px above. Flipped, and the 240px cap applies.
    withInnerHeight(400, () => {
      stubTriggerRect({ top: 300, left: 40, bottom: 320, width: 200 });
      renderFontSelect('Arial');
      fireEvent.click(trigger());

      const list = popupList() as HTMLElement;
      expect(list.style.bottom).not.toBe('');
      expect(list.style.top).toBe('');
      expect(Number.parseFloat(list.style.maxHeight)).toBe(240);
    });
  });

  it('never positions the list further from an edge than the room available', () => {
    // The general property: whatever the geometry, the list's height cannot exceed the space
    // on the side it opens into, or part of it is off-viewport with no way to scroll it in.
    for (const [height, top, bottom] of [
      [300, 100, 136],
      [400, 300, 320],
      [800, 700, 716],
      [200, 20, 60],
    ] as const) {
      withInnerHeight(height, () => {
        vi.restoreAllMocks();
        stubTriggerRect({ top, left: 40, bottom, width: 200 });
        renderFontSelect('Arial');
        fireEvent.click(trigger());

        const list = popupList() as HTMLElement;
        const maxHeight = Number.parseFloat(list.style.maxHeight);
        const openedUp = list.style.top === '';

        expect(maxHeight, `height ${height}, trigger at ${top}`).toBeGreaterThan(0);
        expect(maxHeight).toBeLessThanOrEqual(240);
        const room = openedUp ? top - 12 : height - bottom - 4;
        expect(maxHeight, `list must fit the ${openedUp ? 'above' : 'below'} space`).toBeLessThanOrEqual(
          Math.max(0, room)
        );
        cleanup();
      });
    }
  });
});

describe('FontSelect reopen and focus (PEWORK-594)', () => {
  const openAndSearch = (query: string) => {
    fireEvent.click(trigger());
    fireEvent.change(searchInput()!, { target: { value: query } });
  };

  it('starts a reopened popup with an empty search and the full list after a committed selection', () => {
    renderFontSelect('Arial');
    openAndSearch('rob');
    expect(hasOption('Arial')).toBe(false);

    fireEvent.click(option('Roboto'));
    fireEvent.click(trigger());

    expect(searchInput()!.value).toBe('');
    expect(hasOption('Arial')).toBe(true);
    expect(options()).toHaveLength(FONT_FAMILIES.length);
  });

  it('commits the selected font once and keeps preview and preference behaviour', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    openAndSearch('rob');
    fireEvent.mouseEnter(option('Roboto'));
    fireEvent.click(option('Roboto'));

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('Roboto');
    expect(onChange).toHaveBeenLastCalledWith('Roboto', { preview: false });
  });

  it('returns focus to the trigger when a selection is made from the popup', () => {
    renderFontSelect('Arial');
    openAndSearch('rob');
    option('Roboto').focus();

    fireEvent.click(option('Roboto'));

    expect(popupList()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('returns focus to the trigger on Escape from the search input, without committing', () => {
    const { onCommit } = renderFontSelect('Arial');
    openAndSearch('rob');
    expect(document.activeElement).toBe(searchInput());

    press('Escape');

    expect(popupList()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('returns focus to the trigger on Escape from a focused option, and rolls a hover preview back once', () => {
    const { onChange, onCommit } = renderFontSelect('Arial');
    fireEvent.click(trigger());
    fireEvent.mouseEnter(option('Roboto'));
    option('Roboto').focus();
    onChange.mockClear();

    press('Escape');

    expect(document.activeElement).toBe(trigger());
    expect(onCommit).not.toHaveBeenCalled();
    expect(onChange.mock.calls.filter(([font]) => font === 'Arial')).toHaveLength(1);
    expect(triggerText()).toBe('Arial');
  });

  it('returns focus to the trigger when the popup is closed by the trigger while the search field holds focus', () => {
    // A click does not move focus onto a button in every browser, so the search field can still hold it.
    renderFontSelect('Arial');
    fireEvent.click(trigger());
    expect(document.activeElement).toBe(searchInput());

    fireEvent.click(trigger());

    expect(popupList()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('does not steal focus from a control the user clicked outside the popup', () => {
    renderFontSelect('Arial');
    const other = document.createElement('button');
    document.body.appendChild(other);
    try {
      fireEvent.click(trigger());
      fireEvent.change(searchInput()!, { target: { value: 'rob' } });

      other.focus();
      fireEvent.mouseDown(other);

      expect(popupList()).toBeNull();
      expect(document.activeElement).toBe(other);
    } finally {
      other.remove();
    }
  });

  it('does not pull focus back to the trigger when Escape closes a popup that no longer holds focus', () => {
    renderFontSelect('Arial');
    const other = document.createElement('button');
    document.body.appendChild(other);
    try {
      fireEvent.click(trigger());
      other.focus();

      press('Escape');

      expect(document.activeElement).toBe(other);
    } finally {
      other.remove();
    }
  });

  it('shows the full list after search, no-match, Escape and reopen, repeatedly', () => {
    renderFontSelect('Arial');
    for (let round = 0; round < 3; round++) {
      openAndSearch('zzzz-no-such-font');
      expect(options()).toHaveLength(0);
      press('Escape');
      fireEvent.click(trigger());
      expect(searchInput()!.value).toBe('');
      expect(options()).toHaveLength(FONT_FAMILIES.length);
      press('Escape');
    }
  });

  it('closes cleanly and does not throw when unmounted while open', () => {
    const { view } = renderFontSelect('Arial');
    openAndSearch('rob');

    expect(() => view.unmount()).not.toThrow();
    expect(popupList()).toBeNull();
  });
});
