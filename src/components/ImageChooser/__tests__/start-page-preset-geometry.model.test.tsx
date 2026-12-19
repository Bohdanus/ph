/**
 * PROPOSED (independent review of PEWORK-1066). Paste as src/components/ImageChooser/__tests__/start-page-preset-geometry.model.test.tsx.
 * Passes at 8e48be410 (HEAD).
 *
 * WHAT THIS IS: a vitest/jsdom MODEL of the start-page preset geometry, derived from the Tailwind classes in the JSX
 * (jsdom has no layout engine, so it cannot measure; the real check is e2e/start-page.spec.ts in Chrome, which this
 * suite cannot replace). It pins the class names the model depends on and checks the arithmetic against what the card
 * reports: the four spec viewports (320, 390, 640, 1024) pass with the current responsive grid, and the OLD three
 * unconditional columns fail at 320 and 390 (the card's own evidence). If a class below changes, the model must be
 * revisited, which is the point.
 *
 * Model (px, root font 16): <main> is the whole viewport below 768 and viewport - dock above it (the left tool rail
 * renders nothing without an image); section = min(main, max-w-5xl 1024) - 2 * px-6; 3 columns from `sm` (640) with
 * gap-4, else 1; card content box = card - 2 * border 1 - 2 * p-4; the blue rect sits centred in an 8rem x 4rem
 * wrapper, so its right edge is 64 + rectWidth / 2 from the content box's left edge.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import mainSource from '../../Main/Main.tsx?raw';
import { DEFAULT_DOCK_WIDTH } from '../../../contexts/PanelLayout.tsx';
import { ImageChooserOptions } from '../ImageChooser.tsx';
import { START_IMAGE_PRESETS } from '../imageChooserPresets.ts';
import type { ImageChooserController } from '../useImageChooser.ts';

const REM = 16;

/** The rectangle and its wrapper as the component really renders them (inline rem sizes), per preset. */
function renderedPreviewPx() {
  const { unmount } = render(<ImageChooserOptions chooser={chooser} />);
  const sizes = START_IMAGE_PRESETS.map(({ id }) => {
    const rect = screen
      .getByTestId(`main-preset-${id}-button`)
      .querySelector<HTMLElement>('[data-testid="aspect-preview"]')!;
    const wrapper = rect.parentElement!;
    expect(rect.style.width.endsWith('rem') && wrapper.style.width.endsWith('rem')).toBe(true);
    return { id, rect: parseFloat(rect.style.width) * REM, wrapper: parseFloat(wrapper.style.width) * REM };
  });
  unmount();
  return sizes;
}

function slackPx(viewport: number, { threeColumnsAlways = false } = {}) {
  const previews = renderedPreviewPx();
  const main = viewport < 768 ? viewport : viewport - DEFAULT_DOCK_WIDTH;
  const grid = Math.min(main, 64 * REM) - 2 * 24;
  const columns = threeColumnsAlways || viewport >= 640 ? 3 : 1;
  const card = columns === 3 ? (grid - 2 * 16) / 3 : grid;
  const content = card - 2 - 2 * 16;
  // The rectangle is centred in its wrapper, which starts at the content box's left edge.
  return previews.map(({ id, rect, wrapper }) => ({ id, slack: content - (wrapper / 2 + rect / 2) }));
}

const chooser: ImageChooserController = {
  createPreset: vi.fn(),
  openCustom: vi.fn(() => Promise.resolve()),
  openFile: vi.fn(() => Promise.resolve()),
  customDialogOpen: false,
  importing: false,
  error: null,
};

describe('start-page preset geometry model (not a browser measurement)', () => {
  it('pins the classes the model is derived from', () => {
    render(<ImageChooserOptions chooser={chooser} />);
    const group = screen.getByRole('group', { name: 'Canvas size presets' });
    expect(group).toHaveClass('grid', 'grid-cols-1', 'sm:grid-cols-3', 'gap-4');
    for (const { id } of START_IMAGE_PRESETS) {
      const card = screen.getByTestId(`main-preset-${id}-button`);
      expect(card).toHaveClass('min-w-0', 'border', 'p-4');
      expect(card.querySelector('[data-testid="aspect-preview"]')).not.toBeNull();
    }
    expect(mainSource).toMatch(/data-testid="start-page"/);
    expect(mainSource).toMatch(
      /className="mx-auto flex min-h-full w-full max-w-5xl flex-col justify-center gap-8 px-6 py-10"/
    );
    expect(DEFAULT_DOCK_WIDTH).toBe(250);
  });

  it('the rendered rectangles are the card-reported sizes inside an 8rem x 4rem wrapper', () => {
    const sizes = renderedPreviewPx();
    expect(sizes.map(({ wrapper }) => wrapper)).toEqual([128, 128, 128]);
    expect(sizes[0]!.rect).toBeCloseTo(113.78, 2);
    expect(sizes[1]!.rect).toBeCloseTo(64, 5);
    expect(sizes[2]!.rect).toBeCloseTo(51.2, 5);
  });

  it('every preview fits its card content box at the four viewports of e2e/start-page.spec.ts', () => {
    for (const viewport of [320, 390, 640, 1024]) {
      for (const { id, slack } of slackPx(viewport)) {
        expect(slack, `${id} at ${viewport}px`).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('the OLD three unconditional columns overflow at 320 and 390, as the card reports', () => {
    for (const viewport of [320, 390]) {
      const landscape = slackPx(viewport, { threeColumnsAlways: true }).find(({ id }) => id === 'landscape')!;
      expect(landscape.slack, `landscape at ${viewport}px`).toBeLessThan(-40);
    }
    // At 640 the old and the current layout are the same grid, so the spec cannot tell them apart there.
    expect(slackPx(640, { threeColumnsAlways: true })).toEqual(slackPx(640));
  });
});
