import { fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBarOverflow } from '../useBarOverflow.ts';

/**
 * PEWORK-950: the options bar's mouse policy, with the layout supplied by hand. jsdom has no layout, so each
 * element's `offsetWidth` and `clientWidth` come from `data-w`. The parent content width stays stable when More
 * mounts, while the wrapper mock shrinks by its 72px slot; the tests cover decisions, not browser box behavior.
 */

type Part = {
  id: string;
  w: number;
  kind?: 'slider' | 'help' | 'button' | 'select' | 'status' | 'live' | 'pin' | 'nested-status';
  text?: string;
  min?: number;
  /** A second line, with both lines grouped in one element the way the Magnetic Lasso writes its hint. */
  detail?: string;
};

function Bar({
  width,
  parts,
  parentPadding = 0,
  intrinsicWidth = 0,
}: {
  width: number;
  parts: Part[];
  parentPadding?: number;
  intrinsicWidth?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { overflowing, open, setOpen, moreButtonRef } = useBarOverflow(ref, 'tool');
  return (
    <>
      <div
        data-testid="parent"
        data-w={width + parentPadding * 2}
        style={{ paddingLeft: parentPadding, paddingRight: parentPadding }}
      >
        <div
          ref={ref}
          data-w={Math.max(intrinsicWidth, width - (overflowing ? 72 : 0))}
          data-testid="wrapper"
          data-overflowing={String(overflowing)}
        >
          <div data-testid="row" style={{ columnGap: '16px' }}>
            {parts.map((part) => {
              if (part.kind === 'help') {
                return (
                  <div
                    key={part.id}
                    data-id={part.id}
                    data-w={part.w}
                    className="bg-blue-50"
                    style={part.min ? { minWidth: part.min } : undefined}
                  >
                    {part.detail ? (
                      <div>
                        <div>{part.text}</div>
                        <div>{part.detail}</div>
                      </div>
                    ) : (
                      <div>{part.text ?? 'Click to start'}</div>
                    )}
                  </div>
                );
              }
              if (part.kind === 'status' || part.kind === 'live' || part.kind === 'pin') {
                return (
                  <div
                    key={part.id}
                    data-id={part.id}
                    data-w={part.w}
                    role={part.kind === 'status' ? 'status' : undefined}
                    aria-live={part.kind === 'live' ? 'polite' : undefined}
                    data-bar-pin={part.kind === 'pin' ? '' : undefined}
                  >
                    notice
                  </div>
                );
              }
              if (part.kind === 'nested-status') {
                return (
                  <div key={part.id} data-id={part.id} data-w={part.w}>
                    <span role="status">notice</span>
                  </div>
                );
              }
              if (part.kind === 'button') {
                return (
                  <div key={part.id} data-id={part.id} data-w={part.w}>
                    <button type="button">{part.text ?? 'Copy'}</button>
                  </div>
                );
              }
              return (
                <label key={part.id} data-id={part.id} data-w={part.w}>
                  {part.id}
                  {part.kind === 'slider' ? <input type="range" /> : <select />}
                </label>
              );
            })}
          </div>
        </div>
        {overflowing && (
          <button ref={moreButtonRef} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            More
          </button>
        )}
      </div>
    </>
  );
}

const moved = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-bar-overflow]')).map((el) => el.getAttribute('data-id'));

