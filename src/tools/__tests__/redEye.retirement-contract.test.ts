import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { redEye, type RedEyeToolArgs } from '../redEye.ts';

type Axis = 'width' | 'height';
type Reset = 'normal' | 'ignore' | 'throw-before' | 'throw-after';
type Exit = 'neutral' | 'changed' | 'context' | 'draw' | 'read' | 'write' | 'oversized';

const modes = [
  { name: 'normal', width: 'normal', height: 'normal' },
  { name: 'ignore width', width: 'ignore', height: 'normal' },
  { name: 'ignore height', width: 'normal', height: 'ignore' },
  { name: 'ignore both', width: 'ignore', height: 'ignore' },
  { name: 'throw before width', width: 'throw-before', height: 'normal' },
  { name: 'throw before height', width: 'normal', height: 'throw-before' },
  { name: 'throw after width', width: 'throw-after', height: 'normal' },
  { name: 'throw after height', width: 'normal', height: 'throw-after' },
] as const satisfies readonly { name: string; width: Reset; height: Reset }[];
const exits = ['neutral', 'context', 'draw', 'read', 'write', 'oversized'] as const;
const args: RedEyeToolArgs = {
  toolName: 'red-eye',
  point: { x: 1, y: 1 },
  pupilSize: 50,
  darkenAmount: 50,
  algorithm: 2,
};

const repairs: Array<() => void> = [];

afterEach(() => {
  // The intended-failure cases can leave a receipt behind once the runtime is
  // corrected. Repair the exact native port before draining; never clear debt.
  for (const repair of repairs.splice(0)) repair();
  pageView().retryUnsettledMemory();
  vi.unstubAllGlobals();
});

function fixture(exit: Exit, mode: (typeof modes)[number] = modes[0]) {
  const size = exit === 'oversized' ? { width: 5000, height: 5000 } : { width: 4, height: 3 };
  const invocation = exit === 'oversized' ? { ...args, point: { x: 2500, y: 2500 }, pupilSize: 100 } : args;
  const primary = new Error(exit);
  const source = { ...size, close: vi.fn() };
  const bitmap = source as unknown as ImageBitmap;
  const writes: Uint8ClampedArray[] = [];
  const attempts: Axis[] = [];
  const debtAtReset: boolean[] = [];
  let repaired = false;
  repairs.push(() => {
    repaired = true;
  });
  const fail = () => {
    throw primary;
  };
  const read = (x: number, y: number, width: number, height: number) => {
    if (exit === 'read') return fail();
    const data = new Uint8ClampedArray(width * height * 4);
    if (exit === 'oversized') {
      for (let i = 0; i < data.length; i += 4) data.set([200, 80, 40, 255], i);
    } else {
      const center = ((1 - y) * width + 1 - x) * 4;
      data.set(exit === 'neutral' ? [80, 70, 65, 255] : [200, 80, 40, 255], center);
    }
    return { width, height, data };
  };

  class Canvas {
    private dimensions: Record<Axis, number>;

    constructor(width: number, height: number) {
      this.dimensions = { width, height };
      made.push(this);
    }

    get width() {
      return this.dimensions.width;
    }

    set width(value: number) {
      this.resize('width', value);
    }

    get height() {
      return this.dimensions.height;
    }

    set height(value: number) {
      this.resize('height', value);
    }

    private resize(axis: Axis, value: number) {
      if (value !== 0) {
        this.dimensions[axis] = value;
        return;
      }
      attempts.push(axis);
      debtAtReset.push(pageView().hasUnsettledMemory());
      const behavior = repaired ? 'normal' : mode[axis];
      if (behavior === 'throw-before') throw new Error('reset before effect');
      if (behavior === 'ignore') return;
      this.dimensions[axis] = value;
      if (behavior === 'throw-after') throw new Error('reset after effect');
    }

    getContext() {
      if (exit === 'context') return null;
      return {
        drawImage: exit === 'draw' ? fail : vi.fn(),
        getImageData: read,
        putImageData: (image: ImageData) => {
          if (exit === 'write') return fail();
          writes.push(image.data.slice());
        },
      };
    }
  }
  const made: Canvas[] = [];
  vi.stubGlobal('OffscreenCanvas', Canvas);
  const run = (overrides: Partial<RedEyeToolArgs> = {}) =>
    redEye({ size, bitmap })({ ...invocation, ...overrides });
  return {
    run,
    source,
    size,
    bitmap,
    made,
    attempts,
    debtAtReset,
    writes,
    primary,
    repair: () => {
      repaired = true;
    },
  };
}

