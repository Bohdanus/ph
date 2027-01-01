import { writePsdBuffer, type Layer } from 'ag-psd';
import { expect, test, type Page } from './fixtures/extended-test';
import { DECODED_RGBA_UPLOAD_12MP_TEST_TIMEOUT_MS } from './helpers/timeouts';

// PEWORK-2089: validated decoder pixels reach the canvas through a view, not a second RGBA copy.

/** Opaque, partial and transparent pixels in blocks, so a large file stays small and no two axes look alike. */
function blocks(width: number, height: number, seed: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  const alphas = [255, 128, 1, 0, 200];
  const edge = width > 100 ? 64 : 3;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const bx = Math.floor(x / edge);
      const by = Math.floor(y / edge);
      data.set(
        [(37 * bx + seed) & 255, (91 * by + 7) & 255, (bx * by + 101) & 255, alphas[(bx + 2 * by + seed) % 5]],
        (y * width + x) * 4
      );
    }
  }
  return { width, height, data };
}

/**
 * Opens the file with `loadPsd` and, for each imported layer, uploads the decoder's own bytes the previous way
 * (`createImageData`, `data.set`) beside it. `sizes` picks the decoder's and the importer's calls out of any the
 * app makes meanwhile.
 */
async function openBesideCopiedUpload(page: Page, file: Buffer, sizes: string[]) {
  await page.route('**/__decoded-rgba.psd', (route) =>
    route.fulfill({ body: file, contentType: 'application/octet-stream' })
  );
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  return page.evaluate(async (wanted) => {
    const load = new Function('return import("/src/contexts/psd-utils.ts")') as () => Promise<{
      loadPsd: (
        buffer: ArrayBuffer
      ) => Promise<{ layers: Record<string, { name: string; bitmap: HTMLCanvasElement }> }>;
    }>;
    const { loadPsd } = await load();
    const buffer = await (await fetch('/__decoded-rgba.psd')).arrayBuffer();
    const proto = CanvasRenderingContext2D.prototype;
    const createImageData = proto.createImageData;
    const putImageData = proto.putImageData;
    const allocated: ImageData[] = [];
    const uploaded: { image: ImageData; before: Uint8ClampedArray }[] = [];
    const isWanted = ({ width, height }: ImageData) => wanted.includes(`${width}x${height}`);
    proto.createImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      const image = Reflect.apply(createImageData, this, args) as ImageData;
      if (isWanted(image)) allocated.push(image);
      return image;
    };
    proto.putImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      const image = args[0] as ImageData;
      if (isWanted(image)) uploaded.push({ image, before: image.data.slice() });
      Reflect.apply(putImageData, this, args);
    };
    let layers;
    try {
      ({ layers } = await loadPsd(buffer));
    } finally {
      proto.createImageData = createImageData;
      proto.putImageData = putImageData;
    }
    const read = (canvas: HTMLCanvasElement) =>
      canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    const differences = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
      let count = Math.abs(a.length - b.length);
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++;
      return count;
    };
    const results = Object.values(layers).map(({ name, bitmap }, index) => {
      const { image, before } = uploaded[index];
      const copied = document.createElement('canvas');
      copied.width = bitmap.width;
      copied.height = bitmap.height;
      const context = copied.getContext('2d')!;
      const target = context.createImageData(bitmap.width, bitmap.height);
      target.data.set(before);
      context.putImageData(target, 0, 0);
      const differsFromCopiedUpload = differences(read(bitmap), read(copied));
      // Chrome moves a large canvas off the GPU once it has been read, which rounds partial alpha differently.
      // Read it until it has settled, so that only a write to the source could change it below.
      read(bitmap);
      const settled = read(bitmap);
      const result = {
        name,
        uploadsDecoderBuffer: image.data.buffer === allocated[index]?.data.buffer,
        sourceChanged: differences(image.data, before),
        differsFromCopiedUpload,
        changedBySourceWrite: 0,
        partial: 0,
        transparent: 0,
      };
      for (let i = 3; i < settled.length; i += 4) {
        if (settled[i] === 0) result.transparent++;
        else if (settled[i] < 255) result.partial++;
      }
      image.data.fill(77);
      result.changedBySourceWrite = differences(settled, read(bitmap));
      return result;
    });
    return { allocations: allocated.length, uploads: uploaded.length, results };
  }, sizes);
}

function expectViewUpload(outcome: Awaited<ReturnType<typeof openBesideCopiedUpload>>, names: string[]) {
  // The decoder's own `ImageData` is the only full buffer per raster.
  expect([outcome.allocations, outcome.uploads]).toEqual([names.length, names.length]);
  expect(outcome.results.map((result) => result.name)).toEqual(names);
  for (const result of outcome.results) {
    expect(result, result.name).toMatchObject({
      uploadsDecoderBuffer: true,
      sourceChanged: 0,
      differsFromCopiedUpload: 0,
      changedBySourceWrite: 0,
    });
    expect(result.partial, result.name).toBeGreaterThan(0);
    expect(result.transparent, result.name).toBeGreaterThan(0);
  }
}

