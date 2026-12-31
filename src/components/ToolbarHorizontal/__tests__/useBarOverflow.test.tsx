import { act, fireEvent, render } from '@testing-library/react';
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
  whenOverflowing?: number;
  naturalWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  kind?: 'slider' | 'help' | 'button' | 'select';
  text?: string;
};

function Bar({
  width,
  parts,
  parentPadding = 0,
  intrinsicWidth = 0,
  toolKey = 'tool',
}: {
  width: number;
  parts: Part[];
  parentPadding?: number;
  intrinsicWidth?: number;
  toolKey?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { overflowing, open, setOpen, moreButtonRef } = useBarOverflow(ref, toolKey);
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
                const helpWidth = overflowing && part.whenOverflowing !== undefined ? part.whenOverflowing : part.w;
                return (
                  <div
                    key={part.id}
                    data-id={part.id}
                    data-w={helpWidth}
                    data-scroll-w={part.naturalWidth ?? part.w}
                    className="bg-blue-50"
                    style={
                      part.minWidth === undefined && part.maxWidth === undefined
                        ? undefined
                        : {
                            minWidth: part.minWidth === undefined ? undefined : `${part.minWidth}px`,
                            maxWidth: part.maxWidth === undefined ? undefined : `${part.maxWidth}px`,
                            boxSizing: 'border-box',
                          }
                    }
                  >
                    <div>{part.text ?? 'Click to start'}</div>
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

type TrackedMediaQuery = {
  query: string;
  listeners: Set<EventListener>;
  dispatchChange: () => void;
};

function trackFinePointerQueries(initialMatches = true, listenerApi: 'modern' | 'legacy' = 'modern') {
  const finePointerQuery = '(pointer: fine) and (hover: hover)';
  let finePointerMatches = initialMatches;
  const mediaQueries: TrackedMediaQuery[] = [];
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => {
      const listeners = new Set<EventListener>();
      const tracked: TrackedMediaQuery = {
        query,
        listeners,
        dispatchChange() {
          for (const listener of [...listeners]) listener.call(window, new Event('change'));
        },
      };
      mediaQueries.push(tracked);
      const mediaQuery = {
        matches: query === finePointerQuery && finePointerMatches,
        media: query,
      };
      if (listenerApi === 'legacy') {
        return {
          ...mediaQuery,
          addListener(listener: EventListener) {
            if (query === finePointerQuery) listeners.add(listener);
          },
          removeListener(listener: EventListener) {
            if (query === finePointerQuery) listeners.delete(listener);
          },
        } as unknown as MediaQueryList;
      }
      return {
        ...mediaQuery,
        addEventListener(type: string, listener: EventListener) {
          if (query === finePointerQuery && type === 'change') listeners.add(listener);
        },
        removeEventListener(type: string, listener: EventListener) {
          if (query === finePointerQuery && type === 'change') listeners.delete(listener);
        },
      } as unknown as MediaQueryList;
    })
  );

  return {
    setFinePointerMatches(value: boolean) {
      finePointerMatches = value;
    },
    activeFinePointerQueries() {
      return mediaQueries.filter(
        (mediaQuery) => mediaQuery.query === finePointerQuery && mediaQuery.listeners.size > 0
      );
    },
  };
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
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get() {
        return Number(
          (this as HTMLElement).getAttribute('data-scroll-w') ?? (this as HTMLElement).getAttribute('data-w') ?? 0
        );
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
    Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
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

  it('keeps an intrinsically wider row at its natural width inside the tablet band', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches:
          query.includes('pointer: fine') ||
          (query.includes('min-width: 768px') && query.includes('max-width: 1023px')),
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }))
    );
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

  it('keeps an intrinsically wider scroll row at its natural width for a coarse pointer', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }))
    );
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

  it('uses More just below the tablet scroll band for a fine pointer', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('pointer: fine'),
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }))
    );
    const { container } = render(
      <Bar
        width={767}
        intrinsicWidth={800}
        parts={[
          { id: 'select', w: 660, kind: 'select' },
          { id: 'slider', w: 120, kind: 'slider' },
        ]}
      />
    );

    expect(moved(container)).toEqual(['slider']);
    expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-overflowing')).toBe('true');
  });

  it('counts the help box toward the width, and never moves it', () => {
    // The help box contributes its stable 240px footprint plus four controls and four gaps. The movable controls
    // must leave room for both that width and the 72px More slot.
    const parts: Part[] = [
      { id: 'help', w: 240, naturalWidth: 300, minWidth: 240, maxWidth: 240, kind: 'help' },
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
    const total = kept.reduce(
      (sum, el, i) =>
        sum + (el.getAttribute('data-id') === 'help' ? 240 : Number(el.getAttribute('data-w'))) + (i === 0 ? 0 : 16),
      0
    );
    expect(total).toBeLessThanOrEqual(600 - 72);
  });

  it('keeps membership stable when the help content changes with the More slot', () => {
    const parts: Part[] = [
      { id: 'size', w: 300, kind: 'slider' },
      { id: 'tolerance', w: 250, kind: 'slider' },
      { id: 'copy', w: 300, kind: 'button', text: 'Copy' },
      // The rendered hint stays at its fixed compact width when More takes space.
      { id: 'help', w: 240, whenOverflowing: 240, naturalWidth: 300, minWidth: 240, maxWidth: 240, kind: 'help' },
    ];
    const { container } = render(<Bar width={950} parts={parts} />);

    expect(moved(container)).toEqual(['tolerance']);
    for (let measure = 0; measure < 6; measure += 1) {
      fireEvent(window, new Event('resize'));
      expect(moved(container)).toEqual(['tolerance']);
      expect(container.querySelector('[data-testid=wrapper]')?.getAttribute('data-overflowing')).toBe('true');
    }
  });

  it('keeps the same membership when help scroll width changes on hover', () => {
    const parts: Part[] = [
      { id: 'size', w: 300, kind: 'slider' },
      { id: 'tolerance', w: 250, kind: 'slider' },
      { id: 'copy', w: 300, kind: 'button', text: 'Copy' },
      { id: 'help', w: 240, whenOverflowing: 240, naturalWidth: 300, minWidth: 240, maxWidth: 240, kind: 'help' },
    ];
    const { container } = render(<Bar width={950} parts={parts} />);
    const help = container.querySelector<HTMLElement>('[data-id="help"]');

    expect(moved(container)).toEqual(['tolerance']);
    expect(help).not.toBeNull();
    help?.setAttribute('data-scroll-w', '370');
    fireEvent.mouseEnter(help!);
    fireEvent(window, new Event('resize'));
    expect(moved(container)).toEqual(['tolerance']);

    help?.setAttribute('data-scroll-w', '300');
    fireEvent.mouseLeave(help!);
    fireEvent(window, new Event('resize'));
    expect(moved(container)).toEqual(['tolerance']);
  });

  it('uses the fixed help width when computed width is authored in rem units', () => {
    const parts: Part[] = [
      { id: 'size', w: 300, kind: 'slider' },
      { id: 'tolerance', w: 250, kind: 'slider' },
      { id: 'copy', w: 300, kind: 'button', text: 'Copy' },
      { id: 'help', w: 240, naturalWidth: 240, minWidth: 240, maxWidth: 240, kind: 'help' },
    ];
    const { container } = render(<Bar width={950} parts={parts} />);
    const help = container.querySelector<HTMLElement>('[data-id="help"]');
    expect(moved(container)).toEqual(['tolerance']);
    if (!help) throw new Error('help element missing');

    help.style.minWidth = '15rem';
    help.style.maxWidth = '15rem';
    help.setAttribute('data-scroll-w', '300');
    fireEvent(window, new Event('resize'));
    expect(moved(container)).toEqual(['tolerance']);
  });

  it('measures a nested help wrapper from its fixed controls, help floor, and box model', () => {
    function NestedBar({ width, scrollWidth }: { width: number; scrollWidth: number }) {
      const ref = useRef<HTMLDivElement>(null);
      const { overflowing, open, setOpen, moreButtonRef } = useBarOverflow(ref, 'nested');
      return (
        <div data-testid="nested-parent" data-w={width}>
          <div
            ref={ref}
            data-testid="nested-wrapper"
            data-w={width - (overflowing ? 72 : 0)}
            data-overflowing={String(overflowing)}
          >
            <div data-testid="nested-row" style={{ columnGap: '16px' }}>
              <div
                data-id="group"
                data-w="450"
                data-scroll-w={scrollWidth}
                style={{
                  display: 'flex',
                  flexDirection: 'row',
                  columnGap: '16px',
                  paddingLeft: '4px',
                  paddingRight: '4px',
                }}
              >
                <label data-id="fixed" data-w="120">
                  Fixed
                  <input type="range" />
                </label>
                <div
                  data-id="nested-help"
                  data-w="240"
                  data-scroll-w={scrollWidth}
                  className="bg-blue-50"
                  style={{ minWidth: '240px', maxWidth: '240px', boxSizing: 'border-box' }}
                >
                  <div>Hint</div>
                </div>
              </div>
              <label data-id="tail" data-w="200">
                Tail
                <select />
              </label>
            </div>
          </div>
          {overflowing && (
            <button ref={moreButtonRef} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
              More
            </button>
          )}
        </div>
      );
    }

    const { container, rerender } = render(<NestedBar width={620} scrollWidth={450} />);
    expect(moved(container)).toEqual([]);

    rerender(<NestedBar width={620} scrollWidth={900} />);
    fireEvent(window, new Event('resize'));
    expect(moved(container)).toEqual([]);

    rerender(<NestedBar width={460} scrollWidth={900} />);
    fireEvent(window, new Event('resize'));
    expect(moved(container)).toEqual(['tail']);

    rerender(<NestedBar width={460} scrollWidth={100} />);
    fireEvent(window, new Event('resize'));
    expect(moved(container)).toEqual(['tail']);
  });

  it('closes More when it disappears and returns without reopening or trapping focus', () => {
    const parts: Part[] = [
      { id: 'visible', w: 120, kind: 'select' },
      { id: 'hidden', w: 240, kind: 'slider' },
    ];
    const { container, getByRole, queryByRole, rerender } = render(<Bar width={300} parts={parts} />);
    const more = getByRole('button', { name: 'More' });
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]');

    fireEvent.click(more);
    slider?.focus();
    expect(more.getAttribute('aria-expanded')).toBe('true');

    rerender(<Bar width={1000} parts={parts} />);
    fireEvent(window, new Event('resize'));
    expect(queryByRole('button', { name: 'More' })).toBeNull();
    expect(document.activeElement).toBe(slider);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(slider);

    rerender(<Bar width={300} parts={parts} />);
    fireEvent(window, new Event('resize'));
    const returnedMore = getByRole('button', { name: 'More' });
    expect(returnedMore.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(returnedMore);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(returnedMore);

    returnedMore.focus();
    rerender(<Bar width={1000} parts={parts} />);
    fireEvent(window, new Event('resize'));
    expect(queryByRole('button', { name: 'More' })).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('select'));
  });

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

  it('remeasures when the primary pointer changes without a resize', () => {
    const tracked = trackFinePointerQueries();
    const parts: Part[] = [
      { id: 'visible', w: 120, kind: 'select' },
      { id: 'hidden', w: 240, kind: 'slider' },
    ];
    const view = render(<Bar width={300} parts={parts} />);
    const initialSubscriptions = tracked.activeFinePointerQueries();
    expect(initialSubscriptions).toHaveLength(1);
    const subscribedQuery = initialSubscriptions[0];

    expect(moved(view.container)).toEqual(['hidden']);
    expect(view.getByRole('button', { name: 'More' })).toBeTruthy();

    act(() => {
      tracked.setFinePointerMatches(false);
      subscribedQuery.dispatchChange();
    });
    expect(view.queryByRole('button', { name: 'More' })).toBeNull();
    expect(moved(view.container)).toEqual([]);

    act(() => {
      tracked.setFinePointerMatches(true);
      subscribedQuery.dispatchChange();
    });
    expect(moved(view.container)).toEqual(['hidden']);
    expect(view.getByRole('button', { name: 'More' })).toBeTruthy();

    view.unmount();
    expect(subscribedQuery.listeners.size).toBe(0);
  });

  it('closes open More and restores row focus when the primary pointer turns coarse without resize', () => {
    const tracked = trackFinePointerQueries();
    const parts: Part[] = [
      { id: 'visible', w: 120, kind: 'select' },
      { id: 'hidden', w: 240, kind: 'slider' },
    ];
    const view = render(<Bar width={300} parts={parts} />);
    const subscribedQuery = tracked.activeFinePointerQueries()[0];
    const more = view.getByRole('button', { name: 'More' });

    more.focus();
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(more);

    act(() => {
      tracked.setFinePointerMatches(false);
      subscribedQuery.dispatchChange();
    });
    expect(view.queryByRole('button', { name: 'More' })).toBeNull();
    expect(moved(view.container)).toEqual([]);
    expect(document.activeElement).toBe(view.container.querySelector('select'));

    view.unmount();
    expect(subscribedQuery.listeners.size).toBe(0);
  });

  it('keeps a focused overflow control visible when the primary pointer turns coarse without resize', () => {
    const tracked = trackFinePointerQueries();
    const parts: Part[] = [
      { id: 'visible', w: 120, kind: 'select' },
      { id: 'hidden', w: 240, kind: 'slider' },
    ];
    const view = render(<Bar width={300} parts={parts} />);
    const subscribedQuery = tracked.activeFinePointerQueries()[0];
    const more = view.getByRole('button', { name: 'More' });
    const slider = view.container.querySelector<HTMLInputElement>('input[type="range"]');

    fireEvent.click(more);
    slider?.focus();
    expect(document.activeElement).toBe(slider);
    expect(slider?.closest('[data-bar-overflow]')).not.toBeNull();

    act(() => {
      tracked.setFinePointerMatches(false);
      subscribedQuery.dispatchChange();
    });
    expect(view.queryByRole('button', { name: 'More' })).toBeNull();
    expect(moved(view.container)).toEqual([]);
    expect(slider?.closest('[data-bar-overflow]')).toBeNull();
    expect(document.activeElement).toBe(slider);

    view.unmount();
    expect(subscribedQuery.listeners.size).toBe(0);
  });

  it('replaces its fine-pointer listener when the tool key changes', () => {
    const tracked = trackFinePointerQueries();
    const parts: Part[] = [
      { id: 'visible', w: 120, kind: 'select' },
      { id: 'hidden', w: 240, kind: 'slider' },
    ];
    const view = render(<Bar width={300} parts={parts} toolKey="first-tool" />);
    const initialSubscriptions = tracked.activeFinePointerQueries();
    expect(initialSubscriptions).toHaveLength(1);
    const oldSubscription = initialSubscriptions[0];

    view.rerender(<Bar width={300} parts={parts} toolKey="second-tool" />);
    expect(oldSubscription.listeners.size).toBe(0);
    const replacementSubscriptions = tracked.activeFinePointerQueries();
    expect(replacementSubscriptions).toHaveLength(1);
    const replacementSubscription = replacementSubscriptions[0];
    expect(replacementSubscription).not.toBe(oldSubscription);

    act(() => {
      tracked.setFinePointerMatches(false);
      replacementSubscription.dispatchChange();
    });
    expect(view.queryByRole('button', { name: 'More' })).toBeNull();
    expect(moved(view.container)).toEqual([]);

    view.unmount();
    expect(replacementSubscription.listeners.size).toBe(0);
  });
  it('uses the legacy fine-pointer listener API when modern event methods are absent', () => {
    const tracked = trackFinePointerQueries(true, 'legacy');
    const parts: Part[] = [
      { id: 'visible', w: 120, kind: 'select' },
      { id: 'hidden', w: 240, kind: 'slider' },
    ];
    const view = render(<Bar width={300} parts={parts} />);
    const subscriptions = tracked.activeFinePointerQueries();
    expect(subscriptions).toHaveLength(1);
    const subscribedQuery = subscriptions[0];
    expect(subscribedQuery.listeners.size).toBe(1);
    expect(view.getByRole('button', { name: 'More' })).toBeTruthy();

    act(() => {
      tracked.setFinePointerMatches(false);
      subscribedQuery.dispatchChange();
    });
    expect(view.queryByRole('button', { name: 'More' })).toBeNull();
    expect(moved(view.container)).toEqual([]);

    view.unmount();
    expect(subscribedQuery.listeners.size).toBe(0);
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
