import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import AspectPreview, { fitAspect } from '../AspectPreview';

describe('AspectPreview', () => {
  it.each([
    [1920, 1080],
    [1080, 1080],
    [1080, 1350],
    [10, 5000],
  ])('keeps the ratio of %i x %i inside the box', (w, h) => {
    const size = fitAspect(w, h, 8, 4);
    expect(size.width / size.height).toBeCloseTo(w / h, 6);
    expect(size.width).toBeLessThanOrEqual(8 + 1e-9);
    expect(size.height).toBeLessThanOrEqual(4 + 1e-9);
  });

  it('gives landscape, square and portrait different shapes', () => {
    const shapes = [
      [1920, 1080],
      [1080, 1080],
      [1080, 1350],
    ].map(([w, h]) => fitAspect(w, h, 8, 4));
    expect(new Set(shapes.map((s) => (s.width / s.height).toFixed(3))).size).toBe(3);
  });

  it('draws nothing for a zero dimension', () => {
    render(<AspectPreview width={0} height={600} />);
    const box = screen.getByTestId('aspect-preview');
    expect(parseFloat(box.style.width)).toBe(0);
    expect(parseFloat(box.style.height)).toBe(0);
  });
});
