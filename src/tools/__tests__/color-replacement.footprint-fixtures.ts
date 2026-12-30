export const footprintSize = { width: 16, height: 16 };
export const footprintBlue = [20, 20, 200, 255] as const;
const green = [20, 200, 20, 255] as const;
const barrier = [0, 0, 0, 255] as const;

export const footprintFixtures = {
  uniform: () => footprintBlue,
  islands: (x: number, y: number) => (x <= 6 || (x === 8 && y === 8) || x >= 11 ? footprintBlue : barrier),
  'sampling-split': (x: number) => (x < 8 ? footprintBlue : green),
  'selection-mask': (x: number) => {
    const coverage = x < 7 ? 255 : x < 10 ? 128 : 0;
    return [coverage, coverage, coverage, 255];
  },
} satisfies Record<string, (x: number, y: number) => readonly number[]>;

export const footprintFixturePixels = (name: keyof typeof footprintFixtures) => {
  const { width, height } = footprintSize;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const getPixel: (x: number, y: number) => readonly number[] = footprintFixtures[name];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels.set(getPixel(x, y), (y * width + x) * 4);
  }
  return pixels;
};
