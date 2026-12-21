import sharp from 'sharp';
import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';

type Probe = {
  active: boolean;
  reads: number;
  created: Map<string, Blob>;
  revoked: string[];
  images: Map<string, HTMLImageElement>;
};

type ProbedWindow = Window & { __pngOpenProbe: Probe };

// Transparent pixels are zeroed by canvas; opaque and half-alpha primaries
// remain exact through PNG decoding and canvas premultiplication.
const colors = [
  [255, 0, 0, 255],
  [0, 0, 0, 0],
  [0, 0, 255, 255],
  [0, 255, 0, 128],
  [0, 0, 0, 0],
  [0, 255, 255, 255],
  [255, 255, 0, 255],
  [0, 0, 0, 0],
  [255, 0, 255, 255],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
];
const width = 64;
const height = 48;
const pixels = Array.from({ length: width * height }, (_, i) => {
  const x = i % width;
  const y = Math.floor(i / width);
  return colors[Math.floor(y / 16) * 4 + Math.floor(x / 16)];
}).flat();

test.use({ deviceScaleFactor: 1 });

test('opens a transparent PNG through a released blob URL without base64', async ({ page }) => {
  const png = await sharp(Buffer.from(pixels), {
    raw: { width, height, channels: 4 },
  })
    .png({ palette: false })
    .toBuffer();

  await page.addInitScript(() => {
    const probe: Probe = { active: false, reads: 0, created: new Map(), revoked: [], images: new Map() };
    (window as unknown as ProbedWindow).__pngOpenProbe = probe;
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (source) => {
      const url = create(source);
      if (probe.active && source instanceof Blob && source.type === 'image/png') probe.created.set(url, source);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      if (probe.active) probe.revoked.push(url);
      revoke(url);
    };
    const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      ...src,
      set(this: HTMLImageElement, value: string) {
        if (probe.active && probe.created.has(value)) probe.images.set(value, this);
        src.set!.call(this, value);
      },
    });
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (blob: Blob) {
      if (probe.active) probe.reads++;
      return read.call(this, blob);
    };
  });

  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as ProbedWindow).__pngOpenProbe.active = true;
  });
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await acceptDiscardPromptIfPresent(page);
  await (await chooser).setFiles({ name: 'transparent-asymmetric.png', mimeType: 'image/png', buffer: png });

  await expect
    .poll(() =>
      page.evaluate(() => {
        const p = (window as unknown as ProbedWindow).__pngOpenProbe;
        return [...p.images].some(
          ([url, image]) => p.revoked.includes(url) && image.complete && image.naturalWidth === 64
        );
      })
    )
    .toBe(true);
  await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-width', '64');
  await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-height', '48');

  const result = await page.evaluate(() => {
    const p = (window as unknown as ProbedWindow).__pngOpenProbe;
    p.active = false;
    const [url, image] = [...p.images].find(([key, img]) => p.revoked.includes(key) && img.naturalWidth === 64)!;
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    return {
      width: canvas.width,
      height: canvas.height,
      pixels: Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data),
      reads: p.reads,
      created: p.created.size,
      revocations: p.revoked.filter((key) => key === url).length,
    };
  });
  expect(result).toEqual({ width, height, pixels, reads: 0, created: 1, revocations: 1 });
});
