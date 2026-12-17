import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PhotoStrip, { type PhotoStripPhoto } from '../PhotoStrip.tsx';

const A: PhotoStripPhoto = { id: 'a', label: 'cat.jpg', dirty: false };
const B: PhotoStripPhoto = { id: 'b', label: 'dog.jpg', dirty: false };
const C: PhotoStripPhoto = { id: 'c', label: 'bird.jpg', dirty: false };

const onActivate = vi.fn();
const onClose = vi.fn();

function mount(photos: readonly PhotoStripPhoto[], activeId: string | null = photos[0]?.id ?? null) {
  const ui = (p: readonly PhotoStripPhoto[], a: string | null) => (
    <PhotoStrip photos={p} activeId={a} onActivate={onActivate} onClose={onClose} />
  );
  const view = render(ui(photos, activeId));
  return { ...view, rerenderWith: (p: readonly PhotoStripPhoto[], a: string | null) => view.rerender(ui(p, a)) };
}

const tabs = () => screen.getAllByRole('tab');
const closers = () => screen.getAllByTestId('photo-strip-close');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PhotoStrip visibility', () => {
  it('renders nothing for zero photos', () => {
    const { container } = mount([], null);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing for one photo', () => {
    const { container } = mount([A]);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders a tablist with one tab per photo for two photos', () => {
    mount([A, B]);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(tabs()).toHaveLength(2);
  });

  it('marks only the active tab selected', () => {
    mount([A, B], 'b');
    expect(tabs().map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true']);
  });
});

