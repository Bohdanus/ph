import { describe, expect, it } from 'vitest';
import { dominantPeriod, measureAntsLine } from '../ants-line-measure';

/** A red image holding a horizontal black/white line, `width` and `dash` in CSS px, drawn at a device scale. */
function antsImage(scale: number, width: number, dash: number, coverage = 1) {
  const size = { width: 120 * scale, height: 40 * scale };
  const data = new Uint8ClampedArray(size.width * size.height * 4);
  for (let y = 0; y < size.height; y += 1) {
    for (let x = 0; x < size.width; x += 1) {
      const onLine = y >= 20 * scale && y < (20 + width) * scale;
      const white = onLine && Math.floor(x / (dash * scale)) % 2 === 1;
      const alpha = onLine ? coverage : 0;
      const value = white ? 255 * alpha : 0;
      data.set([255 * (1 - alpha) + value, value, value, 255], (y * size.width + x) * 4);
    }
  }
  return { ...size, data };
}

/** The image sits at page (10, 5), and the line's centre is 20 CSS px plus half its width below that. */
const measure = (scale: number, width: number, dash: number, coverage?: number) =>
  measureAntsLine(
    antsImage(scale, width, dash, coverage),
    { x: 10, y: 5, width: 120 },
    { x: 14, y: 25 + width / 2 },
    { x: 124, y: 25 + width / 2 }
  );

describe('measureAntsLine', () => {
  it.each([
    [1, 1, 6],
    [2, 1, 6],
    [2, 4, 24],
    [2, 0.5, 3],
  ])('reads the width and dash period at scale %s for a %s px line with %s px dashes', (scale, width, dash) => {
    const line = measure(scale, width, dash);

    expect(line.periodCssPx).toBeCloseTo(2 * dash, 0);
    expect(line.widthCssPx).toBeCloseTo(width, 1);
    expect(line.sampledLengthCssPx).toBe(110);
  });

  it('reports a translucent line as faint', () => {
    expect(measure(1, 1, 6, 0.1).peakOpacity).toBeCloseTo(0.1, 1);
  });

  it('finds no period and no width on bare background', () => {
    const line = measure(1, 1, 6, 0);

    expect(line).toMatchObject({ periodCssPx: 0, widthCssPx: 0, peakOpacity: 0 });
  });
});

describe('dominantPeriod', () => {
  it('returns the first repeat, not a multiple of it', () => {
    const square = Array.from({ length: 400 }, (_, index) => (index % 40 < 20 ? 1 : -1));

    expect(dominantPeriod(square)).toBeCloseTo(40, 0);
  });
});
