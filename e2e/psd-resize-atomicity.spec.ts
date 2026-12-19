import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writePsdBuffer } from 'ag-psd';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

const surfaces = ['workspace-canvas', 'tool-overlay-canvas', 'rect-overlay-canvas'] as const;
const dimensions = ['width', 'height'] as const;
const importedPixel = [29, 201, 77, 255];
const newSize = { width: 80, height: 40 };
type Surface = (typeof surfaces)[number];
type CanvasDimension = (typeof dimensions)[number];
type ProbeState = {
  armed: boolean;
  target: string;
  dimension: CanvasDimension;
  fired: boolean;
  reported: boolean;
  error: string;
  track: boolean;
  created: number;
  closed: number;
};
declare global {
  interface Window {
    __pework630: ProbeState;
  }
}

function makePsd() {
  const { width, height } = newSize;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(importedPixel, i);
  return writePsdBuffer({
    width,
    height,
    children: [{ name: 'Sentinel', left: 0, top: 0, right: width, bottom: height, imageData: { width, height, data } }],
  });
}

async function installHooks(page: Page) {
  await page.addInitScript(() => {
    const s: ProbeState = {
      armed: false,
      target: '',
      dimension: 'width',
      fired: false,
      reported: false,
      error: '',
      track: false,
      created: 0,
      closed: 0,
    };
    window.__pework630 = s;
    for (const dimension of ['width', 'height'] as const) {
      const d = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, dimension)!;
      Object.defineProperty(HTMLCanvasElement.prototype, dimension, {
        ...d,
        set(value: number) {
          const previous = d.get!.call(this);
          d.set!.call(this, value);
          if (
            s.armed &&
            !s.fired &&
            s.target === (this as HTMLCanvasElement).dataset.testid &&
            s.dimension === dimension &&
            previous !== value
          ) {
            s.fired = true;
            throw new Error('injected-after-native-set');
          }
        },
      });
    }
    const error = console.error.bind(console);
    console.error = (...args: unknown[]) => {
      if (args[0] === 'Failed to open file:' || args[0] === 'Unable to open document') {
        s.reported = true;
        s.error = String(args[1] ?? '');
      } else error(...args);
    };
    const tracked = new WeakSet<ImageBitmap>();
    const create = window.createImageBitmap.bind(window);
    Object.defineProperty(window, 'createImageBitmap', {
      configurable: true,
      value: (...args: Parameters<typeof createImageBitmap>) =>
        create(...args).then((bitmap) => {
          if (s.track) {
            s.created += 1;
            tracked.add(bitmap);
          }
          return bitmap;
        }),
    });
    const close = ImageBitmap.prototype.close;
    Object.defineProperty(ImageBitmap.prototype, 'close', {
      configurable: true,
      value(this: ImageBitmap) {
        if (tracked.has(this)) s.closed += 1;
        return close.call(this);
      },
    });
  });
}

async function openFile(page: Page, file: string) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await acceptDiscardPromptIfPresent(page);
  await (await chooser).setFiles(file);
}

async function prepareOldDocument(page: Page, testInfo: TestInfo) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await openFile(page, path.join(testInfo.config.rootDir, 'fixtures/split-half-red-blue.png'));
  await expect
    .poll(() => getWorkspaceCanvas(page).evaluate((c: HTMLCanvasElement) => [c.width, c.height]))
    .toEqual([128, 128]);
  await expect
    .poll(() =>
      getWorkspaceCanvas(page).evaluate((c: HTMLCanvasElement) => [
        ...c.getContext('2d')!.getImageData(20, 20, 1, 1).data,
      ])
    )
    .toEqual([255, 0, 0, 255]);
}

async function psdPath(testInfo: TestInfo) {
  const file = testInfo.outputPath('pework-630-incoming.psd');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, makePsd());
  return file;
}

async function readSurfaces(page: Page) {
  return page.evaluate(
    (ids: readonly string[]) =>
      Object.fromEntries(
        ids.map((id) => {
          const c = document.querySelector<HTMLCanvasElement>(`[data-testid="${id}"]`)!;
          const ctx = c.getContext('2d')!;
          const p = [...ctx.getImageData(4, 4, 1, 1).data];
          const t = ctx.getTransform();
          return [
            id,
            {
              width: c.width,
              height: c.height,
              pixel: p,
              alpha: ctx.globalAlpha,
              transform: [t.a, t.b, t.c, t.d, t.e, t.f],
            },
          ];
        })
      ),
    surfaces
  );
}

async function seed(page: Page) {
  const savedTransforms = await page.evaluate(
    (ids: readonly string[]) =>
      Object.fromEntries(
        ids.map((id, i) => {
          const c = document.querySelector<HTMLCanvasElement>('[data-testid="' + id + '"]')!;
          const ctx = c.getContext('2d')!;
          const t = ctx.getTransform();
          const saved = [t.a, t.b, t.c, t.d, t.e, t.f];
          ctx.fillStyle = 'rgb(' + (20 + i * 40) + ',' + (80 + i * 30) + ',' + (190 - i * 40) + ')';
          ctx.fillRect(2, 2, 2, 2);
          ctx.save();
          ctx.translate(1 + i, 2 + i);
          ctx.globalAlpha = 0.5;
          ctx.beginPath();
          ctx.rect(0, 0, 1, 1);
          ctx.clip();
          return [id, saved];
        })
      ),
    surfaces
  );
  return { snapshots: await readSurfaces(page), savedTransforms };
}

async function openPsd(page: Page, testInfo: TestInfo) {
  await openFile(page, await psdPath(testInfo));
}

