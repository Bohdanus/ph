import { expect, type Page, test } from './fixtures/extended-test';
import { getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { GRADIENT_REGION_PARITY_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * PEWORK-2074: under a small packed selection the Gradient builds coverage and walks pixels over the selected region
 * only, and History needs the bytes a whole-raster mask and walk gave. A snapshot without `points` does not qualify for
 * the region, and packed coverage never reads them, so the same processor run that way is the whole-raster oracle.
 */
test.describe.configure({ timeout: GRADIENT_REGION_PARITY_TEST_TIMEOUT_MS });

test('a regional gradient gives the bytes of the whole-raster one in this rasterizer', async ({ page }) => {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();

  const result = await page.evaluate(async () => {
    const paths = ['/src/tools/gradient.ts', '/src/util/selection-mask.ts'];
    const [{ gradient }, { encodeRasterSelectionMask }] = await Promise.all(paths.map((path) => import(path)));
    let seed = 2074;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const noise = async (width: number, height: number) => {
      const canvas = new OffscreenCanvas(width, height);
      const image = canvas.getContext('2d')!.createImageData(width, height);
      for (let i = 0; i < image.data.length; i++) image.data[i] = random(256);
      canvas.getContext('2d')!.putImageData(image, 0, 0);
      return createImageBitmap(canvas);
    };
    const packed = (x: number, y: number, width: number, height: number, featherRadius: number, holes: boolean) => {
      const bits = new Uint8Array(width * height);
      for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
          const hole = holes && column > 10 && column < 30 && row > 10 && row < 30;
          bits[row * width + column] = hole || (holes && (column * 7 + row * 13) % 11 === 0) ? 0 : 1;
        }
      }
      const mask = encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height });
      return { points: [] as unknown[], rasterMask: { ...mask, x, y }, featherRadius, antiAlias: true };
    };
    type Args = Record<string, unknown> & { selection: ReturnType<typeof packed> };
    const render = (bitmap: ImageBitmap, args: Args) => {
      const size = { width: bitmap.width, height: bitmap.height };
      const [canvas] = gradient({ bitmap, size })(args);
      return canvas.getContext('2d')!.getImageData(0, 0, size.width, size.height).data as Uint8ClampedArray;
    };
    const whole = (args: Args) => ({ ...args, selection: { ...args.selection, points: undefined } }) as unknown as Args;
    const differing = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
      let count = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++;
      return count;
    };
    const args = {
      toolName: 'gradient',
      colorA: '#c81e5a',
      colorB: '#0a9bf0',
      alpha: 0.7,
      from: { x: -40.5, y: 31.25 },
      to: { x: 233.75, y: 198.5 },
    };

    const small = await noise(320, 240);
    const untouched = (() => {
      const context = new OffscreenCanvas(320, 240).getContext('2d')!;
      context.drawImage(small, 0, 0);
      return context.getImageData(0, 0, 320, 240).data;
    })();
    let cases = 0;
    let differingBytes = 0;
    let leastChanged = Number.POSITIVE_INFINITY;
    for (const type of ['linear', 'radial', 'angle', 'reflected', 'diamond']) {
      for (const featherRadius of [0, 1, 7.5, 250]) {
        for (const [x, y] of [
          [90, 70],
          [-20, -15],
          [300, 220],
          [40.5, 60.25],
        ]) {
          const selection = packed(x!, y!, 64, 48, featherRadius, true);
          const run = { ...args, type, reverse: cases % 2 ? true : undefined, selection };
          const regional = render(small, run);
          differingBytes += differing(regional, render(small, whole(run)));
          leastChanged = Math.min(leastChanged, differing(regional, untouched));
          cases++;
        }
      }
    }

    // A photo-sized raster: the largest byte or float array each path makes, and its wall time.
    const photo = await noise(4000, 3000);
    const measure = (run: Args) => {
      const OriginalBytes = Uint8Array;
      const OriginalFloats = Float32Array;
      let largest = 0;
      globalThis.Uint8Array = class extends OriginalBytes {
        constructor(...init: ConstructorParameters<typeof OriginalBytes>) {
          super(...init);
          largest = Math.max(largest, this.byteLength);
        }
      } as unknown as Uint8ArrayConstructor;
      globalThis.Float32Array = class extends OriginalFloats {
        constructor(...init: ConstructorParameters<typeof OriginalFloats>) {
          super(...init);
          largest = Math.max(largest, this.byteLength);
        }
      } as unknown as Float32ArrayConstructor;
      try {
        const started = performance.now();
        const [canvas] = gradient({ bitmap: photo, size: { width: 4000, height: 3000 } })(run);
        const milliseconds = Math.round(performance.now() - started);
        return { canvas: canvas as OffscreenCanvas, largest, milliseconds };
      } finally {
        globalThis.Uint8Array = OriginalBytes;
        globalThis.Float32Array = OriginalFloats;
      }
    };
    const large = { ...args, type: 'linear', selection: packed(1900, 1400, 128, 128, 250, false) };
    const regional = measure(large);
    const full = measure(whole(large));
    const read = (canvas: OffscreenCanvas) => canvas.getContext('2d')!.getImageData(0, 0, 4000, 3000).data;
    return {
      cases,
      differingBytes,
      leastChanged,
      photo: {
        differingBytes: differing(read(regional.canvas), read(full.canvas)),
        regional: { largest: regional.largest, milliseconds: regional.milliseconds },
        whole: { largest: full.largest, milliseconds: full.milliseconds },
      },
    };
  });

  console.log(`gradient region parity: ${JSON.stringify(result)}`);
  expect(result.cases).toBe(80);
  expect(result.differingBytes).toBe(0);
  expect(result.leastChanged).toBeGreaterThan(0);
  expect(result.photo.differingBytes).toBe(0);
  // The 628 x 628 region's float distance plane, against one for the 4000 x 3000 raster.
  expect(result.photo.regional.largest).toBe(628 * 628 * 4);
  expect(result.photo.whole.largest).toBe(4000 * 3000 * 4);
});

