import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createContiguousFloodFillWorkspace,
  createContiguousMask,
  visitContiguousMaskPixels,
  type ContiguousFloodFillWorkspace,
  type RgbaColor,
} from '../flood-fill.ts';

/*
 * The traversal as it was before the one-shot path started using its mask as the visited map. It is a
 * separate copy on purpose: do not make it share code with `flood-fill.ts`.
 */
function referenceVisit(
  imageData: ImageData,
  seedX: number,
  seedY: number,
  sample: RgbaColor,
  tolerance: number,
  workspace: ContiguousFloodFillWorkspace,
  visit: (index: number) => void
): number {
  const { data, width, height } = imageData;
  const pixelCount = width * height;
  if (width <= 0 || height <= 0 || workspace.visited.length < pixelCount || workspace.queue.length < pixelCount)
    return 0;
  if (!Number.isInteger(seedX) || !Number.isInteger(seedY)) return 0;
  if (seedX < 0 || seedY < 0 || seedX >= width || seedY >= height) return 0;

  let generation = workspace.generation + 1;
  if (generation > 255) {
    workspace.visited.fill(0);
    generation = 1;
  }
  workspace.generation = generation;

  let start = 0;
  let end = 0;
  const enqueue = (index: number) => {
    if (workspace.visited[index] === generation) return;
    workspace.visited[index] = generation;
    workspace.queue[end++] = index;
  };
  enqueue(seedY * width + seedX);
  let count = 0;

  while (start < end) {
    const index = workspace.queue[start++]!;
    const dr = data[index * 4]! - sample.r;
    const dg = data[index * 4 + 1]! - sample.g;
    const db = data[index * 4 + 2]! - sample.b;
    const da = data[index * 4 + 3]! - sample.a;
    if (!(Math.sqrt(dr * dr + dg * dg + db * db + da * da) <= tolerance)) continue;

    count += 1;
    visit(index);
    const x = index % width;
    const y = Math.floor(index / width);
    if (x > 0) enqueue(index - 1);
    if (x < width - 1) enqueue(index + 1);
    if (y > 0) enqueue(index - width);
    if (y < height - 1) enqueue(index + width);
  }

  return count;
}

function referenceMask(imageData: ImageData, seedX: number, seedY: number, sample: RgbaColor, tolerance: number) {
  const { width, height } = imageData;
  const mask = new Uint8Array(width * height);
  const xs: number[] = [];
  const ys: number[] = [];
  const count = referenceVisit(
    imageData,
    seedX,
    seedY,
    sample,
    tolerance,
    createContiguousFloodFillWorkspace(width * height),
    (index) => {
      mask[index] = 1;
      xs.push(index % width);
      ys.push(Math.floor(index / width));
    }
  );
  const bounds =
    count === 0
      ? { x: 0, y: 0, width: 0, height: 0 }
      : {
          x: xs.reduce((a, b) => Math.min(a, b)),
          y: ys.reduce((a, b) => Math.min(a, b)),
          width: xs.reduce((a, b) => Math.max(a, b)) - xs.reduce((a, b) => Math.min(a, b)) + 1,
          height: ys.reduce((a, b) => Math.max(a, b)) - ys.reduce((a, b) => Math.min(a, b)) + 1,
        };
  return { mask, selectedPixelCount: count, sampleColor: sample, bounds };
}

/** Records which pixel is read, in order, which for a contiguous fill is the dequeue order. */
function recordingReads(imageData: ImageData) {
  const reads: number[] = [];
  const data = new Proxy(imageData.data, {
    get(target, key) {
      const index = typeof key === 'string' ? Number(key) : Number.NaN;
      if (!Number.isInteger(index)) return Reflect.get(target, key);
      if (index % 4 === 0) reads.push(index / 4);
      return target[index];
    },
  });
  return { image: { ...imageData, data, width: imageData.width, height: imageData.height } as ImageData, reads };
}

function makeImage(width: number, height: number, colorAt: (x: number, y: number) => number[]): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(colorAt(x, y), (y * width + x) * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

function pixelAt(imageData: ImageData, x: number, y: number): RgbaColor {
  const [r, g, b, a] = imageData.data.subarray((y * imageData.width + x) * 4);
  return { r: r!, g: g!, b: b!, a: a! };
}

function makeRandom(seed: number) {
  let state = seed >>> 0;
  const next = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x1_0000_0000) * limit);
  };
  // Neighbouring seeds give nearly the same first draw.
  next(1);
  return next;
}

/** A small palette, so that regions, boundaries and enclosed holes are common. Transparent black to opaque white is 510 apart. */
const PALETTE = [
  [0, 0, 0, 255],
  [10, 0, 0, 255],
  [200, 30, 60, 255],
  [255, 255, 255, 255],
  [0, 0, 0, 0],
  [255, 255, 255, 0],
];

const TOLERANCES = [0, 10, 37.5, 255, 300, 510, 1e9, Number.NaN];
const OPAQUE = [0, 0, 0, 255];
const WALL = [255, 255, 255, 255];