describe('useBarOverflow', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('pointer: fine'),
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }))
    );
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        return Number((this as HTMLElement).getAttribute('data-w') ?? 0);
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return Number((this as HTMLElement).getAttribute('data-w') ?? 0);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
    Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
  });

  it('returns focus to More on Escape only when closing a focused overflow control', () => {
    const { container, getByRole } = render(
      <Bar
        width={300}
        parts={[
          { id: 'visible', w: 120, kind: 'select' },
          { id: 'hidden', w: 240, kind: 'slider' },
        ]}
      />
    );
    const more = getByRole('button', { name: 'More' });
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]');
    const select = container.querySelector('select');
    expect(slider?.closest('[data-bar-overflow]')).not.toBeNull();
    expect(select?.closest('[data-bar-overflow]')).toBeNull();
    fireEvent.click(more);
    slider?.focus();
    expect(document.activeElement).toBe(slider);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(more);
    fireEvent.click(more);
    select?.focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(select);
  });

  it('closes More when its button goes away, so a returning button is not already open', () => {
    const parts: Part[] = [
      { id: 'visible', w: 120, kind: 'select' },
      { id: 'hidden', w: 240, kind: 'slider' },
    ];
    const resizeTo = (width: number) => {
      rerender(<Bar width={width} parts={parts} />);
      fireEvent(window, new Event('resize'));
    };
    const { rerender, getByRole, queryByRole } = render(<Bar width={300} parts={parts} />);
    fireEvent.click(getByRole('button', { name: 'More' }));

    resizeTo(1000);
    expect(queryByRole('button', { name: 'More' })).toBeNull();
    resizeTo(300);

    expect(getByRole('button', { name: 'More' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('moves nothing when the row fits', () => {
    const { container } = render(
      <Bar
        width={1000}
        parts={[
          { id: 'a', w: 200, kind: 'slider' },
          { id: 'b', w: 200, kind: 'select' },
        ]}
      />
    );
    expect(moved(container)).toEqual([]);
    expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-overflowing')).toBe('false');
  });

  it('moves sliders first, from the end, and keeps the rest plus the More button inside the width', () => {
    // 5 x 150 + 4 x 16 gaps = 814 > 700. Reserve 72 -> the rest must be <= 628: two sliders must go (150*3+32 = 482).
    const parts: Part[] = [
      { id: 'sel', w: 150, kind: 'select' },
      { id: 's1', w: 150, kind: 'slider' },
      { id: 's2', w: 150, kind: 'slider' },
      { id: 's3', w: 150, kind: 'slider' },
      { id: 'sel2', w: 150, kind: 'select' },
    ];
    const { container } = render(<Bar width={700} parts={parts} />);
    expect(moved(container)).toEqual(['s2', 's3']);
    expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-overflowing')).toBe('true');
    expect(container.querySelector('[data-testid=row]')?.hasAttribute('data-bar-row')).toBe(true);
  });

  it('keeps membership stable after More takes width from its wrapper', () => {
    const parts: Part[] = [
      { id: 'select', w: 430, kind: 'select' },
      { id: 'slider', w: 120, kind: 'slider' },
      { id: 'last', w: 80, kind: 'select' },
    ];
    const { container } = render(<Bar width={650} parentPadding={8} parts={parts} />);

    expect(moved(container)).toEqual(['slider']);
    expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-w')).toBe('578');

    // More has mounted and the wrapper is 72px narrower. A resize remeasurement must still use the parent's
    // stable 650px content width, not subtract the More slot for a second time.
    fireEvent(window, new Event('resize'));
    expect(moved(container)).toEqual(['slider']);
  });

  it('keeps an intrinsically wider scroll row at its natural width', () => {
    const { container } = render(
      <Bar
        width={650}
        intrinsicWidth={800}
        parts={[
          { id: 'select', w: 650, kind: 'select' },
          { id: 'slider', w: 100, kind: 'slider' },
        ]}
      />
    );

    expect(moved(container)).toEqual([]);
    expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-overflowing')).toBe('false');
  });

  it('counts the help box toward the width, and never moves it', () => {
    // Without the 320 px help box these four parts (4 x 120 + 3 x 16 = 528) fit in 600; with it they do not.
    const parts: Part[] = [
      { id: 'help', w: 320, kind: 'help' },
      { id: 's1', w: 120, kind: 'slider' },
      { id: 's2', w: 120, kind: 'slider' },
      { id: 's3', w: 120, kind: 'slider' },
      { id: 'sel', w: 120, kind: 'select' },
    ];
    const { container } = render(<Bar width={600} parts={parts} />);
    expect(moved(container)).not.toContain('help');
    expect(moved(container).length).toBeGreaterThan(0);
    const row = container.querySelector('[data-testid=row]') as HTMLElement;
    const kept = Array.from(row.children).filter((el) => !el.hasAttribute('data-bar-overflow'));
    const total = kept.reduce((sum, el, i) => sum + Number(el.getAttribute('data-w')) + (i === 0 ? 0 : 16), 0);
    expect(total).toBeLessThanOrEqual(600 - 72);
  });

  // PEWORK-1981: a hint can shrink to its floor, so its drawn width must not push controls into More.
  it('counts a hint at its minimum width, not at the width it has grown to', () => {
    const parts: Part[] = [
      { id: 'help', w: 320, min: 80, kind: 'help' },
      { id: 's1', w: 120, kind: 'slider' },
      { id: 's2', w: 120, kind: 'slider' },
      { id: 's3', w: 120, kind: 'slider' },
      { id: 'sel', w: 120, kind: 'select' },
    ];
    const { container } = render(<Bar width={600} parts={parts} />);
    expect(moved(container)).toEqual(['s3']);
  });

  it.each(['status', 'live', 'pin', 'nested-status'] as const)(
    'never moves a %s notice, whether the mark is on the row child or inside it (PEWORK-2031)',
    (kind) => {
      const parts: Part[] = [
        { id: 'size', w: 200, kind: 'slider' },
        { id: 'mode', w: 200 },
        { id: 'notice', w: 300, kind },
      ];
      const { container } = render(<Bar width={450} parts={parts} />);
      expect(moved(container)).toEqual(['size', 'mode']);
    }
  );

  it('never moves a pinned action button, and moves only what can move when the row cannot fit', () => {
    const parts: Part[] = [
      { id: 's1', w: 200, kind: 'slider' },
      { id: 'copy', w: 300, kind: 'button', text: 'Copy' },
      { id: 'paste', w: 300, kind: 'button', text: 'Paste' },
    ];
    const { container } = render(<Bar width={400} parts={parts} />);
    expect(moved(container)).toEqual(['s1']);
  });

  it('offers no More button when nothing on the row can move into it', () => {
    const parts: Part[] = [
      { id: 'copy', w: 300, kind: 'button', text: 'Copy' },
      { id: 'paste', w: 300, kind: 'button', text: 'Paste' },
    ];
    const { container } = render(<Bar width={400} parts={parts} />);
    expect(moved(container)).toEqual([]);
    expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-overflowing')).toBe('false');
  });

  it('keeps the lines of a hint apart when one element groups them', () => {
    const { container } = render(
      <Bar
        width={900}
        parts={[
          { id: 'help', w: 320, kind: 'help', text: 'Click to start', detail: 'Esc cancels' },
          { id: 'copy', w: 80, kind: 'button' },
        ]}
      />
    );
    expect(container.querySelector('[data-id=help]')?.getAttribute('data-help')).toBe('Click to start\nEsc cancels');
  });

  it.each([
    ['has room to its right', 100, '0px'],
    ['would run off the right edge', 600, '-192px'],
    ['starts at the very edge', 0, '8px'],
  ])('opens the hint popover inside the window when the hint %s', (_case, left, shift) => {
    const { container } = render(
      <Bar
        width={900}
        parts={[
          { id: 'help', w: 160, kind: 'help' },
          { id: 'copy', w: 80, kind: 'button' },
        ]}
      />
    );
    const box = container.querySelector<HTMLElement>('[data-id=help]')!;
    vi.spyOn(box, 'getBoundingClientRect').mockReturnValue({ left } as DOMRect);
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(768);
    fireEvent.pointerOver(box.firstElementChild!);
    expect(box.style.getPropertyValue('--bar-help-left')).toBe(shift);
  });

  it('leaves a coarse pointer alone: it scrolls, nothing moves', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }))
    );
    const { container } = render(
      <Bar
        width={300}
        parts={[
          { id: 'a', w: 200, kind: 'slider' },
          { id: 'b', w: 200, kind: 'slider' },
        ]}
      />
    );
    expect(moved(container)).toEqual([]);
    expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-overflowing')).toBe('false');
  });
});