/** The part of the store this spec reads; the app's own store type does not compile in the e2e project. */
type PageState = {
  layers: Record<string, { bitmap: ImageBitmap | OffscreenCanvas | null }>;
  activeLayerId: string;
  selections: unknown[];
  activeSelectionId: string | null;
  history: unknown[];
  historyIndex: number;
  branchRevision?: number;
  documentFrame: unknown;
};
type StoreWindow = { __gradientStore: [{ getCurrentState: () => PageState }, (action: unknown) => void] } & Window;

/** The store is not on `window`; it is the value of the React context provider above the app. */
async function exposeStore(page: Page): Promise<void> {
  await page.evaluate(() => {
    type Fiber = { child: Fiber | null; sibling: Fiber | null; memoizedProps: { value?: unknown } | null };
    const root = document.getElementById('root') as unknown as Record<string, Fiber>;
    const key = Object.keys(root).find((name) => name.startsWith('__reactContainer'));
    const pending: (Fiber | null)[] = [key ? root[key]! : null];
    while (pending.length > 0) {
      const fiber = pending.pop();
      if (!fiber) continue;
      const value = fiber.memoizedProps?.value as [{ getCurrentState?: unknown }, unknown] | undefined;
      if (Array.isArray(value) && typeof value[0]?.getCurrentState === 'function' && typeof value[1] === 'function') {
        (window as unknown as { __gradientStore: unknown }).__gradientStore = value;
        return;
      }
      pending.push(fiber.sibling, fiber.child);
    }
    throw new Error('the store provider is not in the React tree');
  });
}

/** A digest of the active layer's committed raster. */
const layerDigest = (page: Page): Promise<string | null> =>
  page.evaluate(async () => {
    const state = (window as unknown as StoreWindow).__gradientStore[0].getCurrentState();
    const raster = state.layers[state.activeLayerId].bitmap;
    if (!raster) return null;
    const context = new OffscreenCanvas(raster.width, raster.height).getContext('2d')!;
    context.drawImage(raster, 0, 0);
    const data = context.getImageData(0, 0, raster.width, raster.height).data;
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  });

