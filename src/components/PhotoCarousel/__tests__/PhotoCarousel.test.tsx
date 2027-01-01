import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PhotoCarousel, { type PhotoCarouselPhoto } from '../PhotoCarousel.tsx';
import { DWELL_MS, SCALE_BY_DISTANCE, scaleAt, SIDE_ROOM_PX, THUMB_SIZE } from '../magnification.ts';
import { stripWheelDelta, WHEEL_LINE_PX, wheelDeltaPx } from '../wheelScroll.ts';

const A: PhotoCarouselPhoto = { id: 'a', label: 'cat.jpg', dirty: false };
const B: PhotoCarouselPhoto = { id: 'b', label: 'dog.jpg', dirty: false };
const C: PhotoCarouselPhoto = { id: 'c', label: 'bird.jpg', dirty: false };

const onActivate = vi.fn();
const onRequestClose = vi.fn();

function mount(photos: readonly PhotoCarouselPhoto[], activeId: string | null = photos[0]?.id ?? null) {
  const ui = (p: readonly PhotoCarouselPhoto[], a: string | null) => (
    <PhotoCarousel photos={p} activeId={a} onActivate={onActivate} onRequestClose={onRequestClose} />
  );
  const view = render(ui(photos, activeId));
  return { ...view, rerenderWith: (p: readonly PhotoCarouselPhoto[], a: string | null) => view.rerender(ui(p, a)) };
}

const tabs = () => screen.getAllByRole('tab');
const closers = () => screen.getAllByTestId('photo-carousel-close');
const captionsIn = (testId: string) =>
  within(screen.getByTestId(testId))
    .getAllByTestId('photo-carousel-caption')
    .map((caption) => caption.textContent);
/** The titles painted on the cells of the row. */
const captions = () => captionsIn('photo-carousel');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PhotoCarousel visibility', () => {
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

