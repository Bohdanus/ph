import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page, TestInfo } from '@playwright/test';
import path from 'node:path';
import {
  A_POINT,
  apply,
  B_POINT,
  BLUE,
  buildTwoLayers,
  cancel,
  CYAN,
  entries,
  expectLayers,
  historyRows,
  layerIds,
  layerRow,
  layerRows,
  MOD,
  openFilterGallery,
  openSplitImage,
  previewInvertOnA,
  readPoints,
  RED,
  selectLayer,
  settledHistoryCount,
  SIZE,
  SPLIT_FIXTURE,
  twoLayers,
  YELLOW,
} from '../filter-gallery-layers';
import { drawLineFromDocument, getWorkspaceCanvas, loadImageData, readWorkspaceDocumentSize } from '../canvas-helpers';
import { expectNoDiscardPrompt } from '../discard-prompt';
import { waitForCommittedAnts } from '../selection-ants';

vi.mock('../../fixtures/extended-test', async () => {
  const { expect: assertion } = await import('vitest');
  const { expect: playwrightAssertions } = await import('@playwright/test');
  const playwrightExpect = Object.assign(
    (actual: unknown) => ({
      toBeVisible: () => assertion((actual as { visible: boolean }).visible).toBe(true),
      toHaveCount: async (count: number) =>
        assertion(await (actual as { count: () => Promise<number> }).count()).toBe(count),
      toHaveLength: (length: number) => assertion(actual).toHaveLength(length),
    }),
    {
      poll: playwrightAssertions.poll.bind(playwrightAssertions),
    }
  );
  return { expect: playwrightExpect };
});

vi.mock('../canvas-helpers', () => ({
  drawLineFromDocument: vi.fn(),
  getWorkspaceCanvas: vi.fn(),
  loadImageData: vi.fn(),
  readWorkspaceDocumentSize: vi.fn(),
}));
vi.mock('../discard-prompt', () => ({ expectNoDiscardPrompt: vi.fn() }));
vi.mock('../selection-ants', () => ({ waitForCommittedAnts: vi.fn() }));

type PointPair = { a: readonly number[]; b: readonly number[] };
type LocatorMock = {
  visible: boolean;
  click: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
  evaluateAll: ReturnType<typeof vi.fn>;
  getByTestId: ReturnType<typeof vi.fn>;
  boundingBox?: ReturnType<typeof vi.fn>;
  evaluate?: ReturnType<typeof vi.fn>;
};

const PNG_DATA_URL = 'data:image/png;base64,ZmFrZQ==';
let ids: string[];
let invertCount: number;
let points: PointPair;
let dataUrl: string;
let historyCount: number;
let canvas: LocatorMock;
let page: Page;
let chooser: { setFiles: ReturnType<typeof vi.fn> };

function pixelsFor(value: PointPair) {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  const put = (point: { x: number; y: number }, rgb: readonly number[]) => {
    const index = (point.y * SIZE.width + point.x) * 4;
    data.set([...rgb, 255], index);
  };
  put(A_POINT, value.a);
  put(B_POINT, value.b);
  return { width: SIZE.width, height: SIZE.height, data };
}

function makeLocator(testId: string): LocatorMock {
  return {
    visible: testId === 'filter-gallery-panel' || testId === 'workspace-canvas',
    click: vi.fn(async () => {
      if (testId === 'filter-gallery-add-adjustment.invert') points = { a: RED, b: YELLOW };
    }),
    count: vi.fn(async () => (testId === 'layer-row' ? ids.length : testId === 'filter-gallery-entry' ? 1 : 0)),
    evaluateAll: vi.fn(async (callback) => callback(ids.map((id) => ({ dataset: { layerId: id } })))),
    getByTestId: vi.fn((childTestId: string) => makeLocator(`${testId}/${childTestId}`)),
  };
}

