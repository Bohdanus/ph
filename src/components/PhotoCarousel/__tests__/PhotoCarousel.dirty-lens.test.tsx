// Reviewer proposal for PEWORK-628 / PEWORK-1024 (commit 6b9798da2). Goes at src/components/PhotoCarousel/__tests__/PhotoCarousel.dirty-lens.test.tsx.
// Passes at HEAD. Kills mutant M65: the magnified (lens) twin's close control must say Discard for a dirty photo, like the real
// button; the landed test asserts only the real button's accessible name and visible text.
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PhotoCarousel from '../PhotoCarousel.tsx';

describe('PhotoCarousel: dirty close wording in the lens twin', () => {
  it('shows Discard on the twin of a dirty photo and the plain mark on a clean one', () => {
    render(
      <PhotoCarousel
        photos={[
          { id: 'a', label: 'a.jpg', dirty: true },
          { id: 'b', label: 'b.jpg', dirty: false },
        ]}
        activeId="a"
        onActivate={vi.fn()}
        onRequestClose={vi.fn()}
      />
    );
    const twins = screen.getAllByTestId('photo-carousel-lens-item');
    expect(within(twins[0]!).getByTestId('photo-carousel-lens-close')).toHaveTextContent('Discard');
    expect(within(twins[1]!).getByTestId('photo-carousel-lens-close')).toHaveTextContent('×');
    expect(within(twins[1]!).getByTestId('photo-carousel-lens-close')).not.toHaveTextContent('Discard');
  });
});