describe('PhotoCarousel naming and identity', () => {
  it('distinguishes duplicate filenames by position', () => {
    mount([A, { id: 'x', label: 'cat.jpg', dirty: false }, B]);
    expect(tabs().map((t) => t.title)).toEqual(['cat.jpg (1)', 'cat.jpg (2)', 'dog.jpg']);
    expect(within(tabs()[0]).getByTestId('photo-carousel-ordinal')).toHaveTextContent('(1)');
    expect(within(tabs()[1]).getByTestId('photo-carousel-ordinal')).toHaveTextContent('(2)');
    expect(within(tabs()[2]).queryByTestId('photo-carousel-ordinal')).toBeNull();
  });

  it('does not add an ordinal to unique labels', () => {
    mount([A, B]);
    expect(tabs().map((t) => t.title)).toEqual(['cat.jpg', 'dog.jpg']);
    expect(screen.queryAllByTestId('photo-carousel-ordinal')).toHaveLength(0);
  });

  it('keeps every generated name unique when a label already looks like an ordinal', () => {
    mount([
      { id: '1', label: 'IMG', dirty: false },
      { id: '2', label: 'IMG', dirty: false },
      { id: '3', label: 'IMG (2)', dirty: false },
    ]);
    const texts = tabs().map((t) => t.title);
    expect(new Set(texts).size).toBe(3);
    expect(texts[2]).toBe('IMG (2)');
    const names = closers().map((c) => c.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(3);
    fireEvent.click(closers()[1]);
    expect(onRequestClose).toHaveBeenCalledWith('2');
  });

  it('keeps photos with the same label but different ids distinct for activate and close', () => {
    mount([A, { id: 'x', label: 'cat.jpg', dirty: false }], 'a');
    fireEvent.click(tabs()[1]);
    expect(onActivate).toHaveBeenCalledWith('x');
    fireEvent.click(closers()[1]);
    expect(onRequestClose).toHaveBeenCalledWith('x');
    expect(onRequestClose).not.toHaveBeenCalledWith('a');
  });

  it('keeps identity by id when the photos are reordered', () => {
    const { rerenderWith } = mount([A, B, C], 'b');
    rerenderWith([C, B, A], 'b');
    expect(tabs().map((t) => t.getAttribute('data-photo-id'))).toEqual(['c', 'b', 'a']);
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('data-photo-id', 'b');
    fireEvent.click(closers()[0]);
    expect(onRequestClose).toHaveBeenCalledWith('c');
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
    const names = tabs().map((t) => [t.getAttribute('data-photo-id'), t.title]);
    expect(names).toEqual([
      ['x', 'cat.jpg (1)'],
      ['a', 'cat.jpg (2)'],
    ]);
  });
});

describe('PhotoCarousel captions', () => {
  it('paints the title on the cell and its lens twin, over a placeholder and over a thumbnail', () => {
    mount([{ ...A, thumbnailUrl: 'blob:cat' }, B]);
    expect(captions()).toEqual(['cat.jpg', 'dog.jpg']);
    expect(captionsIn('photo-carousel-lens')).toEqual(['cat.jpg', 'dog.jpg']);
    for (const caption of screen.getAllByTestId('photo-carousel-caption')) {
      expect(caption.closest('.sr-only')).toBeNull();
      expect(caption.querySelector('.sr-only')).toBeNull();
    }
  });

  it('keeps the base title of duplicates and tells them apart, next to a literal "IMG (2)"', () => {
    mount([
      { id: '1', label: 'IMG', dirty: false },
      { id: '2', label: 'IMG', dirty: false },
      { id: '3', label: 'IMG (2)', dirty: false },
    ]);
    expect(captions()).toEqual(['IMG (1)', 'IMG (3)', 'IMG (2)']);
    expect(captionsIn('photo-carousel-lens')).toEqual(captions());
    expect(captions()).toEqual(tabs().map((tab) => tab.title));
  });

  it.each([
    ['long Unicode', `${'写真🏞️'.repeat(40)}.png`],
    ['right to left', 'صورة العائلة في الصيف الماضي عند البحر.png'],
  ])('truncates only the base of a duplicated %s title', (_, label) => {
    mount([
      { id: '1', label, dirty: false },
      { id: '2', label, dirty: false },
    ]);
    const [base, ordinal] = within(tabs()[1]).getByTestId('photo-carousel-caption').children;
    expect(base).toHaveTextContent(label);
    expect(base).toHaveClass('truncate', 'min-w-0');
    expect(base).toHaveAttribute('dir', 'auto');
    expect(ordinal).toHaveTextContent('(2)');
    expect(ordinal).toHaveClass('shrink-0');
    expect(tabs()[1]).toHaveAccessibleName(`${label} (2)`);
  });

  it('adds nothing to the accessible name and takes no pointer events', () => {
    mount([{ ...A, dirty: true }, B]);
    // jsdom applies no stylesheet, so it may join the two hidden texts without the space a browser puts between them.
    expect(tabs()[0]).toHaveAccessibleName(/^cat\.jpg ?unsaved changes$/);
    expect(tabs()[1]).toHaveAccessibleName('dog.jpg');
    for (const caption of screen.getAllByTestId('photo-carousel-caption'))
      expect(caption).toHaveClass('pointer-events-none');
    expect(screen.getByTestId('photo-carousel-lens')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('photo-carousel-lens').querySelector('button, a, [tabindex]')).toBeNull();
  });
});

describe('PhotoCarousel dirty state and close', () => {
  it('shows an accessible dirty badge only on dirty photos', () => {
    mount([{ ...A, dirty: true }, B]);
    expect(within(tabs()[0]).getByText('unsaved changes')).toBeInTheDocument();
    expect(within(tabs()[1]).queryByText('unsaved changes')).toBeNull();
    expect(within(screen.getByRole('tablist')).getAllByTestId('photo-carousel-dirty')).toHaveLength(1);
  });

  it('close click calls onRequestClose once with that id and never activates', () => {
    mount([A, B, C], 'a');
    fireEvent.click(closers()[2]);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith('c');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('close click does not bubble to ancestors', () => {
    const parentClick = vi.fn();
    render(
      <div onClick={parentClick}>
        <PhotoCarousel photos={[A, B]} activeId="a" onActivate={onActivate} onRequestClose={onRequestClose} />
      </div>
    );
    fireEvent.click(closers()[1]);
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('warns that closing a dirty photo discards unsaved changes', () => {
    mount([{ ...A, dirty: true }, B]);
    expect(closers()[0]).toHaveAccessibleName('Close cat.jpg and discard unsaved changes');
    expect(closers()[1]).toHaveAccessibleName('Close dog.jpg');
    expect(within(tabs()[0]).getByText('unsaved changes')).toBeInTheDocument();
  });

  it('closing a dirty photo is only a request: the caller decides, and the cell stays until it is removed', () => {
    const { rerenderWith } = mount([{ ...A, dirty: true }, B, C], 'a');
    fireEvent.click(closers()[0]);
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
    expect(tabs()).toHaveLength(3);
    expect(screen.queryByRole('dialog')).toBeNull();
    // Only the caller removing the photo takes it out.
    rerenderWith([B, C], 'b');
    expect(tabs()).toHaveLength(2);
  });

  it('a tab click activates that id and does not close', () => {
    mount([A, B], 'a');
    fireEvent.click(tabs()[1]);
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith('b');
    expect(onRequestClose).not.toHaveBeenCalled();
  });
});

describe('PhotoCarousel keyboard', () => {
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
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('keeps an arrow it used from reaching the editor behind it, and passes every other key on', () => {
    mount([A, B, C], 'a');
    const seen: string[] = [];
    const listen = (event: Event) => seen.push((event as globalThis.KeyboardEvent).key);
    document.addEventListener('keydown', listen);
    try {
      for (const key of ['ArrowRight', 'ArrowLeft'])
        expect(fireEvent.keyDown(tabs()[0], { key }), `${key} is consumed`).toBe(false);
      expect(seen).toEqual([]);
      for (const key of ['Home', 'End', 'Enter', ' ', 'ArrowUp'])
        expect(fireEvent.keyDown(tabs()[0], { key }), `${key} keeps its default`).toBe(true);
      expect(seen).toEqual(['Home', 'End', 'Enter', ' ', 'ArrowUp']);
    } finally {
      document.removeEventListener('keydown', listen);
    }
  });

  it.each(['{Enter}', ' '])('%j on a focused tab activates it exactly once, as on any button', async (key) => {
    const user = userEvent.setup();
    mount([A, B, C], 'a');
    act(() => tabs()[1].focus());
    await user.keyboard(key);
    expect(onActivate.mock.calls).toEqual([['b']]);
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('plain focus changes never activate or close', () => {
    mount([A, B], 'a');
    tabs()[1].focus();
    fireEvent.focus(tabs()[1]);
    tabs()[0].focus();
    expect(onActivate).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('ignores shortcuts typed in an input inside the strip', () => {
    mount([A, B], 'a');
    const input = document.createElement('input');
    screen.getByRole('tablist').appendChild(input);
    input.focus();
    for (const key of ['ArrowRight', 'Home', 'End', 'Enter', ' ']) fireEvent.keyDown(input, { key });
    expect(onActivate).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(tabs()[0]).not.toHaveFocus();
    expect(tabs()[1]).not.toHaveFocus();
  });

  it('ignores shortcuts from an editable field nested inside a tab', () => {
    mount([A, B], 'a');
    const field = document.createElement('input');
    tabs()[0].appendChild(field);
    for (const key of ['ArrowRight', 'End', 'Enter', ' ']) fireEvent.keyDown(field, { key });
    expect(onActivate).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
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
    expect(onRequestClose).not.toHaveBeenCalled();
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

describe('PhotoCarousel keyboard close and focus', () => {
  it('no key on a tab closes it, including Delete', () => {
    mount([{ ...A, dirty: true }, B], 'a');
    for (const key of ['Delete', 'Backspace', 'Enter', ' ']) fireEvent.keyDown(tabs()[0], { key });
    expect(onRequestClose).not.toHaveBeenCalled();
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
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith('b');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('moves focus to the new tab stop when the focused tab disappears', () => {
    const { rerenderWith } = mount([A, B, C], 'a');
    act(() => tabs()[1].focus());
    rerenderWith([A, C], 'a');
    expect(tabs()[0]).toHaveFocus();
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1]);
    expect(onActivate).not.toHaveBeenCalled();
    expect(onRequestClose).not.toHaveBeenCalled();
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

  it('gives cells a touch-sized hit area and the close control a 40px one', () => {
    mount([A, B]);
    const cell = screen.getAllByTestId('photo-carousel-item')[0];
    expect(parseInt(cell.style.width, 10)).toBeGreaterThanOrEqual(44);
    expect(parseInt(cell.style.height, 10)).toBeGreaterThanOrEqual(44);
    // 24px button plus 8px of invisible hit area on every side.
    expect(closers()[0].className).toMatch(/\bh-6\b.*\bw-6\b/);
    expect(closers()[0].className).toContain('before:-inset-2');
  });

  it('keeps the close control out of hit-testing until its cell is hovered or focused', () => {
    // jsdom has no layout or hover, so this pins the classes that do it; a real-browser proof is a separate step.
    mount([A, B]);
    const classes = closers()[0].className.split(/\s+/);
    expect(classes).toContain('opacity-0');
    expect(classes).toContain('pointer-events-none');
    expect(classes).toContain('group-hover:pointer-events-auto');
    expect(classes).toContain('group-focus-within:pointer-events-auto');
    expect(classes).toContain('group-hover:opacity-100');
  });
});

describe('PhotoCarousel overflow', () => {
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

describe('PhotoCarousel thumbnails and size', () => {
  it('shows a caller-supplied thumbnail and keeps the name for assistive technology', () => {
    mount([{ ...A, thumbnailUrl: 'blob:cat' }, B]);
    const img = within(screen.getByRole('tablist')).getByTestId('photo-carousel-thumb');
    // The lens twin shows the same picture.
    expect(screen.getAllByTestId('photo-carousel-thumb')).toHaveLength(2);
    expect(img).toHaveAttribute('src', 'blob:cat');
    expect(img).toHaveAttribute('alt', '');
    expect(tabs()[0]).toHaveTextContent('cat.jpg');
  });

  it('shows a neutral placeholder under the caption until a thumbnail is ready', () => {
    mount([A, B]);
    expect(screen.queryByTestId('photo-carousel-thumb')).toBeNull();
    // One in the row and one in the lens for each of the two photos.
    const placeholders = screen.getAllByTestId('photo-carousel-placeholder');
    expect(placeholders).toHaveLength(4);
    expect(placeholders.every((n) => n.textContent === '')).toBe(true);
    expect(captions()).toEqual(['cat.jpg', 'dog.jpg']);
  });

  it('renders thirty photos as thirty cells of one fixed size', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, label: `img${i}.jpg`, dirty: i % 7 === 0 }));
    mount(many, 'p12');
    const cells = screen.getAllByTestId('photo-carousel-item');
    expect(cells).toHaveLength(30);
    expect(new Set(cells.map((c) => `${c.style.width}x${c.style.height}`)).size).toBe(1);
    expect(within(screen.getByRole('tablist')).getAllByTestId('photo-carousel-dirty')).toHaveLength(5);
  });

  it('marks the active cell with a border and no other cell', () => {
    mount([A, B, C], 'b');
    const marked = tabs().map((t) => t.className.includes('border-white'));
    expect(marked).toEqual([false, true, false]);
  });
});

describe('PhotoCarousel scaling rules', () => {
  it('scales by distance from the magnified cell and by nothing when none is', () => {
    expect([0, 1, 2, 3].map((i) => scaleAt(2, i))).toEqual([1.1, 1.25, 1.5, 1.25]);
    expect(scaleAt(null, 0)).toBe(1);
    expect(scaleAt(0, 5)).toBe(1);
  });

  it('keeps the grow-room consistent with the largest scale', () => {
    expect(SIDE_ROOM_PX).toBe(Math.ceil(((SCALE_BY_DISTANCE[0] - 1) * THUMB_SIZE) / 2));
    expect(SCALE_BY_DISTANCE[0]).toBeLessThanOrEqual(1.6);
    expect(DWELL_MS).toBe(700);
  });
});

describe('PhotoCarousel magnification', () => {
  const five = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: `${id}.jpg`, dirty: false }));
  const scales = () =>
    screen.getAllByTestId('photo-carousel-lens-item').map((c) => Number(c.getAttribute('data-scale')));
  // Hover reaches the real cell; the lens twin takes over once it is magnified.
  const cell = (i: number) => screen.getAllByTestId('photo-carousel-item')[i];
  const twin = (i: number) => screen.getAllByTestId('photo-carousel-lens-item')[i];

  /** A pointer entering a cell; jsdom has no PointerEvent, so the type is attached by hand. */
  const hover = (i: number, pointerType = 'mouse') => {
    const event = new Event('pointerover', { bubbles: true });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    act(() => {
      cell(i).dispatchEvent(event);
    });
  };
  const leaveStrip = () => fireEvent.pointerOut(cell(0), { relatedTarget: document.body });
  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing until the pointer has rested 700 ms', () => {
    mount(five);
    hover(2);
    advance(699);
    expect(scales()).toEqual([1, 1, 1, 1, 1]);
    advance(1);
    expect(scales()).toEqual([1.1, 1.25, 1.5, 1.25, 1.1]);
  });

  it('restarts the wait when the pointer moves to another cell before it elapses', () => {
    mount(five);
    hover(0);
    advance(500);
    hover(1);
    advance(500);
    expect(scales()).toEqual([1, 1, 1, 1, 1]);
    advance(200);
    expect(scales()[1]).toBe(1.5);
  });

  it('cancels a pending wait when the pointer leaves the strip', () => {
    mount(five);
    hover(2);
    advance(400);
    leaveStrip();
    advance(2000);
    expect(scales()).toEqual([1, 1, 1, 1, 1]);
  });

  it('follows the pointer along the strip with no new delay once started', () => {
    mount(five);
    hover(0);
    advance(700);
    expect(scales()[0]).toBe(1.5);
    hover(3);
    expect(scales()).toEqual([1, 1.1, 1.25, 1.5, 1.25]);
  });

  it('collapses 300 ms after the pointer leaves, and keeps going if it comes straight back', () => {
    mount(five);
    hover(1);
    advance(700);
    leaveStrip();
    advance(299);
    expect(scales()[1]).toBe(1.5);
    hover(2);
    advance(1000);
    expect(scales()[2]).toBe(1.5);
    leaveStrip();
    advance(300);
    expect(scales()).toEqual([1, 1, 1, 1, 1]);
    // A fresh visit needs the full wait again.
    hover(2);
    advance(699);
    expect(scales()).toEqual([1, 1, 1, 1, 1]);
  });

  it('ignores touch', () => {
    mount(five);
    hover(2, 'touch');
    advance(3000);
    expect(scales()).toEqual([1, 1, 1, 1, 1]);
  });

  it('accepts a pen', () => {
    mount(five);
    hover(2, 'pen');
    advance(700);
    expect(scales()[2]).toBe(1.5);
  });

  it('never magnifies for keyboard focus', () => {
    mount(five);
    act(() => tabs()[2].focus());
    advance(3000);
    expect(scales()).toEqual([1, 1, 1, 1, 1]);
  });

  it('draws the magnified cell in the lens, anchored at its bottom, and leaves the row alone', () => {
    mount(five);
    hover(2);
    advance(700);
    const row = cell(2);
    expect(row.style.transform).toBe('');
    expect(row.style.width).toBe(`${THUMB_SIZE}px`);
    const t = twin(2);
    expect(t.style.transform).toBe('scale(1.5)');
    expect(t.style.transformOrigin).toBe('50% 100%');
    expect(t.style.visibility).toBe('visible');
    expect(t.style.left).toBe(`${SIDE_ROOM_PX + 2 * THUMB_SIZE}px`);
    expect(twin(0).style.visibility).toBe('visible');
    expect(screen.getByTestId('photo-carousel-lens')).toHaveAttribute('aria-hidden', 'true');
  });

  it('reserves no space above the row', () => {
    mount(five);
    expect(screen.getByTestId('photo-carousel').style.paddingTop).toBe('');
    expect(screen.getByTestId('photo-carousel-lens').style.height).toBe(`${THUMB_SIZE}px`);
  });

  it('hides the twins while nothing is magnified, and animates both ways', () => {
    mount(five);
    expect(twin(1).style.visibility).toBe('hidden');
    expect(twin(1).style.pointerEvents).toBe('none');
    expect(twin(1).style.transition).toContain('transform');
  });

  it('a twin enters, activates and closes exactly like its cell', () => {
    mount(five, 'a');
    hover(1);
    advance(700);
    hover(3);
    expect(scales()[3]).toBe(1.5);
    fireEvent.click(twin(3));
    expect(onActivate).toHaveBeenCalledWith('d');
    fireEvent.click(within(twin(3)).getByTestId('photo-carousel-lens-close'));
    expect(onRequestClose).toHaveBeenCalledWith('d');
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('keeps the twins lined up with the row as it scrolls', () => {
    mount(five);
    const strip = screen.getByTestId('photo-carousel');
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, value: 100 });
    fireEvent.scroll(strip);
    expect(twin(2).style.left).toBe(`${SIDE_ROOM_PX + 2 * THUMB_SIZE - 100}px`);
  });

  it('does not resume a magnification after the list shrank below two photos and grew again', () => {
    const { rerenderWith } = mount(five);
    hover(0);
    advance(DWELL_MS);
    expect(scales()[0]).toBe(1.5);
    // One photo renders nothing, so no pointerleave can arrive to end the magnification of cell 0.
    rerenderWith(five.slice(0, 1), 'a');
    rerenderWith(five.slice(0, 2), 'a');
    expect(scales()).toEqual([1, 1]);
  });

  it('forgets a wait that was running when the list shrank below two photos', () => {
    const { rerenderWith } = mount(five);
    hover(0);
    advance(DWELL_MS - 1);
    rerenderWith(five.slice(0, 1), 'a');
    rerenderWith(five.slice(0, 2), 'a');
    advance(DWELL_MS);
    expect(scales()).toEqual([1, 1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops the magnification when the magnified photo is closed out of the list', () => {
    const { rerenderWith } = mount(five);
    hover(4);
    advance(700);
    expect(scales()[4]).toBe(1.5);
    rerenderWith(five.slice(0, 3), 'a');
    expect(scales()).toEqual([1, 1, 1]);
  });

  const [a, b, c, d, e] = five;
  const f = { id: 'f', label: 'f.jpg', dirty: false };
  it.each([
    ['the hovered photo is closed', [a, c, d, e]],
    ['an earlier photo is closed', [b, c, d, e]],
    ['the photos are reordered', [b, a, c, d, e]],
    ['one photo replaces another', [a, f, c, d, e]],
    ['a photo is inserted', [f, a, b, c, d, e]],
  ])('drops a running wait when %s', (_, next) => {
    const { rerenderWith } = mount(five);
    hover(1);
    advance(DWELL_MS - 1);
    rerenderWith(next, 'c');
    advance(DWELL_MS * 2);
    expect(scales()).toEqual(next.map(() => 1));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops the magnification and its collapse grace when the list changes', () => {
    const { rerenderWith } = mount(five);
    hover(2);
    advance(DWELL_MS);
    leaveStrip();
    advance(100);
    rerenderWith([b, c, d, e], 'b');
    expect(scales()).toEqual([1, 1, 1, 1]);
    hover(2);
    advance(DWELL_MS - 1);
    expect(scales()).toEqual([1, 1, 1, 1]);
    advance(1);
    advance(1000);
    expect(scales()[2]).toBe(1.5);
  });

  it("keeps a running wait when only the photos' details change", () => {
    const { rerenderWith } = mount(five);
    hover(2);
    advance(400);
    rerenderWith(
      five.map((photo) => ({ ...photo, label: `new ${photo.label}`, dirty: true })),
      'a'
    );
    advance(DWELL_MS - 400);
    expect(scales()[2]).toBe(1.5);
  });

  it('leaves no timer behind when it unmounts mid-wait', () => {
    const { unmount } = mount(five);
    hover(2);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('PhotoCarousel scrolling', () => {
  const sizes = { scrollWidth: 2640, clientWidth: 800 };
  const define = (name: string, value: unknown) =>
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, writable: true, value });

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => sizes.scrollWidth });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => sizes.clientWidth });
  });
  afterEach(() => {
    for (const name of ['scrollWidth', 'clientWidth', 'scrollBy']) {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
    sizes.scrollWidth = 2640;
    sizes.clientWidth = 800;
  });

  const many = Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, label: `img${i}.jpg`, dirty: false }));

  it('offers only the chevron that has somewhere to scroll', () => {
    mount(many, 'p0');
    expect(screen.queryByTestId('photo-carousel-scroll-left')).toBeNull();
    expect(screen.getByTestId('photo-carousel-scroll-right')).toBeInTheDocument();
  });

  it('offers no chevron when everything fits', () => {
    sizes.scrollWidth = 800;
    mount([A, B]);
    expect(screen.queryByTestId('photo-carousel-scroll-right')).toBeNull();
    expect(screen.queryByTestId('photo-carousel-scroll-left')).toBeNull();
  });

  it('scrolls by a few cells when a chevron is pressed', () => {
    const scrollBy = vi.fn();
    define('scrollBy', scrollBy);
    mount(many, 'p0');
    fireEvent.click(screen.getByTestId('photo-carousel-scroll-right'));
    expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: THUMB_SIZE * 3 }));
  });

  it('turns the wheel into sideways scrolling and stops the page scrolling', () => {
    mount(many, 'p0');
    const strip = screen.getByTestId('photo-carousel');
    let left = 0;
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => left, set: (v: number) => (left = v) });
    const event = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    strip.dispatchEvent(event);
    expect(left).toBe(120);
    expect(event.defaultPrevented).toBe(true);
  });

  it('scrolls the strip when the wheel turns over a magnified twin, which is not inside the strip', () => {
    mount(many, 'p0');
    const strip = screen.getByTestId('photo-carousel');
    let left = 0;
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => left, set: (v: number) => (left = v) });
    const twin = screen.getAllByTestId('photo-carousel-lens-item')[0];
    expect(strip.contains(twin)).toBe(false);
    const event = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    twin.dispatchEvent(event);
    expect(left).toBe(120);
    expect(event.defaultPrevented).toBe(true);
  });

  it('reads a line-mode wheel (Firefox) as lines, not pixels', () => {
    mount(many, 'p0');
    const strip = screen.getByTestId('photo-carousel');
    let left = 0;
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => left, set: (v: number) => (left = v) });
    strip.dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, bubbles: true, cancelable: true }));
    expect(left).toBe(3 * WHEEL_LINE_PX);
  });

  it('lets the page scroll once the strip is at the end the wheel is pushing towards', () => {
    mount(many, 'p0');
    const strip = screen.getByTestId('photo-carousel');
    let left = 0;
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => left, set: (v: number) => (left = v) });
    const backwardsAtStart = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    strip.dispatchEvent(backwardsAtStart);
    expect(backwardsAtStart.defaultPrevented).toBe(false);
    left = sizes.scrollWidth - sizes.clientWidth;
    const forwardsAtEnd = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    strip.dispatchEvent(forwardsAtEnd);
    expect(forwardsAtEnd.defaultPrevented).toBe(false);
    const backwardsAtEnd = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    strip.dispatchEvent(backwardsAtEnd);
    expect(backwardsAtEnd.defaultPrevented).toBe(true);
  });

  it('leaves a horizontal gesture, and a strip that fits, to the browser', () => {
    mount(many, 'p0');
    const strip = screen.getByTestId('photo-carousel');
    const horizontal = new WheelEvent('wheel', { deltaX: 90, deltaY: 10, bubbles: true, cancelable: true });
    strip.dispatchEvent(horizontal);
    expect(horizontal.defaultPrevented).toBe(false);
    sizes.scrollWidth = 800;
    const fits = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    strip.dispatchEvent(fits);
    expect(fits.defaultPrevented).toBe(false);
  });
});