function invokeAndCheckPrimary(port: ReturnType<typeof fixture>, exit: Exit) {
  if (exit === 'neutral') {
    expect(port.run()[0]).toBe(port.bitmap);
  } else if (exit === 'context') {
    expect(() => port.run()).toThrow('Red Eye could not create a 2D canvas context');
  } else if (exit === 'oversized') {
    expect(() => port.run()).toThrow('Red Eye region exceeds 50000 pixels');
  } else {
    let caught: unknown;
    try {
      port.run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(port.primary);
  }
  expect(port.made).toHaveLength(1);
  expect(port.source).toMatchObject(port.size);
  expect(port.source.close).not.toHaveBeenCalled();
  expect(port.writes).toHaveLength(0);
  expect(port.attempts).toEqual(['width', 'height']);
}

describe('Red Eye private processor backing (PEWORK-2391)', () => {
  it('does not allocate for an absent or outside click', () => {
    const port = fixture('neutral');
    expect(port.run({ point: null })[0]).toBe(port.bitmap);
    expect(port.run({ point: { x: 4, y: 1 } })[0]).toBe(port.bitmap);
    expect(port.made).toHaveLength(0);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  for (const algorithm of [undefined, 2] as const) {
    it(`returns the intact corrected output for algorithm ${algorithm ?? 'legacy'}`, () => {
      const port = fixture('changed', modes[3]);
      expect(port.run({ algorithm })[0]).toBe(port.made[0]);
      expect(port.made).toHaveLength(1);
      expect(port.made[0]).toMatchObject(port.size);
      expect(port.attempts).toEqual([]);
      expect(port.writes).toHaveLength(1);
      expect([...port.writes[0].slice(20, 24)]).toEqual(
        algorithm === 2 ? [40, 40, 20, 255] : [80, 40, 20, 255]
      );
      expect(port.source).toMatchObject(port.size);
      expect(port.source.close).not.toHaveBeenCalled();
      expect(pageView().hasUnsettledMemory()).toBe(false);
    });
  }

  for (const exit of exits) {
    for (const mode of modes) {
      it(`${exit}: preserves the primary outcome and attempts both axes (${mode.name})`, () => {
        expect(pageView().hasUnsettledMemory()).toBe(false);
        const port = fixture(exit, mode);
        invokeAndCheckPrimary(port, exit);
        if (mode.width === 'normal' || mode.width === 'throw-after') expect(port.made[0].width).toBe(0);
        if (mode.height === 'normal' || mode.height === 'throw-after') expect(port.made[0].height).toBe(0);
        if (mode.width === 'normal' && mode.height === 'normal') {
          expect(pageView().hasUnsettledMemory()).toBe(false);
        }
      });

      if (
        mode.width !== 'ignore' &&
        mode.height !== 'ignore' &&
        mode.width !== 'throw-before' &&
        mode.height !== 'throw-before'
      )
        continue;

      // The runtime migration must turn these known failures into ordinary
      // passing tests. The matching ordinary case checks the actual exit and
      // both setter attempts independently of the expected-failure marker.
      it.fails(`${exit}: retains exact unsettled backing until retry (${mode.name})`, () => {
        const port = fixture(exit, mode);
        invokeAndCheckPrimary(port, exit);
        const canvas = port.made[0];
        const page = pageView();
        expect(page.hasUnsettledMemory()).toBe(true);
        expect(port.debtAtReset).toEqual([true, true]);
        const refused = page.holdHeavy('independent producer');
        refused?.();
        expect(refused).toBeNull();
        port.repair();
        expect(page.retryUnsettledMemory()).toBe(false);
        expect(canvas).toMatchObject({ width: 0, height: 0 });
        const settledAttempts = [...port.attempts];
        expect(page.retryUnsettledMemory()).toBe(false);
        expect(port.attempts).toEqual(settledAttempts);
        expect(port.made).toHaveLength(1);
        expect(port.source).toMatchObject(port.size);
        expect(port.source.close).not.toHaveBeenCalled();
        const fresh = page.holdHeavy('fresh producer');
        try {
          expect(fresh).not.toBeNull();
        } finally {
          fresh?.();
        }
      });
    }
  }
});
