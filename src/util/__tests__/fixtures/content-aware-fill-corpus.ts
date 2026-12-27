type Pixel = readonly [number, number, number, number];
type Fixture = {
  name: string;
  width: number;
  height: number;
  damage: readonly [x: number, y: number, width: number, height: number];
  pixel: (x: number, y: number) => Pixel;
};

export const contentAwareFillCorpus: readonly Fixture[] = [
  {
    name: 'diagonal coloured ridges',
    width: 48,
    height: 40,
    damage: [20, 17, 7, 5],
    pixel: (x, y) => {
      const along = (x + 2 * y) % 8;
      const across = (x - y + 40) % 5;
      return [26 + 23 * along, 38 + 38 * across, 37 + 13 * along + 12 * across, 255];
    },
  },
  {
    name: 'translucent stepped texture',
    width: 48,
    height: 40,
    damage: [6, 14, 6, 5],
    pixel: (x, y) => {
      const stripe = x % 6;
      const tier = (y + Math.floor(x / 6) * 2) % 8;
      return [44 + 19 * stripe, 22 + 24 * tier, 31 + 9 * tier + 10 * stripe, 56 + 24 * tier];
    },
  },
];

export function makeContentAwareFillFixture(fixture: Fixture, defectPixel: Pixel = [255, 0, 255, 3]) {
  const { width, height, damage } = fixture;
  const [left, top, defectWidth, defectHeight] = damage;
  const clean = new Uint8ClampedArray(width * height * 4);
  const damaged = new Uint8ClampedArray(clean.length);
  const defect = new Uint8Array(width * height);
  const excluded = new Uint8Array(defect.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const pixel = fixture.pixel(x, y);
      const missing = x >= left && x < left + defectWidth && y >= top && y < top + defectHeight;
      clean.set(pixel, i * 4);
      damaged.set(missing ? defectPixel : pixel, i * 4);
      defect[i] = missing ? 1 : 0;
      // A quiet test of the existing donor mask; no clipped or fractional selection is implied.
      excluded[i] = x >= width - 8 && y < 8 ? 1 : 0;
    }
  }
  return { image: { width, height, data: damaged }, clean, defect, excluded, count: defectWidth * defectHeight };
}
