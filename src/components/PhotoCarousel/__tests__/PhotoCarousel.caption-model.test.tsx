// Goes next to PhotoCarousel.test.tsx (src/components/PhotoCarousel/__tests__/). PEWORK-1454 review additions.
//
// An independent model of the title each tile shows, checked against what is painted on the cell, on its magnified twin, and
// what the tab and its close control are called, for 0 to 6 tiles drawn at random from a pool of awkward names. The model is
// written here from the card's contract (a title shared by several photos gets " (n)" in order of appearance, skipping a name
// another tile already shows) and shares no code with the component. jsdom has no layout: whether the long base really
// truncates and the ordinal really stays visible is a property of the stylesheet, so the structure that causes it (which
// element carries the truncation, which one refuses to shrink) is what is checked here.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PhotoCarousel, { type PhotoCarouselPhoto } from '../PhotoCarousel.tsx';

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const POOL = [
  'IMG_0001.jpg',
  'IMG_0001.jpg',
  'IMG_0001.JPG',
  'img_0001.jpg',
  'IMG_0001.jpg (2)',
  'IMG (2)',
  'IMG',
  '.png',
  '.gitignore',
  '   ',
  ' padded name.png ',
  'photo',
  'photo.png',
  'Photo.PNG',
  '写真🏞️.png',
  '写真🏞️'.repeat(30) + '.png',
  'صورة العائلة في الصيف الماضي عند البحر.png',
  'שלום עולם.jpg',
  'e\u0301cole.png',
  '\u00e9cole.png',
  'Z\u0338\u0301a\u0300l\u0303g\u0308o\u0360.png',
  '👨‍👩‍👧‍👦.png',
  'a'.repeat(300) + '.png',
  'a (1)',
  'a',
  'a',
  'a (1)',
  'a (1) (1)',
];

type Tile = { text: string; ordinal?: number };