function expectSameFill(imageData: ImageData, seedX: number, seedY: number, sample: RgbaColor, tolerance: number) {
  const label = `${imageData.width}x${imageData.height} seed ${seedX},${seedY} tolerance ${tolerance}`;
  const actual = recordingReads(imageData);
  const expected = recordingReads(imageData);
  const got = createContiguousMask(actual.image, seedX, seedY, sample, tolerance);
  const want = referenceMask(expected.image, seedX, seedY, sample, tolerance);

  expect(actual.reads, label).toEqual(expected.reads);
  expect(actual.reads.length, label).toBeGreaterThanOrEqual(got.selectedPixelCount);
  expect(got, label).toEqual(want);
  expect(
    got.mask.every((value) => value === 0 || value === 1),
    label
  ).toBe(true);

  const size = imageData.width * imageData.height;
  const visits: number[] = [];
  const referenceVisits: number[] = [];
  const workspace = createContiguousFloodFillWorkspace(size);
  const referenceWorkspace = createContiguousFloodFillWorkspace(size);
  const count = visitContiguousMaskPixels(imageData, seedX, seedY, sample, tolerance, workspace, (i) => visits.push(i));
  const referenceCount = referenceVisit(imageData, seedX, seedY, sample, tolerance, referenceWorkspace, (i) =>
    referenceVisits.push(i)
  );
  expect(count, label).toBe(referenceCount);
  expect(visits, label).toEqual(referenceVisits);
  expect(workspace, label).toEqual(referenceWorkspace);
}

describe('createContiguousMask against the previous implementation', () => {
  it('matches on seeded random images and tolerances', () => {
    const widths = new Set<number>();
    for (let run = 0; run < 150; run++) {
      const random = makeRandom(run + 1);
      const width = 1 + random(13);
      const height = 1 + random(13);
      const colors = 2 + random(PALETTE.length - 1);
      const image = makeImage(width, height, () => PALETTE[random(colors)]!);
      widths.add(width);
      const seedX = random(width);
      const seedY = random(height);
      for (const tolerance of TOLERANCES) {
        expectSameFill(image, seedX, seedY, pixelAt(image, seedX, seedY), tolerance);
      }
    }
    expect(widths.size).toBe(13);
  });

  it('matches when the sample is not the seed pixel colour', () => {
    const image = makeImage(7, 5, (x) => (x === 0 ? OPAQUE : WALL));
    const white = { r: 255, g: 255, b: 255, a: 255 };
    for (const tolerance of TOLERANCES) expectSameFill(image, 0, 2, white, tolerance);
    expect(createContiguousMask(image, 0, 2, white, 0).mask.every((value) => value === 0)).toBe(true);
  });

  it.each([
    ['all filled', 17, 11, () => OPAQUE],
    ['serpentine', 15, 15, (x: number, y: number) => (y % 2 === 0 || x === (y % 4 === 1 ? 14 : 0) ? OPAQUE : WALL)],
    ['checkerboard', 12, 9, (x: number, y: number) => ((x + y) % 2 === 0 ? OPAQUE : WALL)],
    ['1xN', 1, 40, (_x: number, y: number) => (y === 25 ? WALL : OPAQUE)],
    ['Nx1', 40, 1, (x: number) => (x === 25 ? WALL : OPAQUE)],
    ['1x1', 1, 1, () => OPAQUE],
  ])('matches on a %s image from every seed', (_label, width, height, colorAt) => {
    const image = makeImage(width, height, colorAt);
    for (let seedY = 0; seedY < height; seedY++) {
      for (let seedX = 0; seedX < width; seedX++) {
        for (const tolerance of [0, 255, 1e9, Number.NaN]) {
          expectSameFill(image, seedX, seedY, pixelAt(image, seedX, seedY), tolerance);
        }
      }
    }
  });

  it('matches for a seed that is not a pixel of the image', () => {
    const image = makeImage(3, 3, () => OPAQUE);
    const sample = pixelAt(image, 0, 0);
    for (const [seedX, seedY] of [
      [-1, 0],
      [0, -1],
      [3, 0],
      [0, 3],
      [0.5, 0],
      [0, 1.5],
      [Number.NaN, 0],
      [0, Number.POSITIVE_INFINITY],
    ]) {
      expectSameFill(image, seedX!, seedY!, sample, 255);
    }
  });

  it('leaves a reused workspace as before across the generation rollover', () => {
    const random = makeRandom(99);
    const image = makeImage(9, 8, () => PALETTE[random(3)]!);
    const workspace = createContiguousFloodFillWorkspace(72);
    const referenceWorkspace = createContiguousFloodFillWorkspace(72);
    for (let fill = 0; fill < 600; fill++) {
      const seedX = random(9);
      const seedY = random(8);
      const sample = pixelAt(image, seedX, seedY);
      const visits: number[] = [];
      const referenceVisits: number[] = [];
      visitContiguousMaskPixels(image, seedX, seedY, sample, 10, workspace, (i) => visits.push(i));
      referenceVisit(image, seedX, seedY, sample, 10, referenceWorkspace, (i) => referenceVisits.push(i));
      expect(visits).toEqual(referenceVisits);
      expect(workspace).toEqual(referenceWorkspace);
    }
  });
});

describe('createContiguousMask allocations', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('allocates one byte plane, the returned mask, and one queue', () => {
    const image = makeImage(31, 23, () => OPAQUE);
    const byteArrays: Uint8Array[] = [];
    const queues: Int32Array[] = [];
    vi.stubGlobal(
      'Uint8Array',
      class extends Uint8Array {
        constructor(length: number) {
          super(length);
          byteArrays.push(this);
        }
      }
    );
    vi.stubGlobal(
      'Int32Array',
      class extends Int32Array {
        constructor(length: number) {
          super(length);
          queues.push(this);
        }
      }
    );

    const { mask } = createContiguousMask(image, 0, 0, pixelAt(image, 0, 0), 0);

    expect(byteArrays).toHaveLength(1);
    expect(byteArrays[0]).toBe(mask);
    expect(queues.map((queue) => queue.length)).toEqual([31 * 23]);
  });
});
