import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page, TestInfo } from '@playwright/test';
import { drawLineFromDocument, loadImageData, readWorkspaceDocumentSize } from '../canvas-helpers';
import { expectNoDiscardPrompt } from '../discard-prompt';
import { waitForCommittedAnts } from '../selection-ants';
import {
  A_POINT,
  BLUE,
  B_POINT,
  CYAN,
  MOD,
  RED,
  SIZE,
  SPLIT_FIXTURE,
  YELLOW,
  addInvert,
  apply,
  buildTwoLayers,
  cancel,
  entries,
  expectLayers,
  historyRows,
  layerIds,
  layerRow,
  layerRows,
  openFilterGallery,
  openSplitImage,
  previewInvertOnA,
  readPoints,
  selectLayer,
  settledHistoryCount,
  twoLayers,
  type Rgb,
} from '../filter-gallery-layers';

/**
 * The page helpers of the Filter Gallery draft specs, run against a FAKE app.
 *
 * - `expect` from the fixture module is replaced by a small stand-in with the same call shapes the
 *   helpers use (`expect(locator).toHaveCount`, `.toBeVisible`, `expect.poll(...).toBe/.toEqual`),
 *   so a poll retries instantly instead of sleeping and records the options it was given.
 * - The mouse-driven and polling helpers they call (`drawLineFromDocument`, `waitForCommittedAnts`,
 *   `expectNoDiscardPrompt`, `readWorkspaceDocumentSize`) are mocked; each has its own unit test.
 *   `getWorkspaceCanvas` and `loadImageData` are the real ones, so `readPoints` decodes a real PNG.
 * - The fake page models just enough of the app: layers with colours at the two points, an active
 *   layer, a marquee, Ctrl+J / Ctrl+D / Ctrl+I, History rows, and a gallery draft that previews an
 *   Invert on the active layer. A helper that does the right steps in the wrong order, on the wrong
 *   layer, or with the wrong key, ends in a colour the helper itself then refuses.
 */

const holder = vi.hoisted(() => ({
  log: [] as unknown[][],
  polls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../fixtures/extended-test', async () => {
  const { expect: real } = await import('vitest');
  type CountingLocator = { name: string; count(): Promise<number> };
  const isLocator = (subject: unknown): subject is CountingLocator =>
    typeof subject === 'object' && subject !== null && 'name' in subject && 'count' in subject;
  const retry = (check: (actual: unknown, expected: unknown) => void, read: () => Promise<unknown>) => {
    return async (expected: unknown) => {
      let last: unknown;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          check(await read(), expected);
          return;
        } catch (error) {
          last = error;
        }
      }
      throw last;
    };
  };
  const fakeExpect = Object.assign(
    (subject: unknown) => {
      if (!isLocator(subject)) return real(subject);
      return {
        toHaveCount: async (expected: number) => {
          holder.log.push(['toHaveCount', subject.name, expected]);
          real(await subject.count(), `count of ${subject.name}`).toBe(expected);
        },
        toBeVisible: async () => {
          holder.log.push(['toBeVisible', subject.name]);
        },
      };
    },
    {
      poll: (read: () => Promise<unknown>, options: Record<string, unknown>) => {
        holder.polls.push(options ?? {});
        return {
          toBe: retry((actual, expected) => real(actual).toBe(expected), read),
          toEqual: retry((actual, expected) => real(actual).toEqual(expected), read),
        };
      },
    }
  );
  return { expect: fakeExpect };
});

vi.mock('../canvas-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../canvas-helpers')>()),
  drawLineFromDocument: vi.fn(),
  readWorkspaceDocumentSize: vi.fn(),
}));
vi.mock('../discard-prompt', () => ({ expectNoDiscardPrompt: vi.fn() }));
vi.mock('../selection-ants', () => ({ waitForCommittedAnts: vi.fn() }));

// ---------------------------------------------------------------------------------------------
// The fake app.

type Layer = { id: string; a?: Rgb; b?: Rgb };

const invertRgb = (colour: Rgb): Rgb => [255 - colour[0], 255 - colour[1], 255 - colour[2]];

