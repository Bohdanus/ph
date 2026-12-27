import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { INTEGRATION_TEST_TIMEOUT_MS } from './export/helpers';
import { installBitmapProducerOracle, type BitmapOracleWindow } from './helpers/bitmap-producer-oracle';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getUndoButton } from './helpers/history-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

/**
 * PEWORK-581: what putting a parked photo on screen really allocates, against what `activation-admission.ts` reserves for it.
 * Every RGBA8 surface the page creates is counted by its size from the moment its size is set until the page itself sets it to
 * nothing or closes it. A canvas resized in place counts at both sizes while it is resized. That is the page's own account of
 * its surfaces, not the browser's or the GPU's memory.
 */
type Meter = {
  live: number;
  peak: number;
  log: string[];
  reset: () => void;
};
type Photos = Readonly<{
  active: readonly [number, number];
  parked: readonly [number, number];
  layers?: 'text' | 'shape';
}>;
type MeterWindow = Window & { __surfaceMeter: Meter };
type LayerData = { source?: { kind: string; args?: object }; [key: string]: unknown };
type PhotoData = { layers: Record<string, LayerData>; totalSize: { width: number; height: number } };
type Workspace = {
  workspace: {
    getSnapshot: () => { activeId: string | null; sessions: { id: string; data: PhotoData }[] };
    switchTo: (id: string) => Promise<{ ok: boolean }>;
    update: (id: string, patch: { data: PhotoData }) => boolean;
  };
  closePhoto: (id: string, decide: () => Promise<'discard'>) => Promise<{ ok: boolean }>;
  closeActiveWithoutNeighbor: (id: string) => { ok: boolean };
  activateFromShell: (id: string) => Promise<{ ok: boolean }>;
};

function installSurfaceMeter() {
  const meter: Meter = {
    live: 0,
    peak: 0,
    log: [],
    reset() {
      meter.peak = meter.live;
      meter.log = [];
    },
  };
  (window as unknown as MeterWindow).__surfaceMeter = meter;
  const sizes = new WeakMap<object, number>();
  const measure = (surface: object, kind: string, bytes: number) => {
    const before = sizes.get(surface) ?? 0;
    if (before === bytes) return;
    // The old backing is still there while the new one is made.
    meter.peak = Math.max(meter.peak, meter.live + bytes);
    meter.live += bytes - before;
    sizes.set(surface, bytes);
    if (bytes > 65536 || before > 65536) meter.log.push(`${kind} ${before}->${bytes} live=${meter.live}`);
  };
  for (const [prototype, kind] of [
    [HTMLCanvasElement.prototype, 'canvas'],
    [OffscreenCanvas.prototype, 'offscreen'],
  ] as const) {
    for (const side of ['width', 'height'] as const) {
      const native = Object.getOwnPropertyDescriptor(prototype, side)!;
      Object.defineProperty(prototype, side, {
        ...native,
        set(this: HTMLCanvasElement, value: number) {
          native.set!.call(this, value);
          measure(this, `${kind}[${this.dataset?.testid ?? ''}]`, this.width * this.height * 4);
        },
      });
    }
  }
  window.OffscreenCanvas = new Proxy(OffscreenCanvas, {
    construct(target, args, newTarget) {
      const canvas = Reflect.construct(target, args, newTarget) as OffscreenCanvas;
      measure(canvas, 'offscreen', canvas.width * canvas.height * 4);
      return canvas;
    },
  });
  const createBitmap = window.createImageBitmap;
  window.createImageBitmap = (...args: unknown[]) =>
    (createBitmap as (...input: unknown[]) => Promise<ImageBitmap>)(...args).then((bitmap) => {
      measure(bitmap, 'bitmap', bitmap.width * bitmap.height * 4);
      return bitmap;
    });
  const close = ImageBitmap.prototype.close;
  ImageBitmap.prototype.close = function () {
    close.call(this);
    measure(this, 'bitmap', 0);
  };
  for (const prototype of [CanvasRenderingContext2D.prototype, OffscreenCanvasRenderingContext2D.prototype]) {
    const read = prototype.getImageData;
    prototype.getImageData = function (this: CanvasRenderingContext2D, ...args: Parameters<typeof read>) {
      const pixels = read.apply(this, args);
      measure(pixels, 'readback', pixels.data.byteLength);
      return pixels;
    } as typeof read;
  }
}