describe('PhotoStrip naming and identity', () => {
  it('distinguishes duplicate filenames by position', () => {
    mount([A, { id: 'x', label: 'cat.jpg', dirty: false }, B]);
    expect(tabs().map((t) => t.textContent)).toEqual(['cat.jpg (1)', 'cat.jpg (2)', 'dog.jpg']);
  });

  it('does not add an ordinal to unique labels', () => {
    mount([A, B]);
    expect(tabs().map((t) => t.textContent)).toEqual(['cat.jpg', 'dog.jpg']);
  });

  it('keeps every generated name unique when a label already looks like an ordinal', () => {
    mount([
      { id: '1', label: 'IMG', dirty: false },
      { id: '2', label: 'IMG', dirty: false },
      { id: '3', label: 'IMG (2)', dirty: false },
    ]);
    const texts = tabs().map((t) => t.textContent);
    expect(new Set(texts).size).toBe(3);
    expect(texts[2]).toBe('IMG (2)');
    const names = closers().map((c) => c.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(3);
    fireEvent.click(closers()[1]);
    expect(onClose).toHaveBeenCalledWith('2');
  });

  it('keeps photos with the same label but different ids distinct for activate and close', () => {
    mount([A, { id: 'x', label: 'cat.jpg', dirty: false }], 'a');
    fireEvent.click(tabs()[1]);
    expect(onActivate).toHaveBeenCalledWith('x');
    fireEvent.click(closers()[1]);
    expect(onClose).toHaveBeenCalledWith('x');
    expect(onClose).not.toHaveBeenCalledWith('a');
  });

  it('keeps identity by id when the photos are reordered', () => {
    const { rerenderWith } = mount([A, B, C], 'b');
    rerenderWith([C, B, A], 'b');
    expect(tabs().map((t) => t.getAttribute('data-photo-id'))).toEqual(['c', 'b', 'a']);
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('data-photo-id', 'b');
    fireEvent.click(closers()[0]);
    expect(onClose).toHaveBeenCalledWith('c');
  });

  it('moves the same DOM node when photos are reordered', () => {
    const { rerenderWith } = mount([A, B, C], 'a');
    const nodeB = tabs()[1];
    rerenderWith([C, B, A], 'a');
    expect(tabs()[1]).toBe(nodeB);
    expect(tabs()[0]).not.toBe(nodeB);
    const nodeA = screen.getByRole('tab', { selected: true });
    rerenderWith([A, B, C], 'a');
    expect(screen.getByRole('tab', { selected: true })).toBe(nodeA);
  });

  it('moves the ordinal with position, not identity, after a reorder', () => {
    const x = { id: 'x', label: 'cat.jpg', dirty: false };
    const { rerenderWith } = mount([A, x]);
    rerenderWith([x, A], 'a');
    const names = tabs().map((t) => [t.getAttribute('data-photo-id'), t.textContent]);
    expect(names).toEqual([
      ['x', 'cat.jpg (1)'],
      ['a', 'cat.jpg (2)'],
    ]);
  });
});

describe('PhotoStrip dirty state and close', () => {
  it('shows an accessible dirty badge only on dirty photos', () => {
    mount([{ ...A, dirty: true }, B]);
    expect(within(tabs()[0]).getByText('unsaved changes')).toBeInTheDocument();
    expect(within(tabs()[1]).queryByText('unsaved changes')).toBeNull();
    expect(screen.getAllByTestId('photo-strip-dirty')).toHaveLength(1);
  });

  it('close click calls onClose once with that id and never activates', () => {
    mount([A, B, C], 'a');
    fireEvent.click(closers()[2]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('c');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('close click does not bubble to ancestors', () => {
    const parentClick = vi.fn();
    render(
      <div onClick={parentClick}>
        <PhotoStrip photos={[A, B]} activeId="a" onActivate={onActivate} onClose={onClose} />
      </div>
    );
    fireEvent.click(closers()[1]);
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('names a dirty close control as a discard and a clean one as a plain close', () => {
    mount([{ ...A, dirty: true }, B]);
    expect(closers()[0]).toHaveAccessibleName('Discard unsaved changes and close cat.jpg');
    expect(closers()[1]).toHaveAccessibleName('Close dog.jpg');
  });

  it('opens no dialog or confirm UI when closing a dirty photo', () => {
    mount([{ ...A, dirty: true }, B]);
    fireEvent.click(closers()[0]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByText(/\bsave\b/i)).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a tab click activates that id and does not close', () => {
    mount([A, B], 'a');
    fireEvent.click(tabs()[1]);
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith('b');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('PhotoStrip keyboard', () => {
  it('uses a roving tabindex on the active tab', () => {
    mount([A, B, C], 'b');
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
  });

  it('falls back to the first tab when nothing is active', () => {
    mount([A, B], null);
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1]);
  });

  it('arrow keys move focus with wrap, without activating or closing', () => {
    mount([A, B, C], 'a');
    tabs()[0].focus();
    fireEvent.keyDown(tabs()[0], { key: 'ArrowRight' });
    expect(tabs()[1]).toHaveFocus();
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    fireEvent.keyDown(tabs()[1], { key: 'ArrowLeft' });
    fireEvent.keyDown(tabs()[0], { key: 'ArrowLeft' });
    expect(tabs()[2]).toHaveFocus();
    fireEvent.keyDown(tabs()[2], { key: 'ArrowRight' });
    expect(tabs()[0]).toHaveFocus();
    expect(onActivate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Home and End jump to the ends', () => {
    mount([A, B, C], 'b');
    tabs()[1].focus();
    fireEvent.keyDown(tabs()[1], { key: 'End' });
    expect(tabs()[2]).toHaveFocus();
    fireEvent.keyDown(tabs()[2], { key: 'Home' });
    expect(tabs()[0]).toHaveFocus();
  });

  it('Enter and Space activate the focused tab only', () => {
    mount([A, B, C], 'a');
    fireEvent.keyDown(tabs()[1], { key: 'Enter' });
    expect(onActivate).toHaveBeenLastCalledWith('b');
    fireEvent.keyDown(tabs()[2], { key: ' ' });
    expect(onActivate).toHaveBeenLastCalledWith('c');
    expect(onActivate).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('plain focus changes never activate or close', () => {
    mount([A, B], 'a');
    tabs()[1].focus();
    fireEvent.focus(tabs()[1]);
    tabs()[0].focus();
    expect(onActivate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores shortcuts typed in an input inside the strip', () => {
    mount([A, B], 'a');
    const input = document.createElement('input');
    screen.getByRole('tablist').appendChild(input);
    input.focus();
    for (const key of ['ArrowRight', 'Home', 'End', 'Enter', ' ']) fireEvent.keyDown(input, { key });
    expect(onActivate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(tabs()[0]).not.toHaveFocus();
    expect(tabs()[1]).not.toHaveFocus();
  });

  it('ignores shortcuts from an editable field nested inside a tab', () => {
    mount([A, B], 'a');
    const field = document.createElement('input');
    tabs()[0].appendChild(field);
    for (const key of ['ArrowRight', 'End', 'Enter', ' ']) fireEvent.keyDown(field, { key });
    expect(onActivate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(tabs()[1]).not.toHaveFocus();
  });

  it('ignores shortcuts in a textarea and a contenteditable element', () => {
    mount([A, B], 'a');
    const list = screen.getByRole('tablist');
    const area = document.createElement('textarea');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    list.append(area, editable);
    for (const el of [area, editable]) for (const key of ['Delete', 'Enter', ' ']) fireEvent.keyDown(el, { key });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves modified key chords alone', () => {
    mount([A, B], 'a');
    fireEvent.keyDown(tabs()[1], { key: 'Enter', metaKey: true });
    fireEvent.keyDown(tabs()[1], { key: ' ', ctrlKey: true });
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('does not treat keys on the close control as tab shortcuts', () => {
    mount([A, B], 'a');
    fireEvent.keyDown(closers()[1], { key: 'Enter' });
    expect(onActivate).not.toHaveBeenCalled();
  });
});

describe('PhotoStrip keyboard close and focus', () => {
  it('no key on a tab closes it, including Delete', () => {
    mount([{ ...A, dirty: true }, B], 'a');
    for (const key of ['Delete', 'Backspace', 'Enter', ' ']) fireEvent.keyDown(tabs()[0], { key });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('only the current tab stop has a tabbable close control', () => {
    mount([A, B, C], 'b');
    expect(closers().map((c) => c.tabIndex)).toEqual([-1, 0, -1]);
  });

  it('the tabbable close control closes only its id and never activates', () => {
    mount([A, B, C], 'b');
    act(() => closers()[1].focus());
    fireEvent.keyDown(closers()[1], { key: 'Enter' });
    fireEvent.click(closers()[1]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('b');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('moves focus to the new tab stop when the focused tab disappears', () => {
    const { rerenderWith } = mount([A, B, C], 'a');
    act(() => tabs()[1].focus());
    rerenderWith([A, C], 'a');
    expect(tabs()[0]).toHaveFocus();
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1]);
    expect(onActivate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('drops a vanished focused tab without stealing focus when focus is outside', () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    try {
      const { rerenderWith } = mount([A, B, C], 'a');
      act(() => tabs()[1].focus());
      act(() => outside.focus());
      rerenderWith([A, C], 'c');
      expect(outside).toHaveFocus();
      expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0]);
    } finally {
      outside.remove();
    }
  });

  it('the tab stop follows the active photo again after focus leaves the strip', () => {
    const { rerenderWith } = mount([A, B, C], 'a');
    act(() => tabs()[1].focus());
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    act(() => tabs()[1].blur());
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    rerenderWith([A, B, C], 'c');
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, -1, 0]);
  });

  it('keeps the stop while focus moves between the tab and its close control', () => {
    mount([A, B], 'a');
    act(() => tabs()[1].focus());
    act(() => closers()[1].focus());
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0]);
  });

  it('gives tabs and close controls a touch-sized hit area', () => {
    mount([A, B]);
    expect(tabs()[0].className).toContain('h-10');
    expect(closers()[0].className).toMatch(/\bh-10\b.*\bw-10\b/);
  });
});

describe('PhotoStrip overflow', () => {
  it('scrolls the horizontal strip and brings the active tab into view', () => {
    const spy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: spy });
    try {
      const { rerenderWith } = mount([A, B, C], 'a');
      spy.mockClear();
      rerenderWith([A, B, C], 'c');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.instances[0]).toBe(tabs()[2]);
      expect(screen.getByRole('tablist').className).toContain('overflow-x-auto');
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
    }
  });

  it('does not throw where scrollIntoView is absent', () => {
    expect(typeof HTMLElement.prototype.scrollIntoView).not.toBe('function');
    expect(() => mount([A, B], 'b')).not.toThrow();
  });
});
