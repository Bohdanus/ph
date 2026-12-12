import type { Page } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  filterProcessorRuns,
  installFilterProcessorProbe,
  measureInputToPaintWhenGone,
} from '../filter-processor-probe';

/**
 * The filter processor probe, run against a FAKE page.
 *
 * `page.evaluate(fn, arg)` runs `fn(arg)` here, in Node, with `window`, `document`, `performance`
 * and `requestAnimationFrame` replaced by stand-ins the test controls: a clock that advances one
 * 16 ms frame per animation frame, a page that holds a selector until the test says it is gone, and
 * a registry (`/src/tools/toolProcessors.ts`, the module the probe imports inside the page) whose
 * `filter` entry is a plain object. A probe that wraps the wrong entry, drops an argument or a
 * result, counts twice, stamps the wrong event or measures to the wrong frame ends in a number or
 * an error the assertions below refuse.
 */

type Processor = (params: unknown) => (args: unknown) => unknown;

const app = vi.hoisted(() => ({
  registry: {} as { toolProcessors: Record<string, { imageProcessor: Processor } | undefined> },
}));

vi.mock('/src/tools/toolProcessors.ts', () => app.registry);

const FRAME_MS = 16;

type Listener = { type: string; handler: () => void; capture: unknown };

const world = {
  now: 0,
  frames: 0,
  listeners: [] as Listener[],
  present: new Set<string>(),
  window: {} as Record<string, unknown>,
};

function resetWorld() {
  world.now = 1000;
  world.frames = 0;
  world.listeners = [];
  world.present = new Set();
  world.window = {
    addEventListener: (type: string, handler: () => void, capture?: unknown) => {
      world.listeners.push({ type, handler, capture });
    },
  };
}

/** Fires the page's own listeners of `type`, as the browser does for a real event. */
function fire(type: string) {
  for (const listener of world.listeners.filter((entry) => entry.type === type)) listener.handler();
}

const fakePage = (): Page =>
  ({
    evaluate: async (fn: (arg: unknown) => unknown, arg?: unknown) => fn(arg),
  }) as unknown as Page;

function installWorld() {
  vi.stubGlobal('window', world.window);
  vi.stubGlobal('document', { querySelector: (selector: string) => (world.present.has(selector) ? {} : null) });
  vi.stubGlobal('performance', { now: () => world.now });
  vi.stubGlobal('requestAnimationFrame', (callback: (at: number) => void) => {
    world.frames += 1;
    setTimeout(() => {
      world.now += FRAME_MS;
      callback(world.now);
    }, 0);
    return world.frames;
  });
}

function registryWith(filter: Processor | undefined, others: Record<string, Processor> = {}) {
  app.registry.toolProcessors = {
    ...(filter ? { filter: { imageProcessor: filter } } : {}),
    ...Object.fromEntries(Object.entries(others).map(([name, imageProcessor]) => [name, { imageProcessor }])),
  };
}

const tick = (ms = 5) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

