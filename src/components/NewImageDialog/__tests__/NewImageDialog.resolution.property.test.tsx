// Goes to: src/components/NewImageDialog/__tests__/NewImageDialog.resolution.property.test.tsx
// Registration: none (src/ test, not scripts/__tests__).
//
// A new document records a resolution only when its pixels still span the preset's physical size. The expected
// pixels are worked out here from the sheet sizes, not read from the preset helpers.
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import NewImageDialog from '../NewImageDialog.tsx';

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SHEETS: ReadonlyArray<readonly [string, number, number]> = [
  ['a3', 297 / 25.4, 420 / 25.4],
  ['a4', 210 / 25.4, 297 / 25.4],
  ['a5', 148 / 25.4, 210 / 25.4],
  ['us-letter', 8.5, 11],
  ['us-legal', 8.5, 14],
  ['photo-4x6', 4, 6],
];
const LIMIT = 10000;
// 909 and 910 are the two sides of the limit for US Letter: 9999 px records a resolution, 10010 px is limited.
const NAMED_DPI = [1, 2, 72, 96, 150, 300, 600, 909, 910, 1200, 1666, 1667, 2400];
const clamp = (side: number) => Math.min(LIMIT, Math.max(1, side));

type Created = { size: { width: number; height: number }; resolution?: number };

function create(steps: (dpiField: () => HTMLInputElement) => void, preset: string): Created {
  const onCreate = vi.fn();
  const view = render(<NewImageDialog onClose={vi.fn()} onCreate={onCreate} />);
  fireEvent.change(screen.getByTestId('new-image-preset-select'), { target: { value: preset } });
  steps(() => screen.getByTestId('new-image-dpi-input') as HTMLInputElement);
  fireEvent.submit(screen.getByTestId('new-image-dialog-form'));
  view.unmount();
  return onCreate.mock.lastCall![0] as Created;
}

describe('NewImageDialog, a physical preset records the resolution it spans', () => {
  const next = mulberry32(20261225);
  const dpis = [...NAMED_DPI, ...Array.from({ length: 24 }, () => 1 + Math.floor(next() * 2400))];

  describe.each(SHEETS)('%s', (preset, widthIn, heightIn) => {
    it.each(dpis)('at %i ppi', (dpi) => {
      const created = create((field) => fireEvent.change(field(), { target: { value: String(dpi) } }), preset);
      const width = Math.round(widthIn * dpi);
      const height = Math.round(heightIn * dpi);
      expect(created.size).toEqual({ width: clamp(width), height: clamp(height) });
      if (width <= LIMIT && height <= LIMIT) expect(created.resolution).toBe(dpi);
      else expect(created).not.toHaveProperty('resolution');
    });

    it('records the default 300 ppi when the field is not touched', () => {
      const created = create(() => {}, preset);
      expect(created.resolution).toBe(300);
      expect(created.size).toEqual({ width: Math.round(widthIn * 300), height: Math.round(heightIn * 300) });
    });

    it.each(['width', 'height'])('records nothing once the %s is typed over', (side) => {
      const created = create(() => {
        fireEvent.change(screen.getByTestId(`new-image-${side}-input`), { target: { value: '321' } });
      }, preset);
      expect(created).not.toHaveProperty('resolution');
    });

    it('records nothing after going back to Custom', () => {
      const created = create(() => {
        fireEvent.change(screen.getByTestId('new-image-preset-select'), { target: { value: 'custom' } });
      }, preset);
      expect(created).not.toHaveProperty('resolution');
    });
  });

  it('records nothing for pixel sizes, however the width and height are typed', () => {
    const onCreate = vi.fn();
    render(<NewImageDialog onClose={vi.fn()} onCreate={onCreate} />);
    fireEvent.change(screen.getByTestId('new-image-width-input'), { target: { value: '1234' } });
    fireEvent.change(screen.getByTestId('new-image-height-input'), { target: { value: '567' } });
    fireEvent.submit(screen.getByTestId('new-image-dialog-form'));
    expect(onCreate.mock.lastCall![0]).toMatchObject({ size: { width: 1234, height: 567 } });
    expect(onCreate.mock.lastCall![0]).not.toHaveProperty('resolution');
  });
});