async function startCrossOriginImageServer(testInfo: TestInfo) {
  const image = await readFile(path.join(testInfo.config.rootDir, 'fixtures/split-half-red-blue.png'));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'image/png' });
    response.end(image);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Cross-origin image server did not bind a TCP port');
  return {
    url: 'http://127.0.0.1:' + address.port + '/fixture.png',
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

test.describe('PEWORK-630 PSD import canvas resize', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });
  test.use({ deviceScaleFactor: 2 });

  for (const target of surfaces) {
    for (const dimension of dimensions) {
      test(`preserves outgoing pixels after post-mutation ${dimension} failure on ${target}`, async ({
        page,
      }, testInfo) => {
        await installHooks(page);
        await prepareOldDocument(page, testInfo);
        const before = await seed(page);
        const cursor = await getWorkspaceCanvas(page).getAttribute('data-presentation-paint-cursor');
        await page.evaluate(
          ({
            target: selectedTarget,
            dimension: selectedDimension,
          }: {
            target: Surface;
            dimension: CanvasDimension;
          }) => {
            const s = window.__pework630;
            s.target = selectedTarget;
            s.dimension = selectedDimension;
            s.track = true;
            s.armed = true;
          },
          { target, dimension }
        );
        await openPsd(page, testInfo);
        await expect.poll(() => page.evaluate(() => window.__pework630.reported)).toBe(true);
        const after = await readSurfaces(page);
        const s = await page.evaluate(() => window.__pework630);
        expect(s.fired).toBe(true);
        expect(s.error).toContain('injected-after-native-set');
        expect(await getWorkspaceCanvas(page).getAttribute('data-presentation-paint-cursor')).toBe(cursor);
        expect({ created: s.created, closed: s.closed }).toEqual({ created: 1, closed: 1 });
        const changed = surfaces.filter((id) => JSON.stringify(after[id]) !== JSON.stringify(before.snapshots[id]));
        expect(changed).toEqual([]);
        const preserved = await page.evaluate(
          (ids: readonly string[]) =>
            ids.map((id) => {
              const c = document.querySelector<HTMLCanvasElement>('[data-testid="' + id + '"]')!;
              const ctx = c.getContext('2d')!;
              const before = [...ctx.getImageData(20, 20, 1, 1).data];
              ctx.save();
              ctx.setTransform(1, 0, 0, 1, 0, 0);
              ctx.fillStyle = '#ffffff';
              ctx.globalAlpha = 1;
              ctx.fillRect(20, 20, 1, 1);
              const after = [...ctx.getImageData(20, 20, 1, 1).data];
              ctx.restore();
              ctx.restore();
              const t = ctx.getTransform();
              return { clipped: before.every((v, i) => v === after[i]), restored: [t.a, t.b, t.c, t.d, t.e, t.f] };
            }),
          surfaces
        );
        expect(preserved).toEqual(surfaces.map((id) => ({ clipped: true, restored: before.savedTransforms[id] })));
      });
    }
  }

  test('preserves origin-unclean state when a canvas resize fails', async ({ page }, testInfo) => {
    await installHooks(page);
    await prepareOldDocument(page, testInfo);
    const origin = await startCrossOriginImageServer(testInfo);
    try {
      const wasTainted = await page.evaluate(async (url: string) => {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]')!;
        canvas.getContext('2d')!.drawImage(image, 0, 0);
        try {
          canvas.getContext('2d')!.getImageData(0, 0, 1, 1);
          return false;
        } catch (error) {
          return error instanceof DOMException && error.name === 'SecurityError';
        }
      }, origin.url);
      expect(wasTainted).toBe(true);
      await page.evaluate(() => {
        const s = window.__pework630;
        s.target = 'workspace-canvas';
        s.dimension = 'width';
        s.track = true;
        s.armed = true;
      });
      await openPsd(page, testInfo);
      await expect.poll(() => page.evaluate(() => window.__pework630.reported)).toBe(true);
      const state = await page.evaluate(() => window.__pework630);
      expect(state.fired).toBe(true);
      expect(state.error).toContain('injected-after-native-set');
      expect({ created: state.created, closed: state.closed }).toEqual({ created: 1, closed: 1 });
      const remainsTainted = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]')!;
        try {
          canvas.getContext('2d')!.getImageData(0, 0, 1, 1);
          return false;
        } catch (error) {
          return error instanceof DOMException && error.name === 'SecurityError';
        }
      });
      expect(remainsTainted).toBe(true);
    } finally {
      await origin.close();
    }
  });

  test('successful import presents incoming pixels and retains its owned bitmap', async ({ page }, testInfo) => {
    await installHooks(page);
    await prepareOldDocument(page, testInfo);
    await seed(page);
    await page.evaluate(() => {
      window.__pework630.track = true;
    });
    await openPsd(page, testInfo);
    const canvas = getWorkspaceCanvas(page);
    await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => [c.width, c.height])).toEqual([160, 80]);
    await expect
      .poll(() => canvas.evaluate((c: HTMLCanvasElement) => [...c.getContext('2d')!.getImageData(20, 20, 1, 1).data]))
      .toEqual(importedPixel);
    const after = await readSurfaces(page);
    for (const id of surfaces) expect([after[id].width, after[id].height], id).toEqual([160, 80]);
    const s = await page.evaluate(() => window.__pework630);
    expect({ fired: s.fired, created: s.created, closed: s.closed }).toEqual({ fired: false, created: 1, closed: 0 });
  });
});