test('a layered PSD uploads the decoder bytes with the pixels the copied upload gave', async ({ page }) => {
  const children: Layer[] = [
    { name: 'bottom', left: 0, top: 0, imageData: blocks(31, 17, 0) },
    { name: 'middle', left: 5, top: -3, imageData: blocks(23, 29, 1) },
    { name: 'top', left: -2, top: 4, imageData: blocks(19, 13, 2) },
  ];
  const file = writePsdBuffer({ width: 41, height: 37, children }, { noBackground: true });

  const outcome = await openBesideCopiedUpload(page, file, ['31x17', '23x29', '19x13']);

  expectViewUpload(outcome, ['bottom', 'middle', 'top']);
});

test('the composite of a PSD without leaf layers uploads the same way', async ({ page }) => {
  const file = writePsdBuffer(
    { width: 43, height: 27, children: [{ name: 'empty group', children: [] }], imageData: blocks(43, 27, 3) },
    { noBackground: true }
  );

  const outcome = await openBesideCopiedUpload(page, file, ['43x27']);

  expectViewUpload(outcome, ['Composite']);
});

test('two 12 megapixel PSD layers upload without a second copy of either', async ({ page }) => {
  test.setTimeout(DECODED_RGBA_UPLOAD_12MP_TEST_TIMEOUT_MS);
  const size = { width: 4000, height: 3000 };
  const children: Layer[] = [
    { name: 'lower', left: 0, top: 0, imageData: blocks(size.width, size.height, 0) },
    { name: 'upper', left: 0, top: 0, imageData: blocks(size.width, size.height, 2) },
  ];
  const file = writePsdBuffer({ ...size, children }, { noBackground: true });

  const outcome = await openBesideCopiedUpload(page, file, ['4000x3000']);

  expectViewUpload(outcome, ['lower', 'upper']);
});

test('offset views upload in place, and views ImageData cannot take are copied, with the same pixels', async ({
  page,
}) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const outcomes = await page.evaluate(async () => {
    const load = new Function('return import("/src/contexts/raster-utils.ts")') as () => Promise<{
      putRgbaPixels: (context: CanvasRenderingContext2D, image: object) => void;
    }>;
    const { putRgbaPixels } = await load();
    const pixels = [200, 100, 50, 128, 10, 20, 30, 1, 40, 50, 60, 0, 70, 80, 90, 255];
    const viewOf = (buffer: ArrayBufferLike, Kind: Uint8ArrayConstructor | Uint8ClampedArrayConstructor) => {
      const view = new Kind(buffer as ArrayBuffer, 4, 16);
      view.set(pixels);
      return view;
    };
    const Resizable = ArrayBuffer as unknown as new (length: number, options: object) => ArrayBuffer;
    const cases: [string, ArrayBufferView, boolean?][] = [
      ['offset Uint8Array', viewOf(new ArrayBuffer(24), Uint8Array)],
      ['offset Uint8ClampedArray', viewOf(new ArrayBuffer(24), Uint8ClampedArray)],
      ['shared', viewOf(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer, Uint8Array)],
      ['resizable', viewOf(new Resizable(24, { maxByteLength: 48 }), Uint8Array)],
      ['no constructor', viewOf(new ArrayBuffer(24), Uint8Array), true],
    ];
    const context2d = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      return canvas.getContext('2d')!;
    };
    const read = (context: CanvasRenderingContext2D) => Array.from(context.getImageData(0, 0, 2, 2).data);
    const previous = context2d();
    const target = previous.createImageData(2, 2);
    target.data.set(pixels);
    previous.putImageData(target, 0, 0);
    const expected = read(previous);
    return cases.map(([name, data, withoutConstructor]) => {
      const context = context2d();
      let allocations = 0;
      let sameBuffer = false;
      const { createImageData, putImageData } = context;
      context.createImageData = ((...args: unknown[]) => {
        allocations++;
        return Reflect.apply(createImageData, context, args) as ImageData;
      }) as CanvasRenderingContext2D['createImageData'];
      context.putImageData = ((...args: unknown[]) => {
        sameBuffer = (args[0] as ImageData).data.buffer === data.buffer;
        Reflect.apply(putImageData, context, args);
      }) as CanvasRenderingContext2D['putImageData'];
      const native = window.ImageData;
      if (withoutConstructor) window.ImageData = undefined as unknown as typeof ImageData;
      try {
        putRgbaPixels(context, { data, width: 2, height: 2 });
      } finally {
        window.ImageData = native;
      }
      return { name, allocations, sameBuffer, matches: String(read(context)) === String(expected) };
    });
  });

  expect(outcomes).toEqual([
    { name: 'offset Uint8Array', allocations: 0, sameBuffer: true, matches: true },
    { name: 'offset Uint8ClampedArray', allocations: 0, sameBuffer: true, matches: true },
    { name: 'shared', allocations: 1, sameBuffer: false, matches: true },
    { name: 'resizable', allocations: 1, sameBuffer: false, matches: true },
    { name: 'no constructor', allocations: 1, sameBuffer: false, matches: true },
  ]);
});