describe('wheelScroll rules', () => {
  const strip = { scrollLeft: 100, scrollWidth: 2000, clientWidth: 800 };
  const wheel = (deltaY: number, deltaMode = 0, deltaX = 0) => ({ deltaX, deltaY, deltaMode });

  it('converts pixel, line and page movement', () => {
    expect(wheelDeltaPx(120, 0, 800)).toBe(120);
    expect(wheelDeltaPx(3, 1, 800)).toBe(3 * WHEEL_LINE_PX);
    expect(wheelDeltaPx(1, 2, 800)).toBe(800);
    expect(wheelDeltaPx(Number.NaN, 0, 800)).toBe(0);
    expect(wheelDeltaPx(1, 2, 0)).toBe(1);
  });

  it('moves the strip for a mostly vertical wheel and keeps everything else for the browser', () => {
    expect(stripWheelDelta(wheel(120), strip)).toBe(120);
    expect(stripWheelDelta(wheel(10, 0, 90), strip)).toBe(0);
    expect(stripWheelDelta(wheel(0), strip)).toBe(0);
    expect(stripWheelDelta(wheel(120), { ...strip, scrollWidth: 800 })).toBe(0);
    expect(stripWheelDelta(wheel(-120), { ...strip, scrollLeft: 0 })).toBe(0);
    expect(stripWheelDelta(wheel(120), { ...strip, scrollLeft: 1200 })).toBe(0);
    expect(stripWheelDelta(wheel(-120), { ...strip, scrollLeft: 1200 })).toBe(-120);
  });
});