/** The card's contract, written down once more: the title each tile shows and, for a shared title, which twin it is. */
function titles(labels: readonly string[]): Tile[] {
  const count = new Map<string, number>();
  for (const label of labels) count.set(label, (count.get(label) ?? 0) + 1);
  const taken = new Set(labels.filter((label) => count.get(label) === 1));
  const twinsSoFar = new Map<string, number>();
  return labels.map((label) => {
    if (count.get(label) === 1) return { text: label };
    let n = twinsSoFar.get(label) ?? 0;
    let text: string;
    do {
      n += 1;
      text = `${label} (${n})`;
    } while (taken.has(text));
    twinsSoFar.set(label, n);
    taken.add(text);
    return { text, ordinal: n };
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const captionsOf = (testId: string) =>
  within(screen.getByTestId(testId)).getAllByTestId('photo-carousel-caption') as HTMLElement[];

function mountAll(photos: readonly PhotoCarouselPhoto[], activeId: string | null) {
  return render(<PhotoCarousel photos={photos} activeId={activeId} onActivate={vi.fn()} onRequestClose={vi.fn()} />);
}

describe('tile titles against an independent model', () => {
  it('paints, names and closes every tile by the modelled title, over 300 seeded rows of 0 to 6 photos', () => {
    const failures: string[] = [];
    const seen = { rows: 0, tiles: 0, twins: 0, collisions: 0, empty: 0, parked: 0 };

    for (let seed = 1; seed <= 300; seed += 1) {
      const next = random(seed);
      const count = Math.floor(next() * 7);
      const labels = Array.from({ length: count }, () => POOL[Math.floor(next() * POOL.length)]!);
      const photos: PhotoCarouselPhoto[] = labels.map((label, i) => ({
        id: `id-${seed}-${i}`,
        label,
        dirty: next() < 0.3,
      }));
      const parked = next() < 0.3;
      const activeId = count === 0 || parked ? null : photos[Math.floor(next() * count)]!.id;
      const want = titles(labels);
      const shown = count >= (activeId === null ? 1 : 2);

      const view = mountAll(photos, activeId);
      seen.rows += 1;
      if (!shown) {
        if (view.container.childElementCount !== 0) failures.push(`seed ${seed}: ${count} photos should show no row`);
        cleanup();
        continue;
      }
      if (activeId === null) seen.parked += 1;
      const tabs = screen.getAllByRole('tab');
      if (tabs.length !== count) failures.push(`seed ${seed}: ${tabs.length} tabs for ${count} photos`);

      const row = captionsOf('photo-carousel');
      const lens = captionsOf('photo-carousel-lens');
      const closers = screen.getAllByTestId('photo-carousel-close');
      for (let i = 0; i < count; i += 1) {
        seen.tiles += 1;
        const tile = want[i]!;
        const label = labels[i]!;
        if (tile.ordinal !== undefined) seen.twins += 1;
        if (label.trim() === '') seen.empty += 1;
        const expectedText = tile.ordinal === undefined ? label : `${label} (${tile.ordinal})`;
        for (const [where, caption] of [
          ['cell', row[i]!],
          ['lens', lens[i]!],
        ] as const) {
          if (caption.textContent !== expectedText) {
            failures.push(
              `seed ${seed} ${where} ${i}: ${JSON.stringify(caption.textContent)} != ${JSON.stringify(expectedText)}`
            );
          }
          const [base, ordinal, ...rest] = Array.from(caption.children);
          if (!base || base.textContent !== label || rest.length > 0)
            failures.push(`seed ${seed} ${where} ${i}: base element`);
          if (base && !(base.classList.contains('truncate') && base.classList.contains('min-w-0'))) {
            failures.push(`seed ${seed} ${where} ${i}: base does not truncate`);
          }
          if (base?.getAttribute('dir') !== 'auto') failures.push(`seed ${seed} ${where} ${i}: base has no dir`);
          if (tile.ordinal === undefined) {
            if (ordinal) failures.push(`seed ${seed} ${where} ${i}: ordinal on a unique title`);
          } else if (
            !ordinal ||
            ordinal.textContent !== ` (${tile.ordinal})` ||
            !ordinal.classList.contains('shrink-0') ||
            !ordinal.classList.contains('whitespace-pre') ||
            ordinal.classList.contains('truncate') ||
            ordinal.getAttribute('data-testid') !== 'photo-carousel-ordinal' ||
            base?.contains(ordinal)
          ) {
            failures.push(`seed ${seed} ${where} ${i}: ordinal not kept whole beside the base`);
          }
          // The truncating element is never an ancestor of the ordinal, and nothing above the caption truncates.
          for (let up: HTMLElement | null = caption; up && up !== view.container; up = up.parentElement) {
            if (up.classList.contains('truncate'))
              failures.push(`seed ${seed} ${where} ${i}: a parent truncates the caption`);
          }
          if (caption.getAttribute('aria-hidden') !== 'true')
            failures.push(`seed ${seed} ${where} ${i}: caption not hidden`);
        }
        // What assistive technology hears: the modelled title and the state words the tile already had, nothing more. A name
        // with outer or doubled spaces is skipped, since the accessible-name algorithm folds those.
        if (tabs[i]!.getAttribute('title') !== expectedText) failures.push(`seed ${seed} tab ${i}: title attribute`);
        if (expectedText.trim() === expectedText && !/\s{2,}/.test(expectedText)) {
          const escaped = expectedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const state = `${photos[i]!.dirty ? ' ?unsaved changes' : ''}`;
          try {
            expect(tabs[i]).toHaveAccessibleName(new RegExp(`^${escaped}${state}$`));
          } catch (error) {
            failures.push(`seed ${seed} tab ${i}: accessible name ${String(error).split('\n')[0]}`);
          }
        }
        const closeName = photos[i]!.dirty
          ? `Close ${expectedText} and discard unsaved changes`
          : `Close ${expectedText}`;
        if (closers[i]!.getAttribute('aria-label') !== closeName)
          failures.push(`seed ${seed} close ${i}: ${closers[i]!.getAttribute('aria-label')}`);
      }
      // The shown titles tell every tile apart, whatever the names were.
      const shownTitles = row.map((caption) => caption.textContent);
      if (new Set(shownTitles).size !== shownTitles.length) {
        seen.collisions += 1;
        failures.push(`seed ${seed}: two tiles show the same title ${JSON.stringify(shownTitles)}`);
      }
      cleanup();
    }

    expect(failures).toEqual([]);
    expect(seen.rows).toBe(300);
    expect(seen.tiles).toBeGreaterThan(600);
    expect(seen.twins).toBeGreaterThan(100);
    expect(seen.parked).toBeGreaterThan(20);
  });

  it('keeps the accessible name of each tab to the modelled title and the state words', () => {
    const photos: PhotoCarouselPhoto[] = [
      { id: '1', label: 'IMG', dirty: true },
      { id: '2', label: 'IMG', dirty: false },
      { id: '3', label: 'IMG (2)', dirty: false, unfinished: true },
      { id: '4', label: '写真🏞️.png', dirty: false },
      { id: '5', label: 'صورة.png', dirty: true },
    ];
    mountAll(photos, '4');
    const accessible = ['IMG (1)', 'IMG (3)', 'IMG (2)', '写真🏞️.png', 'صورة.png'];
    screen.getAllByRole('tab').forEach((tab, i) => {
      expect(tab).toHaveAccessibleName(
        new RegExp(`^${accessible[i]!.replace(/[()]/g, '\\$&')} ?(unsaved changes|could not finish closing)?$`)
      );
    });
  });

  it('is empty for no photos, and for one photo with a live one, and appears for one photo with none live', () => {
    const one: PhotoCarouselPhoto[] = [{ id: 'a', label: 'only.png', dirty: false }];
    const { container, rerender } = mountAll([], null);
    expect(container).toBeEmptyDOMElement();
    rerender(<PhotoCarousel photos={one} activeId="a" onActivate={vi.fn()} onRequestClose={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<PhotoCarousel photos={one} activeId={null} onActivate={vi.fn()} onRequestClose={vi.fn()} />);
    expect(captionsOf('photo-carousel').map((caption) => caption.textContent)).toEqual(['only.png']);
    expect(captionsOf('photo-carousel-lens').map((caption) => caption.textContent)).toEqual(['only.png']);
  });
});
