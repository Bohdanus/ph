/**
 * A seeded differential for the pixel canvas fixture's `fillRect` and `clearRect` against an independent model of the
 * canvas 2D rule, over whole-pixel rectangles under translate, axis scale, mirror and quarter turns.
 *
 * The model below shares no code with the fixture. It tracks the transform as a plain matrix, turns a rectangle into
 * its four device corners, and covers the pixels between the smallest and largest corner. A scenario is only built from
 * rectangles whose device corners are whole pixels (or that cover nothing), so the model never has to decide what an
 * antialiased edge looks like: where the fixture has no partial coverage, this file says nothing.
 *
 * Set PIXEL_RECT_MODEL_SEEDS to run more seeds (the default keeps the file in the low tens of milliseconds).
 */
import { describe, expect, it } from 'vitest';

import { PixelContext } from './pixelCanvas.ts';

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

const random = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const compose = (o: Matrix, i: Matrix): Matrix => [
  o[0] * i[0] + o[2] * i[1],
  o[1] * i[0] + o[3] * i[1],
  o[0] * i[2] + o[2] * i[3],
  o[1] * i[2] + o[3] * i[3],
  o[0] * i[4] + o[2] * i[5] + o[4],
  o[1] * i[4] + o[3] * i[5] + o[5],
];

type Op =
  | readonly ['save' | 'restore' | 'reset']
  | readonly ['translate' | 'scale', number, number]
  | readonly ['rotate', number]
  | readonly ['setTransform' | 'transform', number, number, number, number, number, number]
  | readonly ['fillStyle', number, number, number, number]
  | readonly ['globalAlpha', number]
  | readonly ['fill' | 'clear', number, number, number, number];

type Scenario = { width: number; height: number; start: Uint8ClampedArray; ops: Op[] };

type Saved = { matrix: Matrix; colour: [number, number, number, number]; alpha: number };

/** The model: a matrix, a save stack, and a straight-RGBA buffer. */
class Model {
  pixels: Uint8ClampedArray;
  matrix: Matrix = IDENTITY;
  colour: [number, number, number, number] = [0, 0, 0, 1];
  alpha = 1;
  private readonly saved: Saved[] = [];
  private readonly width: number;
  private readonly height: number;

  constructor(width: number, height: number, start: Uint8ClampedArray) {
    this.width = width;
    this.height = height;
    this.pixels = start.slice();
  }

  apply(op: Op): void {
    switch (op[0]) {
      case 'save':
        this.saved.push({ matrix: this.matrix, colour: [...this.colour], alpha: this.alpha });
        return;
      case 'restore': {
        const top = this.saved.pop();
        if (top) ({ matrix: this.matrix, colour: this.colour, alpha: this.alpha } = top);
        return;
      }
      case 'reset':
        this.matrix = IDENTITY;
        return;
      case 'translate':
        this.matrix = compose(this.matrix, [1, 0, 0, 1, op[1], op[2]]);
        return;
      case 'scale':
        this.matrix = compose(this.matrix, [op[1], 0, 0, op[2], 0, 0]);
        return;
      case 'rotate':
        this.matrix = compose(this.matrix, [Math.cos(op[1]), Math.sin(op[1]), -Math.sin(op[1]), Math.cos(op[1]), 0, 0]);
        return;
      case 'setTransform':
        this.matrix = [op[1], op[2], op[3], op[4], op[5], op[6]];
        return;
      case 'transform':
        this.matrix = compose(this.matrix, [op[1], op[2], op[3], op[4], op[5], op[6]]);
        return;
      case 'fillStyle':
        this.colour = [op[1], op[2], op[3], op[4]];
        return;
      case 'globalAlpha':
        this.alpha = op[1];
        return;
      case 'fill':
      case 'clear':
        this.paint(op[0] === 'fill', op[1], op[2], op[3], op[4]);
    }
  }

  /** The device pixel box of a rectangle, or null when it covers nothing. Only whole-pixel boxes are asked for. */
  box(x: number, y: number, w: number, h: number): { left: number; right: number; top: number; bottom: number } | null {
    if (![x, y, w, h].every(Number.isFinite) || w === 0 || h === 0) return null;
    const [a, b, c, d, e, f] = this.matrix;
    if (a * d - b * c === 0) return null;
    const corners = [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ].map(([px, py]) => [a * px + c * py + e, b * px + d * py + f]);
    const xs = corners.map((corner) => corner[0]);
    const ys = corners.map((corner) => corner[1]);
    const edges = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    if (edges.some((edge) => Math.abs(edge - Math.round(edge)) > 1e-6)) throw new Error('not a whole-pixel rectangle');
    const [left, right, top, bottom] = edges.map((edge) => Math.round(edge));
    return { left, right, top, bottom };
  }