beforeEach(() => {
  resetWorld();
  installWorld();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('installFilterProcessorProbe and filterProcessorRuns', () => {
  it('counts every run of the filter processor, passes its arguments and result through, and wraps nothing else', async () => {
    const seen: unknown[] = [];
    const inner = vi.fn((args: unknown) => {
      seen.push(args);
      return { result: args };
    });
    const factory = vi.fn((params: unknown) => {
      seen.push(params);
      return inner;
    });
    const other: Processor = vi.fn(() => () => 'untouched');
    registryWith(factory, { invert: other });
    const originalFilter = app.registry.toolProcessors.filter!.imageProcessor;

    await installFilterProcessorProbe(fakePage());

    expect(app.registry.toolProcessors.filter!.imageProcessor, 'the filter entry is wrapped').not.toBe(originalFilter);
    expect(app.registry.toolProcessors.invert!.imageProcessor, 'no other entry is').toBe(other);
    expect(await filterProcessorRuns(fakePage()), 'nothing has run yet').toBe(0);

    // Building the processor is not a run; each call of the processor it returns is one.
    const run = app.registry.toolProcessors.filter!.imageProcessor({ size: 4 });
    expect(await filterProcessorRuns(fakePage()), 'building the processor does not count').toBe(0);
    expect(run('a')).toEqual({ result: 'a' });
    expect(run('b')).toEqual({ result: 'b' });
    expect(await filterProcessorRuns(fakePage())).toBe(2);
    expect(seen).toEqual([{ size: 4 }, 'a', 'b']);
    app.registry.toolProcessors.filter!.imageProcessor({ size: 5 })('c');
    expect(await filterProcessorRuns(fakePage()), 'a second processor counts into the same total').toBe(3);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('counts a run that throws, and lets the error through', async () => {
    registryWith(() => () => {
      throw new Error('processor failed');
    });
    await installFilterProcessorProbe(fakePage());

    expect(() => app.registry.toolProcessors.filter!.imageProcessor({})('x')).toThrow('processor failed');
    expect(await filterProcessorRuns(fakePage())).toBe(1);
  });

  it('refuses to be installed twice, which would count every run twice', async () => {
    registryWith(() => () => 1);
    await installFilterProcessorProbe(fakePage());

    await expect(installFilterProcessorProbe(fakePage())).rejects.toThrow('already installed');
  });

  it('refuses a registry with no filter processor, without leaving a probe behind', async () => {
    registryWith(undefined, { invert: () => () => 1 });

    await expect(installFilterProcessorProbe(fakePage())).rejects.toThrow('no filter processor');
    registryWith(() => () => 1);
    await expect(installFilterProcessorProbe(fakePage()), 'a later install is not "already installed"').rejects.toThrow(
      'already installed'
    );
  });

  it('reports a probe that was never installed', async () => {
    await expect(filterProcessorRuns(fakePage())).rejects.toThrow('not installed');
  });

  it('stamps the time of the last pointerdown and keydown, in the capture phase', async () => {
    registryWith(() => () => 1);
    await installFilterProcessorProbe(fakePage());
    const listeners = world.listeners.map(({ type, capture }) => ({ type, capture }));
    expect(listeners).toEqual([
      { type: 'pointerdown', capture: true },
      { type: 'keydown', capture: true },
    ]);

    // The stamp is read back through a measurement that finds its element already gone.
    world.now = 5000;
    fire('keydown');
    world.now = 7000;
    fire('pointerdown');
    world.present.add('#entry');
    const measured = measureInputToPaintWhenGone(fakePage(), '#entry', async () => {
      world.present.delete('#entry');
    });
    await expect(measured, 'the later stamp, the pointerdown, is the one measured from').resolves.toBe(3 * FRAME_MS);
  });
});

describe('measureInputToPaintWhenGone', () => {
  async function installed() {
    registryWith(() => () => 1);
    await installFilterProcessorProbe(fakePage());
  }

  it('measures from the last input to the second frame after the selector is gone', async () => {
    await installed();
    world.present.add('#entry');
    world.now = 2000;
    fire('pointerdown');

    // The element leaves after the third frame; the click itself takes no time here.
    let leaveAfter = 3;
    const originalFrame = globalThis.requestAnimationFrame;
    vi.stubGlobal('requestAnimationFrame', (callback: (at: number) => void) => {
      if (--leaveAfter === 0) world.present.delete('#entry');
      return originalFrame(callback);
    });
    const ms = await measureInputToPaintWhenGone(fakePage(), '#entry', async () => undefined);

    // Three frames while it is present (it is checked, then waited on), then the two after it left.
    expect(ms).toBe(world.now - 2000);
    expect(world.frames).toBe(5);
    expect(ms).toBe(5 * FRAME_MS);
  });

  it('starts waiting before the click runs, so the click is inside what it measures', async () => {
    await installed();
    world.present.add('#entry');
    const order: string[] = [];
    const originalPresent = world.present;
    const act = async () => {
      order.push(`act sees ${originalPresent.has('#entry') ? 'entry' : 'no entry'}`);
      order.push(`frames before act: ${world.frames}`);
      originalPresent.delete('#entry');
    };

    await measureInputToPaintWhenGone(fakePage(), '#entry', act);

    // The first frame has been requested by the time the click runs: the waiter was already polling.
    expect(order).toEqual(['act sees entry', 'frames before act: 1']);
  });

  it('rejects when the selector is not in the page to begin with, because nothing could then be measured', async () => {
    await installed();

    await expect(measureInputToPaintWhenGone(fakePage(), '#entry', async () => undefined)).rejects.toThrow(
      '#entry is not in the page to begin with'
    );
  });

  it('rejects when the selector never leaves, after the 120 s deadline', async () => {
    await installed();
    world.present.add('#entry');
    vi.stubGlobal('requestAnimationFrame', (callback: (at: number) => void) => {
      world.now += 30_000;
      setTimeout(() => callback(world.now), 0);
      return 1;
    });

    await expect(measureInputToPaintWhenGone(fakePage(), '#entry', async () => undefined)).rejects.toThrow(
      '#entry never left the page'
    );
  });

  it('reports a probe that was never installed', async () => {
    await expect(measureInputToPaintWhenGone(fakePage(), '#entry', async () => undefined)).rejects.toThrow(
      'not installed'
    );
  });

  it('rethrows the click’s own error, and an unobserved waiter does not become an unhandled rejection', async () => {
    await installed();
    world.present.add('#entry');
    const failure = new Error('the click failed');

    await expect(
      measureInputToPaintWhenGone(fakePage(), '#entry', async () => {
        throw failure;
      })
    ).rejects.toBe(failure);

    // The waiter is still looping in the page; letting it reach its deadline rejects it, and nobody
    // is awaiting it. Vitest fails the run on an unhandled rejection, so reaching the end is the check.
    vi.stubGlobal('requestAnimationFrame', (callback: (at: number) => void) => {
      world.now += 200_000;
      setTimeout(() => callback(world.now), 0);
      return 1;
    });
    await tick(50);
  });
});