beforeEach(() => {
  ids = ['background'];
  invertCount = 0;
  points = { a: RED, b: BLUE };
  dataUrl = PNG_DATA_URL;
  historyCount = 4;
  vi.stubGlobal('window', { devicePixelRatio: 1 });

  const historyLocator = makeLocator('history-row');
  const layerLocator = makeLocator('layer-row');
  canvas = {
    visible: true,
    click: vi.fn(),
    count: vi.fn(async () => 1),
    evaluateAll: vi.fn(),
    getByTestId: vi.fn(),
    boundingBox: vi.fn(async () => ({ x: 4, y: 8, width: 64, height: 64 })),
    evaluate: vi.fn(async (callback) => callback({ toDataURL: () => dataUrl })),
  };
  chooser = { setFiles: vi.fn() };

  page = {
    getByRole: vi.fn(() => ({ ...historyLocator, count: vi.fn(async () => historyCount) })),
    getByTestId: vi.fn((testId: string) => (testId === 'layer-row' ? layerLocator : makeLocator(testId))),
    locator: vi.fn((selector: string) => ({
      getByTestId: vi.fn((testId: string) => makeLocator(`${selector}/${testId}`)),
    })),
    keyboard: {
      press: vi.fn(async (key: string) => {
        if (key === 'Control+j') {
          const next = `copy-${ids.length}`;
          ids = [...ids, next];
        }
        if (key === 'Control+i') {
          invertCount++;
          points = invertCount === 1 ? { a: CYAN, b: BLUE } : { a: CYAN, b: YELLOW };
        }
      }),
    },
    goto: vi.fn(async () => {
      ids = ['background'];
      invertCount = 0;
      points = { a: RED, b: BLUE };
    }),
    waitForEvent: vi.fn(async () => chooser),
  } as unknown as Page;

  vi.mocked(getWorkspaceCanvas).mockReturnValue(canvas as never);
  vi.mocked(loadImageData).mockImplementation(async () => pixelsFor(points) as never);
  vi.mocked(readWorkspaceDocumentSize).mockResolvedValue(SIZE as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('filter gallery layer helper', () => {
  it('builds the shared two-layer fixture and previews an invert on the selected layer', async () => {
    expect(MOD).toBe('Control');
    expect(historyRows(page)).toBeDefined();
    expect(layerRows(page)).toBeDefined();
    expect(layerRow(page, 'background')).toBeDefined();
    expect(entries(page)).toBeDefined();
    expect(apply(page)).toBeDefined();
    expect(cancel(page)).toBeDefined();
    expect(await layerIds(page)).toEqual(['background']);
    expect(await readPoints(page)).toEqual({ a: [...RED], b: [...BLUE] });

    await expectLayers(page, { a: RED, b: BLUE }, 'the source image');
    await selectLayer(page, 'background');
    const opened = await openSplitImage(page, { config: { rootDir: '/repo' } } as TestInfo);
    expect(opened).toBe('background');
    expect(chooser.setFiles).toHaveBeenCalledWith(path.join('/repo', SPLIT_FIXTURE));
    expect(expectNoDiscardPrompt).toHaveBeenCalledTimes(1);

    const built = await buildTwoLayers(page, { config: { rootDir: '/repo' } } as TestInfo);
    expect(built).toEqual({ background: 'background', a: 'copy-1', b: 'copy-2' });
    expect(waitForCommittedAnts).toHaveBeenCalledTimes(2);
    expect(drawLineFromDocument).toHaveBeenCalledTimes(2);

    await openFilterGallery(page);
    const setup = await twoLayers(page, { config: { rootDir: '/repo' } } as TestInfo);
    expect(setup).toEqual({ background: 'background', a: 'copy-1', b: 'copy-2', before: historyCount });
    expect(await settledHistoryCount(page)).toBe(historyCount);

    await previewInvertOnA(page);
    expect(points).toEqual({ a: RED, b: YELLOW });
  });

  it('rejects invalid canvas data and a backing store with the wrong dimensions', async () => {
    dataUrl = 'not a PNG data URL';
    await expect(readPoints(page)).rejects.toThrow('did not return a base64 PNG');

    dataUrl = PNG_DATA_URL;
    vi.mocked(loadImageData).mockResolvedValueOnce({
      width: SIZE.width - 1,
      height: SIZE.height,
      data: new Uint8ClampedArray((SIZE.width - 1) * SIZE.height * 4),
    } as never);
    await expect(readPoints(page)).rejects.toThrow('is not the 64x64 document at 1x');
  });
});