  isWhole(x: number, y: number, w: number, h: number): boolean {
    try {
      this.box(x, y, w, h);
      return true;
    } catch {
      return false;
    }
  }

  private paint(fill: boolean, x: number, y: number, w: number, h: number): void {
    const box = this.box(x, y, w, h);
    if (!box) return;
    const sourceAlpha = (Math.round(this.colour[3] * 255) / 255) * this.alpha;
    for (let row = Math.max(0, box.top); row < Math.min(this.height, box.bottom); row += 1) {
      for (let column = Math.max(0, box.left); column < Math.min(this.width, box.right); column += 1) {
        const at = (row * this.width + column) * 4;
        if (!fill) {
          this.pixels.fill(0, at, at + 4);
          continue;
        }
        const below = this.pixels[at + 3] / 255;
        const out = sourceAlpha + below * (1 - sourceAlpha);
        if (sourceAlpha <= 0) continue;
        for (let k = 0; k < 3; k += 1) {
          this.pixels[at + k] = (this.colour[k] * sourceAlpha + this.pixels[at + k] * below * (1 - sourceAlpha)) / out;
        }
        this.pixels[at + 3] = out * 255;
      }
    }
  }
}

const pick = <T>(next: () => number, values: readonly T[]): T => values[Math.floor(next() * values.length)];

const scenario = (seed: number): Scenario => {
  const next = random(seed);
  const width = pick(next, [4, 5, 8, 13]);
  const height = pick(next, [3, 6, 7, 9]);
  const start = new Uint8ClampedArray(width * height * 4);
  const mode = pick(next, ['blank', 'opaque', 'mixed']);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (mode === 'opaque') start.set([200, 100, 50, 255], pixel * 4);
    if (mode === 'mixed') {
      const alpha = pick(next, [0, 255, 128, 64]);
      if (alpha)
        start.set([Math.floor(next() * 256), Math.floor(next() * 256), Math.floor(next() * 256), alpha], pixel * 4);
    }
  }

  const offsets = [-6, -3, -2, -1, 0, 1, 2, 3, 4, 5, 7, 10];
  const scales = [-2, -1, 1, 1, 2, 3, 0.5, -0.5, 0];
  const widths = [-8, -4, -3, -1, 0, 1, 2, 3, 4, 6, 10, 20];
  const heights = [-6, -3, -2, -1, 0, 1, 2, 3, 5, 9];
  const preview = new Model(width, height, start);
  const ops: Op[] = [];
  for (let attempt = 0; ops.length < 14 && attempt < 600; attempt += 1) {
    const roll = next();
    let op: Op;
    if (roll < 0.08) op = ['save'];
    else if (roll < 0.15) op = ['restore'];
    else if (roll < 0.18) op = ['reset'];
    else if (roll < 0.28) op = ['translate', pick(next, offsets), pick(next, offsets)];
    else if (roll < 0.36) op = ['scale', pick(next, scales), pick(next, scales)];
    else if (roll < 0.44) op = ['rotate', (Math.PI / 2) * pick(next, [1, 2, 3, -1])];
    else if (roll < 0.5)
      op = ['setTransform', pick(next, scales), 0, 0, pick(next, scales), pick(next, offsets), pick(next, offsets)];
    else if (roll < 0.55) {
      op = [
        'setTransform',
        0,
        pick(next, [-1, 1, 2, -2]),
        pick(next, [-1, 1, 2, -2]),
        0,
        pick(next, offsets),
        pick(next, offsets),
      ];
    } else if (roll < 0.6)
      op = [
        'transform',
        pick(next, [1, -1, 2]),
        0,
        0,
        pick(next, [1, -1, 2]),
        pick(next, offsets),
        pick(next, offsets),
      ];
    else if (roll < 0.65)
      op = [
        'fillStyle',
        Math.floor(next() * 256),
        Math.floor(next() * 256),
        Math.floor(next() * 256),
        pick(next, [0, 0.25, 0.5, 1, 1, 1]),
      ];
    else if (roll < 0.68) op = ['globalAlpha', pick(next, [0, 0.25, 0.5, 1, 1])];
    else if (roll < 0.72) op = ['setTransform', 1, 0, 0, 0, pick(next, offsets), pick(next, offsets)];
    else {
      const nonNumber = next() < 0.06 ? pick(next, [Number.NaN, Infinity, -Infinity]) : null;
      const rect = [pick(next, offsets), pick(next, offsets), pick(next, widths), pick(next, heights)];
      if (nonNumber !== null) rect[Math.floor(next() * 4)] = nonNumber;
      // A rectangle whose device edges fall inside a pixel has no single right answer: leave it out.
      // (A half scale can leave a rectangle half a pixel off the grid, which is why this is asked per rectangle.)
      if (!preview.isWhole(rect[0], rect[1], rect[2], rect[3])) continue;
      op = [next() < 0.5 ? 'fill' : 'clear', rect[0], rect[1], rect[2], rect[3]];
    }
    preview.apply(op);
    ops.push(op);
  }
  return { width, height, start, ops };
};