describe('a close control pressed twice, or renamed under the press', () => {
  const lensClose = () =>
    within(screen.getAllByTestId('photo-carousel-lens-item')[0]!).getByTestId('photo-carousel-lens-close');

  it('ignores the second click of a double click, on the cell and on its magnified twin', () => {
    mount([A, B, C]);
    for (const control of [closers()[0]!, lensClose()]) {
      fireEvent.click(control, { detail: 2 });
      fireEvent.click(control, { detail: 3 });
    }
    expect(onRequestClose).not.toHaveBeenCalled();
    fireEvent.click(closers()[0]!, { detail: 1 });
    fireEvent.click(lensClose(), { detail: 1 });
    expect(onRequestClose.mock.calls).toEqual([['a'], ['a']]);
  });

  it.each([
    ['the cell, by pointer', () => closers()[0]!, (control: HTMLElement) => fireEvent.pointerDown(control)],
    ['the cell, by Space', () => closers()[0]!, (control: HTMLElement) => fireEvent.keyDown(control, { key: ' ' })],
    ['the twin', lensClose, (control: HTMLElement) => fireEvent.pointerDown(control)],
  ])('asks for nothing when the photo turned dirty during a press on %s', (_, find, begin) => {
    const { rerenderWith } = mount([A, B]);
    const control = find();
    begin(control);
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.click(control);
    expect(onRequestClose).not.toHaveBeenCalled();
    begin(control);
    fireEvent.click(control);
    expect(onRequestClose.mock.calls).toEqual([['a']]);
  });
});