test('a gradient under a packed selection previews, commits, undoes and redoes the same pixels', async ({ page }) => {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const scale = Math.min(box.width / 800, box.height / 600);
  const at = (x: number, y: number) => ({
    x: box.x + (box.width - 800 * scale) / 2 + x * scale,
    y: box.y + (box.height - 600 * scale) / 2 + y * scale,
  });
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 12 });
  };

  await clickToolButton(page, 'draw');
  await drag(at(150, 200), at(500, 220));
  await page.mouse.up();
  await exposeStore(page);
  await expect.poll(() => layerDigest(page)).not.toBeNull();

  // The state edit the Magic Wand makes for a pixel selection, with a holed mask.
  await page.evaluate(
    async (urls) => {
      const [{ createCommittedRasterSelection }, { selectionSnapshot }, { planHistoryAppend }, mask] =
        await Promise.all(urls.map((url) => import(url)));
      const [store, dispatch] = (window as unknown as StoreWindow).__gradientStore;
      const state = store.getCurrentState();
      const bits = new Uint8Array(200 * 150).fill(1);
      for (let row = 40; row < 90; row++) bits.fill(0, row * 200 + 60, row * 200 + 120);
      const selection = createCommittedRasterSelection({
        id: 'packed-selection',
        rasterMask: mask.encodeRasterSelectionMask(bits, 200, 150, { x: 0, y: 0, width: 200, height: 150 }),
        pos: { x: 180, y: 140, width: 200, height: 150 },
        sourceTool: 'magic-wand',
      });
      const before = selectionSnapshot(state.selections, state.activeSelectionId);
      const after = { selections: [selection], activeSelectionId: selection.id };
      const plan = planHistoryAppend({
        item: {
          actionName: 'selection',
          layerId: 'selection',
          args: { previousSelectionState: before, nextSelectionState: after },
        },
        id: crypto.randomUUID(),
        timeline: { entries: state.history, cursor: state.historyIndex, branchRevision: state.branchRevision ?? 0 },
        currentFrame: state.documentFrame,
        currentSelections: before,
      });
      dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { ...after, selectionDraft: { status: 'idle' }, selectionCleared: null },
          historyItem: plan.entry,
          durableEntry: plan.durableEntry,
          durableDiagnostics: plan.diagnostics,
        },
      });
    },
    [
      '/src/util/selection.ts',
      '/src/contexts/selection-baseline.ts',
      '/src/contexts/history-append.ts',
      '/src/util/selection-mask.ts',
    ]
  );

  await clickToolButton(page, 'gradient');
  await expectToolSelected(page, 'gradient');
  // Screen pixels well inside a selected block that the gradient paints, clear of the animated selection border.
  const corner = at(192, 192);
  const clip = { x: Math.round(corner.x), y: Math.round(corner.y), width: 32, height: 24 };
  const shown = async () => Array.from((await loadImageData(await page.screenshot({ clip }))).data);
  const unpainted = await shown();
  const before = (await layerDigest(page))!;
  await drag(at(100, 100), at(460, 330));
  let preview: number[] = [];
  try {
    await expect.poll(async () => (preview = await shown()), { message: 'the preview paints' }).not.toEqual(unpainted);
  } finally {
    await page.mouse.up();
  }
  await expect.poll(() => layerDigest(page), { message: 'commit paints' }).not.toBe(before);
  const committed = (await layerDigest(page))!;
  await expect.poll(shown, { message: 'the commit shows the previewed pixels' }).toEqual(preview);

  await page.getByTestId('undo-button').click();
  await expect.poll(() => layerDigest(page)).toBe(before);
  await expect.poll(shown).toEqual(unpainted);
  await page.getByTestId('redo-button').click();
  await expect.poll(() => layerDigest(page)).toBe(committed);
  await expect.poll(shown).toEqual(preview);
});