/** A 64x64 PNG at `ratio`x: left half the `a` colour, right half the `b` colour. */
async function splitPng(a: Rgb, b: Rgb, ratio: number): Promise<Buffer> {
  const width = SIZE.width * ratio;
  const height = SIZE.height * ratio;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(x < width / 2 ? a : b, (y * width + x) * 3);
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

type FakeAppOptions = {
  ratio?: number;
  /** The id the n-th created layer gets; the Background is always `layer-1`. */
  layerId?: (n: number) => string;
  /** Ctrl+J does nothing when false. */
  copyAddsLayer?: boolean;
  /** What the workspace canvas reports as its bounding box. */
  box?: { x: number; y: number; width: number; height: number } | null;
};

type FakeLocator = {
  name: string;
  count(): Promise<number>;
  click(): Promise<void>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  getByTestId(child: string): FakeLocator;
  evaluateAll(callback: (nodes: unknown[]) => unknown): Promise<unknown>;
  evaluate(callback: (node: unknown) => unknown): Promise<unknown>;
};

function createFakeApp(options: FakeAppOptions = {}) {
  const ratio = options.ratio ?? 1;
  const layerId = options.layerId ?? ((n: number) => `layer-${n}`);
  const box = options.box === undefined ? { x: 10, y: 20, width: 640, height: 640 } : options.box;
  const state = {
    layers: [] as Layer[],
    active: '',
    loaded: false,
    marquee: null as null | 'a' | 'b',
    history: 0,
    draftEntries: 0,
    nextId: 1,
    files: [] as string[],
    /** One log for the fake page, the mocked helpers and the fake `expect`, so order is real order. */
    log: holder.log,
  };

  const composite = () => {
    const pick = (key: 'a' | 'b'): Rgb => {
      let colour: Rgb | undefined;
      for (const layer of state.layers) {
        let own = layer[key];
        if (own && state.draftEntries > 0 && layer.id === state.active) own = invertRgb(own);
        if (own) colour = own;
      }
      return colour ?? [0, 0, 0];
    };
    return { a: pick('a'), b: pick('b') };
  };

  const press = (key: string) => {
    state.log.push(['press', key]);
    const active = state.layers.find((layer) => layer.id === state.active);
    if (key === `${MOD}+j` && state.marquee && active && options.copyAddsLayer !== false) {
      const colour = active[state.marquee];
      const copy: Layer = { id: layerId(++state.nextId), [state.marquee]: colour };
      state.layers.push(copy);
      state.active = copy.id;
      state.history++;
    } else if (key === `${MOD}+d`) {
      state.marquee = null;
    } else if (key === `${MOD}+i` && active) {
      if (active.a) active.a = invertRgb(active.a);
      if (active.b) active.b = invertRgb(active.b);
      state.history++;
    }
  };

  const count = (name: string): number => {
    if (name === 'testid=layer-row') return state.layers.length;
    if (name === 'role=listitem[name=Click to go back to this state]') return state.history;
    if (name === 'testid=filter-gallery-entry') return state.draftEntries;
    return 0;
  };

  const locator = (name: string): FakeLocator => ({
    name,
    count: async () => count(name),
    click: async () => {
      state.log.push(['click', name]);
      const layerClick = /^\[data-testid="layer-row"\]\[data-layer-id="([^"]+)"\] >> testid=layer-row-content$/.exec(
        name
      );
      if (layerClick) state.active = layerClick[1]!;
      if (name === 'testid=filter-gallery-add-adjustment.invert') state.draftEntries++;
    },
    boundingBox: async () => (name === 'testid=workspace-canvas' ? box : { x: 0, y: 0, width: 1, height: 1 }),
    getByTestId: (child: string) => locator(`${name} >> testid=${child}`),
    evaluateAll: async (callback: (nodes: unknown[]) => unknown) =>
      callback(state.layers.map((layer) => ({ dataset: { layerId: layer.id } }))),
    evaluate: async (callback: (node: unknown) => unknown) => {
      const { a, b } = composite();
      const png = await splitPng(a, b, ratio);
      vi.stubGlobal('window', { devicePixelRatio: ratio });
      try {
        return callback({
          toDataURL: (type: string) => (
            state.log.push(['toDataURL', type]),
            `data:${type};base64,${png.toString('base64')}`
          ),
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  });

  const page = {
    goto: async (url: string, init: unknown) => void state.log.push(['goto', url, init]),
    waitForEvent: (event: string) => {
      state.log.push(['waitForEvent', event]);
      return Promise.resolve({
        setFiles: async (file: string) => {
          state.log.push(['setFiles', file]);
          state.files.push(file);
          state.layers = [{ id: 'layer-1', a: RED, b: BLUE }];
          state.active = 'layer-1';
          state.loaded = true;
          state.history = 1;
        },
      });
    },
    keyboard: { press: async (key: string) => press(key) },
    getByTestId: (id: string) => locator(`testid=${id}`),
    getByRole: (role: string, init: { name: string }) => locator(`role=${role}[name=${init.name}]`),
    locator: (selector: string) => locator(selector),
  };

  return { state, page: page as unknown as Page };
}

const TEST_INFO = { config: { rootDir: '/repo/e2e' } } as unknown as TestInfo;

let app: ReturnType<typeof createFakeApp>;

beforeEach(() => {
  holder.log.length = 0;
  holder.polls.length = 0;
  app = createFakeApp();
  vi.mocked(drawLineFromDocument).mockReset();
  vi.mocked(drawLineFromDocument).mockImplementation(async (_page, _box, startX, _sy, _ex, _ey, _options, size) => {
    app.state.log.push(['draw', startX]);
    app.state.marquee = startX < size!.width / 2 ? 'a' : 'b';
  });
  vi.mocked(readWorkspaceDocumentSize).mockReset();
  vi.mocked(readWorkspaceDocumentSize).mockImplementation(async () =>
    app.state.loaded ? { ...SIZE } : { width: 0, height: 0 }
  );
  vi.mocked(expectNoDiscardPrompt).mockReset();
  vi.mocked(expectNoDiscardPrompt).mockImplementation(async () => void app.state.log.push(['expectNoDiscardPrompt']));
  vi.mocked(waitForCommittedAnts).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------------------------

describe('the constants', () => {
  it('describe the 64x64 split fixture: A over the red left half, B over the blue right half', async () => {
    expect(SIZE).toEqual({ width: 64, height: 64 });
    expect(A_POINT).toEqual({ x: 16, y: 32 });
    expect(B_POINT).toEqual({ x: 48, y: 32 });
    // Each point is inside its own half of the document.
    expect(A_POINT.x).toBeLessThan(SIZE.width / 2);
    expect(B_POINT.x).toBeGreaterThanOrEqual(SIZE.width / 2);
    expect(A_POINT.y).toBe(SIZE.height / 2);
    expect(B_POINT.y).toBe(SIZE.height / 2);

    expect(SPLIT_FIXTURE).toBe('fixtures/split-half-red-blue.png');
    const fixture = join(fileURLToPath(new URL('../../', import.meta.url)), SPLIT_FIXTURE);
    const image = await loadImageData(await sharp(fixture).png().toBuffer());
    expect([image.width, image.height]).toEqual([SIZE.width, SIZE.height]);
    const at = (point: { x: number; y: number }) => {
      const index = (point.y * image.width + point.x) * 4;
      return Array.from(image.data.subarray(index, index + 3));
    };
    expect(at(A_POINT)).toEqual([...RED]);
    expect(at(B_POINT)).toEqual([...BLUE]);
  });

  it('name the four colours, and the layer colours are the inversions of the image colours', () => {
    expect([RED, BLUE, CYAN, YELLOW]).toEqual([
      [255, 0, 0],
      [0, 0, 255],
      [0, 255, 255],
      [255, 255, 0],
    ]);
    expect(invertRgb(RED)).toEqual([...CYAN]);
    expect(invertRgb(BLUE)).toEqual([...YELLOW]);
    expect(MOD).toBe('Control');
  });
});

describe('the locator helpers', () => {
  it('find History rows by their accessible name, and layer rows by test id', () => {
    expect(historyRows(app.page)).toMatchObject({ name: 'role=listitem[name=Click to go back to this state]' });
    expect(layerRows(app.page)).toMatchObject({ name: 'testid=layer-row' });
  });

  it('find one layer row by its id with an attribute selector', () => {
    expect(layerRow(app.page, 'layer-7')).toMatchObject({
      name: '[data-testid="layer-row"][data-layer-id="layer-7"]',
    });
  });

  it('find the gallery entries, Apply and Cancel by test id', () => {
    expect(entries(app.page)).toMatchObject({ name: 'testid=filter-gallery-entry' });
    expect(apply(app.page)).toMatchObject({ name: 'testid=filter-gallery-apply' });
    expect(cancel(app.page)).toMatchObject({ name: 'testid=filter-gallery-cancel' });
  });

  it('addInvert clicks the Invert adjustment in the gallery', async () => {
    await addInvert(app.page);
    expect(app.state.log).toEqual([['click', 'testid=filter-gallery-add-adjustment.invert']]);
  });

  it('selectLayer clicks the content of that layer row, which makes the layer active', async () => {
    app.state.layers = [{ id: 'one' }, { id: 'two' }];
    app.state.active = 'one';
    await selectLayer(app.page, 'two');
    expect(app.state.active).toBe('two');
    expect(app.state.log).toEqual([
      ['click', '[data-testid="layer-row"][data-layer-id="two"] >> testid=layer-row-content'],
    ]);
  });
});

describe('layerIds', () => {
  it('lists the data-layer-id of every row, in order, and "" for a row without one', async () => {
    const rows = [{ dataset: { layerId: 'x' } }, { dataset: {} }, { dataset: { layerId: 'z' } }];
    const page = {
      getByTestId: () => ({ evaluateAll: async (callback: (nodes: unknown[]) => unknown) => callback(rows) }),
    } as unknown as Page;
    expect(await layerIds(page)).toEqual(['x', '', 'z']);
  });

  it('reads the ids from the layer rows of the page', async () => {
    app.state.layers = [{ id: 'bg' }, { id: 'copy' }];
    expect(await layerIds(app.page)).toEqual(['bg', 'copy']);
  });
});

describe('settledHistoryCount', () => {
  /** A page whose History panel reports the given counts on successive reads (the last repeats). */
  const pageWithCounts = (counts: number[]) => {
    let reads = 0;
    const page = {
      getByRole: () => ({
        count: async () => counts[Math.min(reads++, counts.length - 1)]!,
        name: 'history',
      }),
    } as unknown as Page;
    return { page, reads: () => reads };
  };

  it('returns the count once two reads in a row agree', async () => {
    const { page, reads } = pageWithCounts([3, 4, 5, 5, 9]);
    expect(await settledHistoryCount(page)).toBe(5);
    expect(reads()).toBe(4);
  });

  it('does not treat the first read as settled', async () => {
    const { page, reads } = pageWithCounts([2, 2]);
    expect(await settledHistoryCount(page)).toBe(2);
    expect(reads()).toBe(2);
  });

  it('polls every 750 ms for up to 15 s and says what it is waiting for', async () => {
    await settledHistoryCount(pageWithCounts([1, 1]).page);
    expect(holder.polls).toEqual([{ message: 'the History panel settles', intervals: [750], timeout: 15_000 }]);
  });

  it('fails when the count never stops changing', async () => {
    let n = 0;
    const page = { getByRole: () => ({ count: async () => ++n }) } as unknown as Page;
    await expect(settledHistoryCount(page)).rejects.toThrow();
  });
});

describe('readPoints', () => {
  /** A page whose workspace canvas returns `dataUrl` at the given device pixel ratio. */
  const canvasPage = (dataUrl: string, ratio: number) => {
    const requested: string[] = [];
    const page = {
      getByTestId: (id: string) => {
        requested.push(id);
        return {
          evaluate: async (callback: (node: unknown) => unknown) => {
            vi.stubGlobal('window', { devicePixelRatio: ratio });
            try {
              return callback({ toDataURL: (type: string) => (requested.push(type), dataUrl) });
            } finally {
              vi.unstubAllGlobals();
            }
          },
        };
      },
    } as unknown as Page;
    return { page, requested };
  };

  /** A PNG whose red is the column, green the row and blue 7, so each pixel names its own position. */
  async function coordinatePng(size: number): Promise<string> {
    const raw = Buffer.alloc(size * size * 3);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) raw.set([x, y, 7], (y * size + x) * 3);
    }
    const png = await sharp(raw, { raw: { width: size, height: size, channels: 3 } })
      .png()
      .toBuffer();
    return `data:image/png;base64,${png.toString('base64')}`;
  }

  it('reads the workspace canvas as a PNG and returns the RGB at A and at B', async () => {
    const { page, requested } = canvasPage(await coordinatePng(64), 1);
    expect(await readPoints(page)).toEqual({ a: [16, 32, 7], b: [48, 32, 7] });
    expect(requested).toEqual(['workspace-canvas', 'image/png']);
  });

  it('scales the document points by the device pixel ratio before indexing the backing store', async () => {
    const { page } = canvasPage(await coordinatePng(128), 2);
    expect(await readPoints(page)).toEqual({ a: [32, 64, 7], b: [96, 64, 7] });
  });

  it('refuses a backing store that is not the document at the device pixel ratio', async () => {
    const { page } = canvasPage(await coordinatePng(64), 2);
    await expect(readPoints(page)).rejects.toThrow('Backing store 64x64 is not the 64x64 document at 2x');
    const wrongHeight = await sharp(Buffer.alloc(64 * 32 * 3), { raw: { width: 64, height: 32, channels: 3 } })
      .png()
      .toBuffer();
    await expect(
      readPoints(canvasPage(`data:image/png;base64,${wrongHeight.toString('base64')}`, 1).page)
    ).rejects.toThrow('Backing store 64x32 is not the 64x64 document at 1x');
  });

  it('refuses anything that is not a base64 PNG data URL', async () => {
    for (const dataUrl of [
      'data:image/jpeg;base64,AAAA',
      'data:image/png;base64,',
      'not a url',
      'data:image/png,AAAA',
      // Not anchored at the start, or at the end.
      'xdata:image/png;base64,AAAA',
      'data:image/png;base64,AAAA!',
    ]) {
      await expect(readPoints(canvasPage(dataUrl, 1).page), dataUrl).rejects.toThrow(
        'The workspace canvas did not return a base64 PNG'
      );
    }
  });
});

describe('expectLayers', () => {
  it('passes when A and B show the given colours, polling with the caller’s message', async () => {
    app.state.loaded = true;
    app.state.layers = [{ id: 'layer-1', a: CYAN, b: YELLOW }];
    await expectLayers(app.page, { a: CYAN, b: YELLOW }, 'the cyan and yellow layers');
    expect(holder.polls).toEqual([{ message: 'the cyan and yellow layers' }]);
  });

  it('fails when a point shows another colour', async () => {
    app.state.layers = [{ id: 'layer-1', a: RED, b: BLUE }];
    await expect(expectLayers(app.page, { a: CYAN, b: BLUE }, 'A is cyan')).rejects.toThrow();
    await expect(expectLayers(app.page, { a: RED, b: YELLOW }, 'B is yellow')).rejects.toThrow();
    await expectLayers(app.page, { a: RED, b: BLUE }, 'unchanged');
  });
});

describe('openSplitImage', () => {
  it('opens the file chooser before it clicks Open, checks for no discard prompt, and loads the split PNG', async () => {
    const id = await openSplitImage(app.page, TEST_INFO);
    expect(id).toBe('layer-1');
    expect(app.state.log.filter((event) => event[0] !== 'toDataURL')).toEqual([
      ['goto', '/', { waitUntil: 'domcontentloaded' }],
      ['toBeVisible', 'testid=workspace-canvas'],
      ['waitForEvent', 'filechooser'],
      ['click', 'testid=header-file-menu-button'],
      ['click', 'testid=header-file-open-button'],
      ['expectNoDiscardPrompt'],
      ['setFiles', join('/repo/e2e', 'fixtures/split-half-red-blue.png')],
      ['toHaveCount', 'testid=layer-row', 1],
    ]);
    expect(expectNoDiscardPrompt).toHaveBeenCalledWith(app.page);
    expect(readWorkspaceDocumentSize).toHaveBeenCalledWith(app.page, 'fixture open');
  });

  it('waits until the document is the 64x64 fixture, and for the red/blue colours', async () => {
    await openSplitImage(app.page, TEST_INFO);
    expect(holder.polls.map((poll) => poll.message)).toEqual([undefined, 'the opened image']);
  });
});

describe('buildTwoLayers', () => {
  it('builds cyan A and yellow B over the image, selects A, and returns the three ids', async () => {
    const layers = await buildTwoLayers(app.page, TEST_INFO);
    expect(layers).toEqual({ background: 'layer-1', a: 'layer-2', b: 'layer-3' });
    expect(app.state.active).toBe('layer-2');
    expect(app.state.layers).toEqual([
      { id: 'layer-1', a: RED, b: BLUE },
      { id: 'layer-2', a: CYAN },
      { id: 'layer-3', b: YELLOW },
    ]);
  });

  it('drags a marquee over each half with the rectangular marquee tool, then copies, deselects and inverts', async () => {
    await buildTwoLayers(app.page, TEST_INFO);
    const keys = app.state.log.filter((event) => event[0] === 'press').map((event) => event[1]);
    expect(keys).toEqual(['m', 'Control+j', 'Control+d', 'Control+i', 'Control+j', 'Control+d', 'Control+i']);

    const draws = vi.mocked(drawLineFromDocument).mock.calls;
    expect(draws.map(([, , ...rest]) => rest)).toEqual([
      [2, 2, 30, 62, { steps: 8 }, SIZE],
      [34, 2, 62, 62, { steps: 8 }, SIZE],
    ]);
    for (const [page, box] of draws) {
      expect(page).toBe(app.page);
      expect(box).toEqual({ x: 10, y: 20, width: 640, height: 640 });
    }
    expect(vi.mocked(waitForCommittedAnts).mock.calls).toEqual([
      [app.page, 'the marquee commits'],
      [app.page, 'the marquee commits'],
    ]);
  });

  it('selects the Background before copying the second half, so B is copied from the blue and not from A', async () => {
    await buildTwoLayers(app.page, TEST_INFO);
    const clicks = app.state.log.filter((event) => event[0] === 'click').map((event) => event[1]);
    expect(clicks.slice(-2)).toEqual([
      '[data-testid="layer-row"][data-layer-id="layer-1"] >> testid=layer-row-content',
      '[data-testid="layer-row"][data-layer-id="layer-2"] >> testid=layer-row-content',
    ]);
    const clickIndexes = app.state.log.findIndex(
      (event) => event[0] === 'click' && String(event[1]).includes('layer-1"')
    );
    const secondCopy = app.state.log.map((event) => event[1]).lastIndexOf('Control+j');
    expect(clickIndexes).toBeGreaterThan(-1);
    expect(clickIndexes).toBeLessThan(secondCopy);
  });

  it('returns the id of the layer each copy added, whatever the ids look like', async () => {
    const custom = createFakeApp({ layerId: (n) => (n === 2 ? 'aaa-first-copy' : `zzz-copy-${n}`) });
    app = custom;
    const layers = await buildTwoLayers(custom.page, TEST_INFO);
    expect(layers).toEqual({ background: 'layer-1', a: 'aaa-first-copy', b: 'zzz-copy-3' });
  });

  it('fails when Ctrl+J adds no layer', async () => {
    app = createFakeApp({ copyAddsLayer: false });
    await expect(buildTwoLayers(app.page, TEST_INFO)).rejects.toThrow('count of testid=layer-row');
    // It was waiting for the second layer row (the Background plus the copy) and saw one.
    expect(app.state.log).toContainEqual(['toHaveCount', 'testid=layer-row', 2]);
  });

  it('fails when the workspace canvas has no bounding box', async () => {
    app = createFakeApp({ box: null });
    await expect(buildTwoLayers(app.page, TEST_INFO)).rejects.toThrow('the workspace canvas has no box');
  });
});

describe('openFilterGallery', () => {
  it('opens the Filter menu, chooses Filter Gallery and waits for the panel', async () => {
    await openFilterGallery(app.page);
    expect(app.state.log).toEqual([
      ['click', 'testid=header-filter-menu-button'],
      ['click', 'testid=filter-menu-filter-gallery-button'],
      ['toBeVisible', 'testid=filter-gallery-panel'],
    ]);
  });
});

describe('twoLayers', () => {
  it('builds the layers, opens the gallery, checks the starting colours and returns the settled history count', async () => {
    const result = await twoLayers(app.page, TEST_INFO);
    expect(result).toEqual({ background: 'layer-1', a: 'layer-2', b: 'layer-3', before: 5 });
    expect(holder.polls.map((poll) => poll.message)).toContain('the two layers before any filter');
    expect(holder.polls.at(-1)).toEqual({ message: 'the History panel settles', intervals: [750], timeout: 15_000 });
  });

  it('opens the gallery after the layers exist, not before', async () => {
    await twoLayers(app.page, TEST_INFO);
    const clicks = app.state.log.map((event) => String(event[1]));
    expect(clicks.lastIndexOf('Control+i')).toBeLessThan(clicks.indexOf('testid=header-filter-menu-button'));
  });
});

describe('previewInvertOnA', () => {
  it('adds an Invert entry, waits for the entry row, and expects A to show red while B stays yellow', async () => {
    await twoLayers(app.page, TEST_INFO);
    holder.polls.length = 0;
    const before = app.state.log.length;
    await previewInvertOnA(app.page);
    expect(app.state.draftEntries).toBe(1);
    expect(holder.polls).toEqual([{ message: 'the draft previews on A only' }]);
    expect(app.state.log.slice(before).filter((event) => event[0] !== 'toDataURL')).toEqual([
      ['click', 'testid=filter-gallery-add-adjustment.invert'],
      ['toHaveCount', 'testid=filter-gallery-entry', 1],
    ]);
  });

  it('fails when the preview is applied to the wrong layer', async () => {
    await twoLayers(app.page, TEST_INFO);
    // B active: the preview lands on the yellow layer and A stays cyan.
    await selectLayer(app.page, 'layer-3');
    await expect(previewInvertOnA(app.page)).rejects.toThrow();
  });
});