const play = (target: PixelContext, op: Op): void => {
  switch (op[0]) {
    case 'save':
      return target.save();
    case 'restore':
      return target.restore();
    case 'reset':
      return target.resetTransform();
    case 'translate':
      return target.translate(op[1], op[2]);
    case 'scale':
      return target.scale(op[1], op[2]);
    case 'rotate':
      return target.rotate(op[1]);
    case 'setTransform':
      return target.setTransform(op[1], op[2], op[3], op[4], op[5], op[6]);
    case 'transform':
      return target.transform(op[1], op[2], op[3], op[4], op[5], op[6]);
    case 'fillStyle':
      target.fillStyle = `rgba(${op[1]}, ${op[2]}, ${op[3]}, ${op[4]})`;
      return;
    case 'globalAlpha':
      target.globalAlpha = op[1];
      return;
    case 'fill':
      return target.fillRect(op[1], op[2], op[3], op[4]);
    case 'clear':
      return target.clearRect(op[1], op[2], op[3], op[4]);
  }
};

const SEEDS = Number(process.env.PIXEL_RECT_MODEL_SEEDS ?? 2000);

/** The largest per-byte difference: a partly transparent blend may round a byte the other way, nothing else may differ. */
const worst = (actual: Uint8ClampedArray, expected: Uint8ClampedArray): number =>
  actual.reduce((most, value, index) => Math.max(most, Math.abs(value - expected[index])), 0);

describe('pixel canvas fixture: fillRect and clearRect against an independent model of the canvas rule', () => {
  it(`agrees with the model after every paint, over ${SEEDS} seeded scenarios`, () => {
    let paints = 0;
    const disagreements: string[] = [];
    for (let seed = 1; seed <= SEEDS && disagreements.length === 0; seed += 1) {
      const { width, height, start, ops } = scenario(seed * 7919);
      const target = new PixelContext(width, height);
      target.pixels.set(start);
      const model = new Model(width, height, start);
      for (const [index, op] of ops.entries()) {
        play(target, op);
        model.apply(op);
        if (op[0] !== 'fill' && op[0] !== 'clear') continue;
        paints += 1;
        const gap = worst(target.pixels, model.pixels);
        if (gap > 1) {
          const history = ops
            .slice(0, index + 1)
            .map((step) => step.join(' '))
            .join(' | ');
          disagreements.push(`seed ${seed * 7919} on ${width} x ${height}: ${gap} apart after ${history}`);
          break;
        }
      }
    }
    expect(disagreements).toEqual([]);
    // A scenario list that painted nothing would pass vacuously.
    expect(paints).toBeGreaterThan(SEEDS * 3);
  });

  it('clears exactly the pixels an opaque fill of the same rectangle paints, under any matrix', () => {
    const next = random(20261226);
    const entries = [1, 2, -1, 0.5, 0, 0.3, 1.7];
    const side = [0, 0, 1, -1, 0.5, 0.2];
    const offsets = [-2, 0, 0.5, 3, 4.25];
    let compared = 0;
    const disagreements: string[] = [];
    for (let round = 0; round < Math.max(500, SEEDS * 4); round += 1) {
      const matrix = [
        pick(next, entries),
        pick(next, side),
        pick(next, side),
        pick(next, entries),
        pick(next, offsets),
        pick(next, offsets),
      ] as const;
      const rect = [
        pick(next, [-2, -0.5, 0, 0.5, 1, 2.25]),
        pick(next, [-2, -0.5, 0, 0.5, 1, 1.75]),
        pick(next, [-3, -1, 0, 0.5, 2, 3.5]),
        pick(next, [-3, -1, 0, 0.5, 2, 2.5]),
      ] as const;
      const filled = new PixelContext(7, 6);
      filled.fillStyle = '#ffffff';
      filled.setTransform(...matrix);
      filled.fillRect(...rect);
      const cleared = new PixelContext(7, 6);
      cleared.pixels.fill(255);
      cleared.setTransform(...matrix);
      cleared.clearRect(...rect);
      for (let at = 3; at < filled.pixels.length; at += 4) {
        if ((filled.pixels[at] === 255) === (cleared.pixels[at] === 255))
          disagreements.push(`matrix ${matrix} rect ${rect} pixel ${(at - 3) / 4}`);
        compared += filled.pixels[at] === 255 ? 1 : 0;
      }
    }
    expect(disagreements).toEqual([]);
    expect(compared).toBeGreaterThan(0);
  });
});
