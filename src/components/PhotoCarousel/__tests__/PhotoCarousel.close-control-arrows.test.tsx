/**
 * PEWORK-584 review: the close control of the current stop is a tabbable sibling of its tab, so an arrow pressed on it
 * has to be used by the row too, or it reaches the editor's arrow commands behind it.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PhotoCarousel from '../PhotoCarousel.tsx';

afterEach(() => cleanup());

describe('PhotoCarousel: an arrow on the close control', () => {
  it('does not reach a document-level key listener', () => {
    const photos = [
      { id: 'a', label: 'a.jpg', dirty: false },
      { id: 'b', label: 'b.jpg', dirty: false },
    ];
    render(<PhotoCarousel photos={photos} activeId="a" onActivate={vi.fn()} onRequestClose={vi.fn()} />);
    const seen: string[] = [];
    const listener = (event: KeyboardEvent) => seen.push(event.key);
    document.addEventListener('keydown', listener);
    try {
      const close = screen.getAllByTestId('photo-carousel-close')[0]!;
      close.focus();
      fireEvent.keyDown(close, { key: 'ArrowRight' });
      expect(seen).toEqual([]);
      expect(screen.getAllByRole('tab')[1]).toHaveFocus();
    } finally {
      document.removeEventListener('keydown', listener);
    }
  });
});
