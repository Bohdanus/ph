import { writePsdBuffer, type Layer } from 'ag-psd';
import { expect, test, type Page } from './fixtures/extended-test';
import { DECODED_RGBA_UPLOAD_12MP_TEST_TIMEOUT_MS } from './helpers/timeouts';

// PEWORK-2089 and PEWORK-2090: validated decoder pixels reach the canvas through a view, not a second RGBA copy.

/** Opaque, partial and transparent pixels in blocks, so a large file stays small and no two axes look alike. */
function blocks(width: number, height: number, seed: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  const alphas = [255, 128, 1, 0, 200];
  const edge = width > 100 ? 64 : 3;
  const rowBytes = width * 4;
  for (let y = 0; y < height; y += edge) {
    const by = Math.floor(y / edge);
    const rowStart = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const bx = Math.floor(x / edge);
      const offset = rowStart + x * 4;
      data[offset] = (37 * bx + seed) & 255;
      data[offset + 1] = (91 * by + 7) & 255;
      data[offset + 2] = (bx * by + 101) & 255;
      data[offset + 3] = alphas[(bx + 2 * by + seed) % 5]!;
    }
    const bandEnd = Math.min(y + edge, height);
    for (let row = y + 1; row < bandEnd; row++) {
      data.copyWithin(row * rowBytes, rowStart, rowStart + rowBytes);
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

test('the raster bridge gives the image the copied upload gave, for views it takes and views it copies', async ({
  page,
}) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const outcomes = await page.evaluate(async () => {
    const load = new Function('return import("/src/contexts/raster-utils.ts")') as () => Promise<{
      imageDataToImage: (image: object, message: string) => Promise<HTMLImageElement>;
    }>;
    const { imageDataToImage } = await load();
    // 3 x 2 and asymmetric, with opaque, partial and transparent pixels.
    const pixels = [200, 100, 50, 128, 10, 20, 30, 1, 40, 50, 60, 0, 70, 80, 90, 255, 250, 3, 77, 200, 5, 250, 9, 64];
    const viewOf = (buffer: ArrayBufferLike) => {
      const view = new Uint8Array(buffer as ArrayBuffer, 4, 24);
      view.set(pixels);
      return view;
    };
    const Resizable = ArrayBuffer as unknown as new (length: number, options: object) => ArrayBuffer;
    const cases: [string, Uint8Array, boolean?][] = [
      ['offset view', viewOf(new ArrayBuffer(32))],
      ['shared', viewOf(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer)],
      ['resizable', viewOf(new Resizable(32, { maxByteLength: 64 }))],
      ['no constructor', viewOf(new ArrayBuffer(32)), true],
      ['short', new Uint8Array(pixels.slice(0, 20))],
    ];
    const read = (image: HTMLImageElement) => {
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      return `${image.width}x${image.height} ${context.getImageData(0, 0, canvas.width, canvas.height).data}`;
    };
    const copiedUpload = async (data: ArrayLike<number>) => {
      const canvas = document.createElement('canvas');
      canvas.width = 3;
      canvas.height = 2;
      const context = canvas.getContext('2d')!;
      const target = context.createImageData(3, 2);
      target.data.set(data);
      context.putImageData(target, 0, 0);
      const image = new Image();
      image.src = canvas.toDataURL('image/png');
      await image.decode();
      return read(image);
    };
    const createImageData = CanvasRenderingContext2D.prototype.createImageData;
    const results = [];
    for (const [name, data, withoutConstructor] of cases) {
      const expected = await copiedUpload(data);
      let allocations = 0;
      CanvasRenderingContext2D.prototype.createImageData = function (
        this: CanvasRenderingContext2D,
        ...args: unknown[]
      ) {
        const image = Reflect.apply(createImageData, this, args) as ImageData;
        if (image.width === 3 && image.height === 2) allocations++;
        return image;
      };
      const native = window.ImageData;
      if (withoutConstructor) window.ImageData = undefined as unknown as typeof ImageData;
      let pending;
      try {
        pending = imageDataToImage({ data, width: 3, height: 2 }, 'failed');
      } finally {
        window.ImageData = native;
        CanvasRenderingContext2D.prototype.createImageData = createImageData;
      }
      // The upload is over once the call returns: a later write must not reach the image.
      data.fill(0);
      results.push({ name, allocations, matches: read(await pending) === expected });
    }
    return results;
  });

  expect(outcomes).toEqual([
    { name: 'offset view', allocations: 0, matches: true },
    { name: 'shared', allocations: 1, matches: true },
    { name: 'resizable', allocations: 1, matches: true },
    { name: 'no constructor', allocations: 1, matches: true },
    { name: 'short', allocations: 1, matches: true },
  ]);
});

/** Encodes a partly transparent canvas, opens the file, and rebuilds the previous route from the uploaded bytes. */
async function openCodecBesideCopiedUpload(page: Page, codec: 'bmp' | 'avif', columns: number, rows: number) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  return page.evaluate(
    async ({ format, width, height, edge, pattern }) => {
      const load = new Function('path', 'return import(path)') as (
        path: string
      ) => Promise<Record<string, (input: unknown) => Promise<unknown>>>;
      const utils = await load(`/src/contexts/${format}-utils.ts`);
      const encode = utils[format === 'bmp' ? 'encodeBmp' : 'encodeAvif'];
      const open = utils[format === 'bmp' ? 'loadBmpFile' : 'loadAvifFile'];
      const painted = document.createElement('canvas');
      painted.width = width;
      painted.height = height;
      const paint = painted.getContext('2d')!;
      // The same blocks as the PSD fixtures, painted in the page so that no large array crosses into it.
      for (let y = 0; y < height; y += edge) {
        for (let x = 0; x < width; x += edge) {
          const [r, g, b, a] = pattern[(x / edge + 2 * (y / edge)) % pattern.length];
          paint.fillStyle = `rgba(${r},${g},${b},${a / 255})`;
          paint.fillRect(x, y, edge, edge);
        }
      }
      const file = await encode(painted);

      const proto = CanvasRenderingContext2D.prototype;
      const { createImageData, putImageData } = proto;
      let allocations = 0;
      let uploaded: Uint8ClampedArray | undefined;
      proto.createImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        const image = Reflect.apply(createImageData, this, args) as ImageData;
        if (image.width === width && image.height === height) allocations++;
        return image;
      };
      proto.putImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        const image = args[0] as ImageData;
        if (image.width === width && image.height === height) uploaded = image.data.slice();
        Reflect.apply(putImageData, this, args);
      };
      let opened: HTMLImageElement;
      try {
        opened = (await open(file)) as HTMLImageElement;
      } finally {
        proto.createImageData = createImageData;
        proto.putImageData = putImageData;
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      const target = context.createImageData(width, height);
      target.data.set(uploaded!);
      context.putImageData(target, 0, 0);
      const copied = new Image();
      copied.src = canvas.toDataURL('image/png');
      await copied.decode();

      const read = (image: HTMLImageElement) => {
        context.clearRect(0, 0, width, height);
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, width, height).data;
      };
      const expected = read(copied);
      const actual = read(opened);
      let differences = 0;
      let partial = 0;
      let transparent = 0;
      for (let i = 0; i < expected.length; i++) {
        if (actual[i] !== expected[i]) differences++;
        if (i % 4 !== 3) continue;
        if (actual[i] === 0) transparent++;
        else if (actual[i] < 255) partial++;
      }
      return {
        size: [opened.width, opened.height],
        allocations,
        differences,
        partial: partial > 0,
        transparent: transparent > 0,
      };
    },
    {
      format: codec,
      width: columns,
      height: rows,
      edge: columns > 100 ? 64 : 1,
      pattern: [
        [200, 100, 50, 255],
        [10, 220, 30, 128],
        [40, 50, 240, 0],
        [250, 3, 77, 200],
        [5, 250, 9, 64],
      ],
    }
  );
}

for (const { format, width, height } of [
  { format: 'bmp', width: 7, height: 5 },
  { format: 'avif', width: 7, height: 5 },
  { format: 'bmp', width: 4000, height: 3000 },
] as const) {
  test(`a ${width} x ${height} ${format.toUpperCase()} opens to the copied upload's pixels with no second copy`, async ({
    page,
  }) => {
    if (width > 100) test.setTimeout(DECODED_RGBA_UPLOAD_12MP_TEST_TIMEOUT_MS);

    const outcome = await openCodecBesideCopiedUpload(page, format, width, height);

    expect(outcome).toEqual({
      size: [width, height],
      allocations: 0,
      differences: 0,
      partial: true,
      transparent: true,
    });
  });
}
