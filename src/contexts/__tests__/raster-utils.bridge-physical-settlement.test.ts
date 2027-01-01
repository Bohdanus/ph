/**
 * PEWORK-2186: `imageDataToImage` draws decoded pixels on a private canvas and then starts a native image load. When
 * that canvas does not take its reset, it is owed to the page and no load starts until a retry gives it back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { imageDataToImage } from '../raster-utils.ts';

type Reset = 'takes' | 'throws' | 'ignored' | 'width ignored' | 'height ignored';
type Step = 'succeeds' | 'no context' | 'write throws' | 'encode throws' | 'sizing throws';

const primary = new Error('the codec step failed');
let sourcesStarted: string[] = [];
let reset: Reset = 'takes';

class BridgeCanvas {
  #size = { width: 300, height: 150 };
  #step: Step;
  /** The largest backing this canvas held, to show the allocation happened. */
  allocated = { width: 0, height: 0 };
  resetsTried = 0;
  constructor(step: Step) {
    this.#step = step;
  }
  #set(side: 'width' | 'height', value: number) {
    if (value === 0) {
      this.resetsTried += 1;
      if (reset === 'throws') throw new Error('reset refused');
      if (reset === 'ignored' || reset === `${side} ignored`) return;
    } else if (this.#step === 'sizing throws' && side === 'height') {
      throw primary;
    }
    this.#size[side] = value;
    this.allocated[side] = Math.max(this.allocated[side], value);
  }
  get width() {
    return this.#size.width;
  }
  set width(value: number) {
    this.#set('width', value);
  }
  get height() {
    return this.#size.height;
  }
  set height(value: number) {
    this.#set('height', value);
  }
  getContext() {
    if (this.#step === 'no context') return null;
    const write = () => {
      if (this.#step === 'write throws') throw primary;
    };
    return { putImageData: write, createImageData: () => ({ data: new Uint8ClampedArray(48) }) };
  }
  toDataURL() {
    if (this.#step === 'encode throws') throw primary;
    return 'data:image/png;base64,AA==';
  }
}

class LoadingImage {
  onload: (() => void) | null = null;
  set src(value: string) {
    sourcesStarted.push(value);
    queueMicrotask(() => this.onload?.());
  }
}

const decoded = () => ({ data: new Uint8ClampedArray(48).fill(200), width: 4, height: 3 });

async function bridge(step: Step) {
  const scratch = new BridgeCanvas(step);
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) =>
    tag === 'canvas' ? (scratch as unknown as HTMLCanvasElement) : create(tag)) as typeof document.createElement);
  const borrowed = decoded();
  // The drawing steps throw straight out of the call today, so the call itself is made inside the promise.
  const failure = await Promise.resolve()
    .then(() => imageDataToImage(borrowed, 'load failed'))
    .then(
      () => null,
      (error: unknown) => error
    );
  expect(borrowed.data).toEqual(decoded().data);
  return { scratch, failure };
}

const nextHeavyIsAdmitted = () => {
  const release = pageView().holdHeavy('next open');
  release?.();
  return release !== null;
};

const STEPS: readonly Step[] = ['succeeds', 'no context', 'write throws', 'encode throws', 'sizing throws'];
const FAULTS: readonly Reset[] = ['throws', 'ignored', 'width ignored', 'height ignored'];

const assertPrimary = (step: Step, failure: unknown) => {
  if (step === 'succeeds') return;
  if (step === 'no context') expect(failure).toEqual(new Error('Unable to create a canvas for image decoding'));
  else expect(failure).toBe(primary);
};

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  sourcesStarted = [];
  reset = 'takes';
  vi.stubGlobal('Image', LoadingImage);
});

afterEach(() => {
  reset = 'takes';
  // The page keeps an owed canvas across its test reset: settle it here so it cannot reach the next case.
  pageView().retryUnsettledMemory();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOpenPhysicalScopeForTests();
});

describe('a bridge canvas that takes its reset', () => {
  it.each(STEPS)('is given back and owes nothing when the step "%s"', async (step) => {
    const { scratch, failure } = await bridge(step);
    assertPrimary(step, failure);
    if (step === 'succeeds') expect(failure).toBeNull();
    expect([scratch.width, scratch.height]).toEqual([0, 0]);
    expect(sourcesStarted).toHaveLength(step === 'succeeds' ? 1 : 0);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(nextHeavyIsAdmitted()).toBe(true);
  });
});

describe.each(FAULTS)('a bridge canvas whose reset "%s"', (fault) => {
  it.each(STEPS)('keeps an allocated side and the first error when the step "%s"', async (step) => {
    reset = fault;
    const { scratch, failure } = await bridge(step);
    assertPrimary(step, failure);
    expect(scratch.resetsTried).toBeGreaterThan(0);
    expect(scratch.allocated.width).toBe(4);
    expect(scratch.width + scratch.height).toBeGreaterThan(0);
  });

  it.each(STEPS)('is owed to the page, starts no load and settles later when the step "%s"', async (step) => {
    reset = fault;
    const { scratch } = await bridge(step);
    const whileStuck = {
      loads: sourcesStarted.length,
      owed: pageView().hasUnsettledMemory(),
      admitted: nextHeavyIsAdmitted(),
    };
    reset = 'takes';
    const afterwards = { admitted: nextHeavyIsAdmitted(), size: [scratch.width, scratch.height] };
    expect({ whileStuck, afterwards }).toEqual({
      whileStuck: { loads: 0, owed: true, admitted: false },
      afterwards: { admitted: true, size: [0, 0] },
    });
  });
});