/** Test-only native wrapper, installed before the oracle in the same init script. */
function installHeldNativeControl() {
  const native = window.createImageBitmap;
  const host = window as Window & { __holdBitmapSource?: OffscreenCanvas; __releaseBitmapResult?: () => void };
  window.createImageBitmap = function (...args: unknown[]) {
    const result: Promise<ImageBitmap> = Reflect.apply(native, window, args);
    if (!host.__holdBitmapSource || args[0] !== host.__holdBitmapSource) return result;
    const held = new Promise<void>((resolve) => {
      host.__releaseBitmapResult = resolve;
    });
    return result.then(async (bitmap) => {
      await held;
      return bitmap;
    });
  };
}

/** Browser-backed control: the native call runs, but delivery of its result is held by the test. */
test('bitmap oracle sees an actual browser invocation before the held result is delivered', async ({ page }) => {
  await page.addInitScript({
    content: `(${installHeldNativeControl.toString()})();\n(${installBitmapProducerOracle.toString()})();`,
  });
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeAttached({ timeout: 60_000 });
  const result = await page.evaluate(async () => {
    const host = window as unknown as BitmapOracleWindow & {
      __holdBitmapSource?: OffscreenCanvas;
      __releaseBitmapResult?: () => void;
    };
    const oracle = host.__bitmapOracle;
    const source = new OffscreenCanvas(13, 11);
    const ctx = source.getContext('2d')!;
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 13, 11);
    const previous = oracle.snapshot().attempts.at(-1)?.id ?? 0;
    const attempt = () => oracle.snapshot().attempts.find(({ id }) => id === previous + 1);
    host.__holdBitmapSource = source;
    const received = window.createImageBitmap(source);
    const started = attempt();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const stillHeld = attempt();
    // Always return the held native result, even if an observation is wrong.
    host.__holdBitmapSource = undefined;
    host.__releaseBitmapResult?.();
    const bitmap = await received;
    const delivered = attempt();
    const output = new OffscreenCanvas(13, 11);
    const destination = output.getContext('2d')!;
    let rgba: number[];
    try {
      destination.drawImage(bitmap, 0, 0);
      rgba = Array.from(destination.getImageData(0, 0, 1, 1).data);
    } finally {
      bitmap.close();
      source.width = 0;
      source.height = 0;
      output.width = 0;
      output.height = 0;
      delete host.__releaseBitmapResult;
    }
    return { started, stillHeld, delivered, rgba, closed: attempt()?.closed };
  });
  expect(result.started).toMatchObject({ expectedOutputBytes: 13 * 11 * 4, outcome: 'pending', closed: false });
  expect(result.stillHeld).toMatchObject({ outcome: 'pending', closed: false });
  expect(result.delivered).toMatchObject({ outcome: 'resolved', closed: false });
  expect(result.rgba).toEqual([255, 0, 0, 255]);
  expect(result.closed).toBe(true);
});

const CASES = [
  { name: 'the same size', active: [1000, 800], parked: [1000, 800] },
  { name: 'larger', active: [500, 400], parked: [1000, 800] },
  { name: 'smaller', active: [1000, 800], parked: [500, 400] },
  { name: 'turned a quarter', active: [400, 1000], parked: [1000, 400] },
  { name: 'the same size with a text layer', active: [1000, 800], parked: [1000, 800], layers: 'text' },
  // The layer is made by hand and then repeated, half of the copies hidden.
  { name: 'full of large text layers', active: [1000, 800], parked: [1000, 800], layers: 'text', copies: 8 },
  { name: 'small, full of large text layers', active: [1000, 800], parked: [500, 400], layers: 'text', copies: 8 },
  { name: 'full of large shape layers', active: [1000, 800], parked: [1000, 800], layers: 'shape', copies: 8 },
] as const;

for (const ratio of [1, 2]) {
  test.describe(`at ${ratio}x`, () => {
    test.use({ deviceScaleFactor: ratio });
    for (const photos of CASES) {
      for (const way of ['switch', 'neighbor', 'shell'] as const) {
        test(`${way}: showing a photo that is ${photos.name} stays within its estimate`, async ({ page }, testInfo) => {
          test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
          await openPhotos(page, testInfo, photos);
          const result = await measureActivation(page, way, ratio, 'copies' in photos ? photos.copies : 0);
          await testInfo.attach('surfaces.json', {
            body: JSON.stringify(result, null, 2),
            contentType: 'application/json',
          });

          expect(result.outcome).toMatchObject({ ok: true });
          expect(result.bitmapProducers.pending).toBe(0);
          expect(result.allocated, result.log.join('\n')).toBeLessThanOrEqual(result.estimate);
          if ('copies' in photos) {
            // One for each copy at least, hidden ones included: at 1x a text shares its surface between photo and layer list.
            const drawn = result.log.filter((line) => line.startsWith('offscreen 0->')).length;
            expect(drawn, result.log.join('\n')).toBeGreaterThanOrEqual(photos.copies);
          }
          // The staging canvas and its copy at least: a meter that saw nothing would pass the line above.
          expect(result.allocated).toBeGreaterThan(result.shown);
        });
      }
    }
  });
}