describe('held or interrupted close gestures', () => {
  it('does not let Space repeat reauthorize a clean-to-dirty close, but accepts a fresh Discard', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.keyDown(control, { key: ' ', code: 'Space', repeat: false });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    expect(control).toHaveAttribute('aria-label', expect.stringContaining('discard unsaved changes'));
    fireEvent.keyDown(control, { key: ' ', code: 'Space', repeat: true });
    fireEvent.keyUp(control, { key: ' ', code: 'Space' });
    fireEvent.click(control, { detail: 0 });
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(tabs()).toHaveLength(2);

    fireEvent.keyDown(control, { key: ' ', code: 'Space', repeat: false });
    fireEvent.keyUp(control, { key: ' ', code: 'Space' });
    fireEvent.click(control, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('prevents the repeated Enter default on the successor after a close and allows fresh Enter', () => {
    const { rerenderWith } = mount([A, B, C]);
    const first = closers()[0]!;
    expect(fireEvent.keyDown(first, { key: 'Enter', code: 'Enter' })).toBe(true);
    fireEvent.click(first, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');

    rerenderWith([B, C], 'b');
    const successor = closers()[0]!;
    act(() => successor.focus());
    const defaultAllowed = fireEvent.keyDown(successor, { key: 'Enter', code: 'Enter', repeat: true });
    if (defaultAllowed) fireEvent.click(successor, { detail: 0 });
    expect(defaultAllowed).toBe(false);
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');

    fireEvent.keyUp(successor, { key: 'Enter', code: 'Enter' });
    expect(fireEvent.keyDown(successor, { key: 'Enter', code: 'Enter' })).toBe(true);
    fireEvent.click(successor, { detail: 0 });
    expect(onRequestClose.mock.calls).toEqual([['a'], ['b']]);
  });

  it.each(['strip', 'lens'] as const)('rejects retargeted %s clicks between same-name photos', (kind) => {
    mount([A, { ...B, label: A.label }]);
    // The lens closes use the same wording for two clean photos. That
    // exercises the photo ID check independently of the strip's ordinals.
    const [first, second] = kind === 'strip' ? closers() : screen.getAllByTestId('photo-carousel-lens-close');
    fireEvent.pointerDown(first!, { pointerId: 7 });
    fireEvent.click(second!, { detail: 1 });
    expect(onRequestClose).not.toHaveBeenCalled();

    fireEvent.pointerDown(second!, { pointerId: 8 });
    fireEvent.click(second!, { detail: 1 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('does not leave a cancelled pointer press pending for an assistive click', () => {
    mount([A, B]);
    const [first, second] = closers();
    fireEvent.pointerDown(first!, { pointerId: 7, pointerType: 'touch' });
    fireEvent.pointerCancel(first!, { pointerId: 7, pointerType: 'touch' });
    fireEvent.click(second!, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('cancels the keyboard latch when its control loses focus without a click', () => {
    mount([A, B]);
    const [first, second] = closers();
    act(() => first!.focus());
    fireEvent.keyDown(first!, { key: ' ', code: 'Space' });
    act(() => second!.focus());
    fireEvent.click(second!, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
  });
});

describe('a second kind of input while a key is held', () => {
  // The keyboard's press and the pointer's are kept apart: neither replaces nor erases the other's.
  it('refuses a held Space when a right-button press lands on the same control after it turned dirty', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.keyDown(control, { key: ' ', code: 'Space' });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(control, { pointerId: 3, button: 2 });
    fireEvent.keyUp(control, { key: ' ', code: 'Space' });
    fireEvent.click(control, { detail: 0 });
    expect(onRequestClose).not.toHaveBeenCalled();

    fireEvent.keyDown(control, { key: ' ', code: 'Space' });
    fireEvent.keyUp(control, { key: ' ', code: 'Space' });
    fireEvent.click(control, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('refuses a held Space when a primary press on the same control is cancelled', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.keyDown(control, { key: ' ', code: 'Space' });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(control, { pointerId: 4, button: 0 });
    fireEvent.pointerCancel(control, { pointerId: 4 });
    fireEvent.keyUp(control, { key: ' ', code: 'Space' });
    fireEvent.click(control, { detail: 0 });
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(tabs()).toHaveLength(2);
  });

  it('ignores a non-primary button as the start of a press', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 5, button: 0 });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(control, { pointerId: 6, button: 2 });
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('settles a click with the press of its own kind, and leaves a key press to its own control', () => {
    const { rerenderWith } = mount([A, B]);
    const [first, second] = closers();
    fireEvent.keyDown(first!, { key: ' ', code: 'Space' });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(second!, { pointerId: 9, button: 0 });
    fireEvent.click(second!, { detail: 1 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
    // The key press on the first control is still its own: a pointer click did not spend it.
    fireEvent.keyUp(first!, { key: ' ', code: 'Space' });
    fireEvent.click(first!, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('does not let a click without a detail on another control spend a held key press', () => {
    const { rerenderWith } = mount([A, B]);
    const [first, second] = closers();
    fireEvent.keyDown(first!, { key: ' ', code: 'Space' });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    // An assistive or scripted click elsewhere is refused for the press it is not, and the held press survives it.
    fireEvent.click(second!, { detail: 0 });
    expect(onRequestClose).not.toHaveBeenCalled();
    fireEvent.keyUp(first!, { key: ' ', code: 'Space' });
    fireEvent.click(first!, { detail: 0 });
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('judges a click that reports a detail against a held key press when the pointer has none', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.keyDown(control, { key: 'Enter', code: 'Enter' });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).not.toHaveBeenCalled();
  });
});

describe('two pointers on one close control', () => {
  it('refuses the click of a press that a second pointer joined after the wording changed', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).not.toHaveBeenCalled();

    // The refusal ends with the click: a fresh press on the control the user can now see is accepted.
    fireEvent.pointerDown(control, { pointerId: 3, button: 0 });
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('keeps refusing when the later of the two pointers is the one cancelled', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
    fireEvent.pointerCancel(control, { pointerId: 2 });
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  const clickOf = (control: HTMLElement, pointerId: number) =>
    fireEvent(control, new PointerEvent('click', { bubbles: true, cancelable: true, detail: 1, pointerId }));

  it.each([
    { name: 'Enter', key: 'Enter', code: 'Enter' },
    { name: 'Space', key: ' ', code: 'Space' },
  ])('keeps a held pointer when a $name click settles another control, then refuses the first one', ({ key, code }) => {
    const { rerenderWith } = mount([A, B]);
    const [first, second] = closers();
    fireEvent.pointerDown(first!, { pointerId: 1, button: 0 });
    fireEvent.keyDown(second!, { key, code });
    fireEvent.click(second!, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(first!, { pointerId: 2, button: 0 });
    fireEvent.click(first!, { detail: 1 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
  });

  it('judges each finger by its own press after a key click settled another control', () => {
    const { rerenderWith } = mount([A, B]);
    const [first, second] = closers();
    fireEvent.pointerDown(first!, { pointerId: 1, button: 0 });
    fireEvent.keyDown(second!, { key: 'Enter', code: 'Enter' });
    fireEvent.click(second!, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.pointerDown(first!, { pointerId: 2, button: 0 });
    // The first finger still holds what it pressed, Close, and the second one saw Discard.
    clickOf(first!, 1);
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('b');
    clickOf(first!, 2);
    expect(onRequestClose).toHaveBeenLastCalledWith('a');
    expect(onRequestClose).toHaveBeenCalledTimes(2);
  });

  it('leaves a finger that is still down to be judged by its own click when an assistive click comes between', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.click(control, { detail: 0 });
    expect(onRequestClose).not.toHaveBeenCalled();
    clickOf(control, 1);
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('judges a click that names a pointer no press carries like one that names none', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    clickOf(control, 0);
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('accepts a mouse whose pointer id is zero, and refuses it when the wording changed under it', () => {
    const { rerenderWith } = mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 0, button: 0 });
    clickOf(control, 0);
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
    fireEvent.pointerDown(control, { pointerId: 0, button: 0 });
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    clickOf(control, 0);
    expect(onRequestClose).toHaveBeenCalledOnce();
  });

  it('stops counting a held key whose control has left the page', () => {
    const { rerenderWith } = mount([A, B, C]);
    const second = closers()[1]!;
    fireEvent.keyDown(second, { key: 'Enter', code: 'Enter' });
    rerenderWith([A, C], 'a');
    expect(second.isConnected).toBe(false);
    fireEvent.click(closers()[0]!, { detail: 0 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
  });

  describe.each([
    { how: 'names no pointer', click: (control: HTMLElement) => fireEvent.click(control, { detail: 1 }) },
    { how: 'names a pointer no press carries', click: (control: HTMLElement) => clickOf(control, 99) },
  ])('two fingers that began the same close, and a click that $how', ({ click }) => {
    const twoFingersOn = (control: HTMLElement) => {
      fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
      fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
    };

    it('does not take the second click for a fresh authorization once the control says Discard', () => {
      const { rerenderWith } = mount([A, B]);
      const control = closers()[0]!;
      twoFingersOn(control);
      click(control);
      expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
      // The owner was busy, so the control stays, and now says Discard.
      rerenderWith([{ ...A, dirty: true }, B], 'a');
      click(control);
      expect(onRequestClose).toHaveBeenCalledOnce();
    });

    it('still takes a fresh deliberate press and an assistive click after the residual one was refused', () => {
      const { rerenderWith } = mount([A, B]);
      const control = closers()[0]!;
      twoFingersOn(control);
      click(control);
      rerenderWith([{ ...A, dirty: true }, B], 'a');
      click(control);
      expect(onRequestClose).toHaveBeenCalledOnce();
      fireEvent.pointerDown(control, { pointerId: 3, button: 0 });
      click(control);
      expect(onRequestClose).toHaveBeenCalledTimes(2);
      // The refused click settled the press it was judged by, and nothing else is left to judge the next one.
      fireEvent.click(control, { detail: 0 });
      expect(onRequestClose).toHaveBeenCalledTimes(3);
    });
  });

  describe.each([
    { how: 'names no pointer', click: (control: HTMLElement) => fireEvent.click(control, { detail: 1 }) },
    { how: 'names an id no press carries', click: (control: HTMLElement) => clickOf(control, 999) },
  ])('two fingers that began the same close, the second one clicking by name, then a click that $how', ({ click }) => {
    it('is judged by the press of the finger that has not clicked, and a fresh assistive click still closes', () => {
      const { rerenderWith } = mount([A, B]);
      const control = closers()[0]!;
      fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
      fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
      clickOf(control, 2);
      expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
      rerenderWith([{ ...A, dirty: true }, B], 'a');
      click(control);
      expect(onRequestClose).toHaveBeenCalledOnce();
      fireEvent.click(control, { detail: 0 });
      expect(onRequestClose).toHaveBeenCalledTimes(2);
    });
  });

  describe('a click that names its pointer', () => {
    it('is judged by its own press: the earlier pointer is refused and the one that saw the Discard is not', () => {
      const { rerenderWith } = mount([A, B]);
      const control = closers()[0]!;
      fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
      rerenderWith([{ ...A, dirty: true }, B], 'a');
      fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
      clickOf(control, 1);
      expect(onRequestClose).not.toHaveBeenCalled();
      clickOf(control, 2);
      expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
    });

    it('refuses the second finger of a two-finger tap once the wording has changed after the first was accepted', () => {
      const { rerenderWith } = mount([A, B]);
      const control = closers()[0]!;
      fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
      fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
      clickOf(control, 1);
      expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
      // The owner was busy and the control stays; it now says Discard.
      rerenderWith([{ ...A, dirty: true }, B], 'a');
      clickOf(control, 2);
      expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
    });

    it('takes a click of a pointer that has no press, as an assistive click, and a cancelled one the same way', () => {
      mount([A, B]);
      const control = closers()[0]!;
      fireEvent.pointerDown(control, { pointerId: 4, button: 0 });
      fireEvent.pointerCancel(control, { pointerId: 4 });
      clickOf(control, 4);
      expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
    });
  });

  it('accepts a two-finger tap on one control, where both fingers began the same close', () => {
    mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
    fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('refuses two fingers that began different closes', () => {
    mount([A, B]);
    const [first, second] = closers();
    fireEvent.pointerDown(first!, { pointerId: 1, button: 0 });
    fireEvent.pointerDown(second!, { pointerId: 2, button: 0 });
    fireEvent.click(first!, { detail: 1 });
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it('does not count a pointer that was lifted as a second one', () => {
    mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
    fireEvent.pointerUp(control, { pointerId: 1 });
    fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('does not count a pointer that was cancelled as a second one', () => {
    mount([A, B]);
    const control = closers()[0]!;
    fireEvent.pointerDown(control, { pointerId: 1, button: 0 });
    fireEvent.pointerCancel(control, { pointerId: 1 });
    fireEvent.pointerDown(control, { pointerId: 2, button: 0 });
    fireEvent.click(control, { detail: 1 });
    expect(onRequestClose).toHaveBeenCalledExactlyOnceWith('a');
  });
});

describe('a click with no press of its own', () => {
  it('is judged by what the control says now, after an earlier press was refused', () => {
    const { rerenderWith } = mount([A, B]);
    fireEvent.pointerDown(closers()[0]!);
    rerenderWith([{ ...A, dirty: true }, B], 'a');
    fireEvent.click(closers()[0]!);
    expect(onRequestClose).not.toHaveBeenCalled();
    // As assistive technology clicks: no pointer or key comes first.
    fireEvent.click(closers()[0]!);
    expect(onRequestClose.mock.calls).toEqual([['a']]);
  });
});