/** The photo that is activated is B, opened first and parked; A is active on top of it. */
async function openPhotos(page: Page, testInfo: TestInfo, { active: a, parked: b, ...photo }: Photos) {
  // One init script installs both observers before app code, in a defined order.
  await page.addInitScript({
    content: `(${installSurfaceMeter.toString()})();\n(${installBitmapProducerOracle.toString()})();`,
  });
  await page.route('**/src/contexts/second-photo-open-admission.ts*', (route) =>
    route.fulfill({ status: 200, contentType: 'text/javascript', body: ADMISSION })
  );
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeAttached({ timeout: 60_000 });
  await page.evaluate(async () => {
    const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const [{ setExportMemoryPolicy }, { WorkspaceMemoryLedger }] = await Promise.all([
      import(at('/src/contexts/export-memory-gate.ts')),
      import(at('/src/engine/memory/architecture-workspace-memory-ledger.ts')),
    ]);
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(2 ** 31),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
  });
  const dir = testInfo.outputPath(`${a.join('x')}-${b.join('x')}`);
  await mkdir(dir, { recursive: true });
  const file = async (label: string, [width, height]: readonly [number, number], color: string) => {
    const target = path.join(dir, `${label}.png`);
    await sharp({ create: { width, height, channels: 4, background: color } })
      .png()
      .toFile(target);
    return target;
  };
  const first = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await first).setFiles(await file('b', b, '#3366cc'));
  await expect(page.getByTestId('header-file-menu-button')).toBeVisible();
  await expect.poll(() => cornerPixel(page)).toEqual([51, 102, 204, 255]);
  if (photo.layers === 'shape') {
    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.1);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.9, { steps: 5 });
    await page.mouse.up();
    await expect(getUndoButton(page)).toBeEnabled();
  }
  if (photo.layers === 'text') {
    await clickToolButton(page, 'text');
    const commit = page.getByRole('button', { name: 'Commit', exact: true });
    // The canvas may still be moving into place under the photo that was just opened, and a drag then opens no draft or loses it.
    await expect(async () => {
      const box = (await getWorkspaceCanvas(page).boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.35);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.6, { steps: 5 });
      await page.mouse.up();
      await commit.click({ timeout: 2000 });
      await expect(getUndoButton(page)).toBeEnabled({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
  }
  const second = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-add-photo-button').click();
  await (await second).setFiles(await file('a', a, '#cc6633'));
  await expect(page.getByRole('tab')).toHaveCount(2);
  await expect.poll(() => cornerPixel(page)).toEqual([204, 102, 51, 255]);
}

/** The photos are one flat colour each, so a corner tells which one is drawn, whatever lies in the middle. */
const cornerPixel = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((canvas) =>
    Array.from((canvas as HTMLCanvasElement).getContext('2d')!.getImageData(2, 2, 1, 1).data)
  );

const ADMISSION = `
import { admitPngOpen } from '/src/engine/memory/open-admission.ts';
import { getWorkspaceLedger } from '/src/contexts/open-admission-gate.ts';
export const hasSecondPhotoOpenAdmission = () => getWorkspaceLedger() !== null;
export const isSecondPhotoOpenFeatureEnabled = () => true;
export async function reserveSecondPhotoOpen(file) {
  const ledger = getWorkspaceLedger();
  const header = new Uint8Array(await file.slice(0, 33).arrayBuffer());
  return { ...admitPngOpen(header, ledger, { peakExtraBytes: 0 }), isCurrent: () => true };
}
`;

/**
 * `allocated` is the peak over what was held before, plus the display canvases on screen then, which the estimate counts because
 * nothing else does. `shown` is those canvases alone, or for the shell the photo's own four.
 */
async function measureActivation(
  page: Page,
  way: 'switch' | 'neighbor' | 'shell',
  pixelRatio: number,
  copyCount: number
) {
  return page.evaluate(
    async ({ how, ratio, copies }) => {
      // No control for the shell exists yet, so the workspace is taken from the React tree that owns it.
      const root = document.getElementById('root')!;
      const key = Object.keys(root).find((name) => name.startsWith('__reactContainer$'))!;
      type Fiber = { memoizedProps?: { value?: unknown }; child: Fiber | null; sibling: Fiber | null };
      const find = (fiber: Fiber | null): Workspace | null => {
        for (let node = fiber; node; node = node.sibling) {
          const value = node.memoizedProps?.value as Workspace | undefined;
          if (value && typeof value === 'object' && 'activateFromShell' in value) return value;
          const inner = find(node.child);
          if (inner) return inner;
        }
        return null;
      };
      const workspace = find((root as unknown as Record<string, Fiber>)[key]!)!;
      const meter = (window as unknown as MeterWindow).__surfaceMeter;
      const oracle = (window as unknown as BitmapOracleWindow).__bitmapOracle;
      const { getWorkspaceLedger } = await import(
        new URL('/src/contexts/open-admission-gate.ts', window.location.origin).href
      );
      // Preserve the original observation interval for the surface estimate.
      // Neither elapsed time nor a quiet frame proves causal producer drainage.
      // This waits for the known reservation and already observed native calls;
      // owner-bound settlement requires the shared authority's receipt.
      const observe = async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 700));
        const deadline = performance.now() + 10_000;
        for (;;) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const observed = oracle.snapshot();
          const reservations = getWorkspaceLedger()?.snapshot().openReservations;
          if (reservations === 0 && observed.pending === 0) return;
          if (performance.now() >= deadline) {
            throw new Error(`Observed activation work still pending: ${JSON.stringify({ reservations, observed })}`);
          }
        }
      };
      const { shellActivationBytes, neighborActivationBytes } = await import(
        new URL('/src/contexts/activation-admission.ts', window.location.origin).href
      );
      const sizeOf = (canvas: HTMLCanvasElement) => canvas.width * canvas.height * 4;
      const display = () =>
        [...document.querySelectorAll<HTMLCanvasElement>('[data-testid="canvas-gesture-root"] canvas')]
          .map(sizeOf)
          .reduce((sum, bytes) => sum + bytes, 0);
      const { activeId, sessions } = workspace.workspace.getSnapshot();
      const { id: parked, data } = sessions.find((session) => session.id !== activeId)!;
      const layers = { ...data.layers };
      const drawn = Object.values(data.layers).find((layer) => layer.source?.kind === 'tool');
      for (let copy = 0; copy < copies; copy += 1) {
        const id = `copy-${copy}`;
        const pos = { x: 0, y: 0, ...data.totalSize };
        // A source and a text of its own, so nothing that is remembered about the first layer answers for a copy.
        layers[id] = {
          ...drawn!,
          id,
          name: id,
          order: 100 + copy,
          visible: copy % 2 === 0,
          pos,
          source: { ...drawn!.source!, args: { ...drawn!.source!.args, text: id } },
        };
      }
      const target = { ...data, layers };
      workspace.workspace.update(parked, { data: target });
      const main = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]')!;
      const outgoingSize = { width: main.width / ratio, height: main.height / ratio };
      const outgoing = { totalSize: outgoingSize, documentFrame: { x: 0, y: 0, ...outgoingSize } };
      await observe();
      let outcome: { ok: boolean };
      let before: number;
      let onScreen: number;
      let bitmapWindowAfterId: number;
      if (how === 'shell') {
        workspace.closeActiveWithoutNeighbor(activeId!);
        await observe();
        onScreen = display();
        before = meter.live;
        meter.reset();
        bitmapWindowAfterId = oracle.checkpoint();
        outcome = await workspace.activateFromShell(parked);
      } else {
        onScreen = display();
        before = meter.live;
        meter.reset();
        bitmapWindowAfterId = oracle.checkpoint();
        outcome =
          how === 'switch'
            ? await workspace.workspace.switchTo(parked)
            : await workspace.closePhoto(activeId!, async () => 'discard');
      }
      await observe();
      return {
        outcome,
        estimate: (how === 'shell'
          ? shellActivationBytes(target, ratio)
          : neighborActivationBytes(outgoing, target, ratio)) as number,
        allocated: meter.peak - before + onScreen,
        shown: how === 'shell' ? display() : onScreen,
        log: meter.log,
        bitmapProducers: oracle.snapshot(),
        bitmapWindowAfterId,
        observationOnly: true,
      };
    },
    { how: way, ratio: pixelRatio, copies: copyCount }
  );
}
