/**
 * PEWORK-88 slice 7: presenting composites to a canvas from the REAL render worker, with no
 * readback on the present path. The page transfers a placeholder canvas's OffscreenCanvas to the
 * worker; the worker draws frames into it (WebGPU when it renders on the GPU, 2D on the CPU).
 *
 * The canvas is read back IN THE TEST ONLY: after the worker reports a present, the page waits
 * two animation frames and draws the placeholder into a 2D canvas, then `getImageData`. That
 * returns straight-alpha 8-bit sRGB. Expected values are the CPU reference (the same as every
 * earlier slice) converted with the display policy (display-encode.ts). Comparison is in
 * premultiplied 8-bit units, where the canvas stores the frame:
 *  - alpha: |A - a * 255| <= 1 (one quantization to 8 bits);
 *  - colour: |S * A / 255 - e * a * 255| <= 2, where S is the probed straight byte and e the
 *    encoded straight value. Budget: the canvas's 8-bit rounding (0.5), the probe's
 *    unpremultiply rounding (0.5), and on the 2D path the encoder's table (one straight step,
 *    at most one premultiplied step) or the 2D canvas's own premultiply rounding (0.5).
 * The test images have HDR (above 1) and negative straight RGB, and alpha 0, 1 and between, so
 * the clipping and transparent rules are exercised.
 *
 * Like the other worker specs, each test runs with WebGPU as the worker finds it (the path is
 * the worker probe's, not assumed) and with `navigator.gpu` hidden in the worker scope.
 */
import { expect, test } from './fixtures/extended-test';

const MODULES = {
  client: '/src/engine/workers/render-client.ts',
  ref: '/src/engine/backends/cpu/composite-reference.ts',
  encode: '/src/engine/backends/cpu/display-encode.ts',
};

type Img = { width: number; height: number; pixels: Float32Array };
type Tile = { tx: number; ty: number; content: Float32Array; tileId?: string; tileVersion?: number };
type TestData = { makeImage(): Img; tilesOf(img: Img): Tile[] };
type WorkerMode = 'as-found' | 'hide-gpu' | { loseAtPresents: number[] };
type Deviation = { colour: number; alpha: number; clippedHigh: number; clippedLow: number; transparent: number };
/** The parts of a composite outcome the page reads. */
type Outcome = {
  status: string;
  newerRevision?: number;
  frame?: {
    path: string;
    deviceGeneration: number;
    presented: boolean;
    afterCancel: boolean;
    pixels: Float32Array | null;
    stats: {
      tilesReferenced: number;
      gpu: { uploaded: number } | null;
      canvas: { context: string; presents: number; configurations: number } | null;
    };
  };
};
type Check = Deviation & {
  kind: string;
  status: string;
  path?: string;
  presented?: boolean;
  pixels: string;
  canvas: Record<string, unknown> | null | undefined;
  size: number[];
};
/** Installed on the page by `beforeEach`. */
type Helpers = {
  data(width: number, height: number, tileSize: number, seed: number): TestData;
  /** Random premultiplied tiles for a grid, with tile ids, made without a whole image. */
  idTiles(width: number, height: number, tileSize: number, seed: number, prefix: string): Tile[];
  /**
   * The render worker as the client would start it; or the same module with WebGPU hidden; or
   * with the device destroyed inside the worker right after the listed canvas textures are taken.
   */
  createWorker(mode: WorkerMode): unknown;
  nextFrame(): Promise<void>;
  /** TEST ONLY: the placeholder's pixels after two animation frames, straight-alpha 8-bit. */
  probe(canvas: HTMLCanvasElement): Promise<Uint8ClampedArray>;
  /** The largest deviation of probed bytes from the display policy applied to `pixels`. */
  compare(bytes: Uint8ClampedArray, pixels: Float32Array): Deviation;
};

const SCOPES = [
  { name: 'WebGPU as the worker finds it', hideGpu: false },
  { name: 'WebGPU hidden from the worker', hideGpu: true },
] as const;

const COLOUR_TOLERANCE = 2;
const ALPHA_TOLERANCE = 1;

test.describe('presenting from the render worker (PEWORK-88 slice 7)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(async (urls) => {
      const R = await import(/* @vite-ignore */ urls.ref);
      const E = await import(/* @vite-ignore */ urls.encode);
      const { defaultCreateWorker } = await import(/* @vite-ignore */ urls.client);
      const lcg = (seed0: number) => {
        let seed = seed0;
        return () => {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          return seed / 2 ** 32;
        };
      };
      const helpers: Helpers = {
        createWorker(mode) {
          if (mode === 'as-found') return defaultCreateWorker();
          // A static import runs the worker module (which installs its message handler) before
          // this body; the module reads navigator.gpu only when a composite needs a device.
          const entry = JSON.stringify(new URL('/src/engine/workers/render-worker.ts', location.href).href);
          const body =
            mode === 'hide-gpu'
              ? `Object.defineProperty(self.navigator, 'gpu', { value: undefined, configurable: true });`
              : `const devices = [];
const requestDevice = GPUAdapter.prototype.requestDevice;
GPUAdapter.prototype.requestDevice = async function (...args) {
  const device = await requestDevice.apply(this, args);
  devices.push(device);
  return device;
};
const getCurrentTexture = GPUCanvasContext.prototype.getCurrentTexture;
let calls = 0;
GPUCanvasContext.prototype.getCurrentTexture = function () {
  const texture = getCurrentTexture.call(this);
  if (${JSON.stringify(mode.loseAtPresents)}.includes(++calls)) devices.at(-1).destroy();
  return texture;
};`;
          const url = URL.createObjectURL(new Blob([`import ${entry};\n${body}`], { type: 'text/javascript' }));
          return new Worker(url, { type: 'module', name: 'ph-render-worker-wrapped' });
        },
        data(W, H, TS, seed) {
          const random = lcg(seed);
          return {
            makeImage() {
              const straight = new Float32Array(W * H * 4);
              for (let i = 0; i < straight.length; i += 4) {
                for (let c = 0; c < 3; c++) straight[i + c] = random() * 3.5 - 0.5;
                const roll = random();
                straight[i + 3] = roll < 0.15 ? 0 : roll > 0.85 ? 1 : random();
              }
              return { width: W, height: H, pixels: R.premultiply(straight) };
            },
            tilesOf(img) {
              return [...(R.splitIntoTiles(img, TS) as Map<string, Float32Array>)].map(([key, content]) => {
                const [tx, ty] = key.split(',').map(Number);
                return { tx, ty, content };
              });
            },
          };
        },
        idTiles(W, H, TS, seed, prefix) {
          const random = lcg(seed);
          const tiles: Tile[] = [];
          for (let ty = 0; ty * TS < H; ty++) {
            for (let tx = 0; tx * TS < W; tx++) {
              const n = Math.min(TS, W - tx * TS) * Math.min(TS, H - ty * TS);
              const content = new Float32Array(n * 4);
              for (let i = 0; i < content.length; i += 4) {
                const a = random();
                for (let c = 0; c < 3; c++) content[i + c] = (random() * 1.5 - 0.25) * a;
                content[i + 3] = a;
              }
              tiles.push({ tx, ty, content, tileId: `${prefix}:${tx},${ty}`, tileVersion: 1 });
            }
          }
          return tiles;
        },
        nextFrame() {
          return new Promise((resolve) => {
            requestAnimationFrame(() => resolve());
          });
        },
        async probe(canvas) {
          await helpers.nextFrame();
          await helpers.nextFrame();
          const copy = document.createElement('canvas');
          copy.width = canvas.width;
          copy.height = canvas.height;
          const ctx = copy.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
          ctx.drawImage(canvas, 0, 0);
          return ctx.getImageData(0, 0, copy.width, copy.height).data;
        },
        compare(bytes, pixels) {
          const exact = E.displayPremultiplied(pixels) as Float32Array;
          const d: Deviation = { colour: 0, alpha: 0, clippedHigh: 0, clippedLow: 0, transparent: 0 };
          if (bytes.length !== exact.length) return { ...d, colour: Infinity, alpha: Infinity };
          for (let i = 0; i < exact.length; i += 4) {
            const a = exact[i + 3];
            const A = bytes[i + 3];
            d.alpha = Math.max(d.alpha, Math.abs(A - a * 255));
            if (a === 0) d.transparent++;
            for (let c = 0; c < 3; c++) {
              if (a > 0 && pixels[i + c] / a > 1) d.clippedHigh++;
              if (a > 0 && pixels[i + c] < 0) d.clippedLow++;
              d.colour = Math.max(d.colour, Math.abs((bytes[i + c] * A) / 255 - exact[i + c] * 255));
            }
          }
          return d;
        },
      };
      (globalThis as unknown as { __pework88present: Helpers }).__pework88present = helpers;
    }, MODULES);
  });

  for (const scope of SCOPES) {
    test(`presents without a readback; the canvas matches the CPU reference under the display policy (${scope.name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(120_000);
      const run = await page.evaluate(
        async ({ urls, hideGpu }) => {
          const { RenderClient } = await import(/* @vite-ignore */ urls.client);
          const R = await import(/* @vite-ignore */ urls.ref);
          const h = (globalThis as unknown as { __pework88present: Helpers }).__pework88present;
          const W = 203;
          const H = 157;
          const TS = 64; // partial tiles on the right and bottom
          const grid = { width: W, height: H, tileSize: TS };
          const { makeImage, tilesOf } = h.data(W, H, TS, 7);
          const client = new RenderClient({
            sessionId: 'e2e',
            documentId: 'present',
            createWorker: () => h.createWorker(hideGpu ? 'hide-gpu' : 'as-found'),
          });
          const ready = await client.start();
          const report = await client.probeCapabilities();
          const expectedPath = report?.webgpu.status === 'available' ? 'gpu' : 'cpu';
          const placeholder = document.createElement('canvas');
          const attached = await client.attachCanvas(placeholder.transferControlToOffscreen());

          const checks: Check[] = [];
          const record = async (kind: string, outcome: Outcome, expected: Float32Array) => {
            const bytes = await h.probe(placeholder);
            checks.push({
              kind,
              status: outcome.status,
              path: outcome.frame?.path,
              presented: outcome.frame?.presented,
              pixels: outcome.frame ? (outcome.frame.pixels === null ? 'none' : 'sent') : 'n/a',
              canvas: outcome.frame?.stats.canvas,
              size: [placeholder.width, placeholder.height],
              ...h.compare(bytes, expected),
            });
          };

          const source = makeImage();
          let revision = 0;
          for (const [dx, dy] of [
            [0, 0],
            [37, -21],
          ]) {
            const out = await client.composite({
              revision: ++revision,
              grid,
              spec: { mode: 'translate', dx, dy, tiles: tilesOf(source) },
              output: { pixels: false, present: true },
            }).done;
            await record(`translate ${dx},${dy}`, out, R.translateClone(source, dx, dy).pixels);
          }
          const images = [makeImage(), makeImage(), makeImage()];
          const opacities = [1, 0.6, 0.85];
          const normal = await client.composite({
            revision: revision + 1,
            grid,
            spec: { mode: 'normal', layers: images.map((img, i) => ({ opacity: opacities[i], tiles: tilesOf(img) })) },
            output: { pixels: true, present: true },
          }).done;
          const expected = R.compositeNormal(
            W,
            H,
            images.map((image, i) => ({ image, opacity: opacities[i] }))
          ).pixels;
          await record('normal, 3 layers', normal, expected);
          const stats = client.stats();
          client.dispose();
          return { ready, attached, expectedPath, checks, stats };
        },
        { urls: MODULES, hideGpu: scope.hideGpu }
      );
      console.log(`PEWORK-88 present colour (${scope.name}): ${JSON.stringify(run)}`);
      await testInfo.attach('present-colour.json', {
        body: JSON.stringify(run, null, 2),
        contentType: 'application/json',
      });

      expect(run.ready).toBe(true);
      expect(run.attached).toBe(true);
      if (scope.hideGpu) expect(run.expectedPath).toBe('cpu');
      const context = run.expectedPath === 'gpu' ? 'webgpu' : '2d';
      run.checks.forEach((c, i) => {
        expect(c, c.kind).toMatchObject({ status: 'frame', path: run.expectedPath, presented: true, size: [203, 157] });
        expect(c.canvas, c.kind).toMatchObject({ context, presents: i + 1 });
        expect(c.alpha, c.kind).toBeLessThanOrEqual(ALPHA_TOLERANCE);
        expect(c.colour, c.kind).toBeLessThanOrEqual(COLOUR_TOLERANCE);
        // The policy's clipping and transparency rules were exercised.
        expect(c.clippedHigh, c.kind).toBeGreaterThan(0);
        expect(c.clippedLow, c.kind).toBeGreaterThan(0);
        expect(c.transparent, c.kind).toBeGreaterThan(0);
      });
      expect(run.checks.map((c) => c.pixels)).toEqual(['none', 'none', 'sent']);
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });

    test(`presents reach the canvas in revision order, and cancel wins until the present point (${scope.name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(120_000);
      const run = await page.evaluate(
        async ({ urls, hideGpu }) => {
          const { RenderClient } = await import(/* @vite-ignore */ urls.client);
          const R = await import(/* @vite-ignore */ urls.ref);
          const h = (globalThis as unknown as { __pework88present: Helpers }).__pework88present;
          const W = 512;
          const H = 384;
          const TS = 128;
          const grid = { width: W, height: H, tileSize: TS };
          const { makeImage, tilesOf } = h.data(W, H, TS, 3);
          const client = new RenderClient({
            sessionId: 'e2e',
            documentId: 'present-order',
            createWorker: () => h.createWorker(hideGpu ? 'hide-gpu' : 'as-found'),
          });
          const ready = await client.start();
          const placeholder = document.createElement('canvas');
          const attached = await client.attachCanvas(placeholder.transferControlToOffscreen());
          const PRESENT = { pixels: false, present: true };
          const source = makeImage();
          const translate = (revision: number, img = source) =>
            client.composite({
              revision,
              grid,
              spec: { mode: 'translate', dx: revision * 3, dy: -revision, tiles: tilesOf(img) },
              output: PRESENT,
            });

          // --- eight presents sent back to back: frames arrive in revision order, superseded ones
          // never present, every frame that presents adds exactly one present, and the canvas
          // ends on the newest revision.
          const arrivals: { revision: number; status: string; presents?: number; newer?: number }[] = [];
          await Promise.all(
            Array.from({ length: 8 }, (_, i) =>
              translate(i + 1).done.then((o: Outcome) => {
                arrivals.push({
                  revision: i + 1,
                  status: o.status,
                  presents: o.frame?.stats.canvas?.presents,
                  newer: o.newerRevision,
                });
              })
            )
          );
          const burst = h.compare(await h.probe(placeholder), R.translateClone(source, 24, -8).pixels);

          // --- a cancel sent right after a composite that has to upload new content
          const before = (await translate(9).done) as Outcome;
          const fresh = makeImage();
          const cancelled = translate(10, fresh);
          client.cancel(cancelled.operationId);
          const cancelOutcome = (await cancelled.done) as Outcome;
          const shown =
            cancelOutcome.status === 'cancelled'
              ? R.translateClone(source, 27, -9).pixels
              : R.translateClone(fresh, 30, -10).pixels;
          const afterCancel = h.compare(await h.probe(placeholder), shown);
          const next = (await translate(11).done) as Outcome;
          const stats = client.stats();
          client.dispose();
          return {
            ready,
            attached,
            arrivals,
            burst,
            presentsBefore: before.frame?.stats.canvas?.presents,
            cancel: {
              status: cancelOutcome.status,
              afterCancel: cancelOutcome.frame?.afterCancel,
              presented: cancelOutcome.frame?.presented,
              pixels: cancelOutcome.frame ? cancelOutcome.frame.pixels : 'n/a',
            },
            afterCancel,
            presentsNext: next.frame?.stats.canvas?.presents,
            stats,
            hideGpu,
          };
        },
        { urls: MODULES, hideGpu: scope.hideGpu }
      );
      console.log(`PEWORK-88 present order (${scope.name}): ${JSON.stringify(run)}`);
      await testInfo.attach('present-order.json', {
        body: JSON.stringify(run, null, 2),
        contentType: 'application/json',
      });

      expect(run.ready).toBe(true);
      expect(run.attached).toBe(true);
      const frames = run.arrivals.filter((a) => a.status === 'frame');
      for (const a of run.arrivals) {
        if (a.status === 'stale') expect(a.newer!).toBeGreaterThan(a.revision);
        else expect(a.status).toBe('frame');
      }
      // Frames arrive in revision order, each adding exactly one present; the newest presents.
      expect(frames.map((f) => f.revision)).toEqual([...frames.map((f) => f.revision)].sort((x, y) => x - y));
      expect(frames.map((f) => f.presents)).toEqual(frames.map((_, i) => i + 1));
      expect(frames.at(-1)?.revision).toBe(8);
      expect(run.burst.colour).toBeLessThanOrEqual(COLOUR_TOLERANCE);
      expect(run.burst.alpha).toBeLessThanOrEqual(ALPHA_TOLERANCE);

      // Cancel: on the GPU the run awaits the GPU, so the cancel is read before the present point
      // and wins. On the CPU the whole composite runs inside the task that received it, so the
      // cancel always arrives after the present: the canvas shows it, and the client says so.
      if (run.hideGpu) {
        expect(run.cancel).toEqual({ status: 'frame', afterCancel: true, presented: true, pixels: null });
      } else {
        expect(run.cancel.status).toBe('cancelled');
      }
      // Either way the canvas shows what the outcome says, and only real presents are counted.
      expect(run.afterCancel.colour).toBeLessThanOrEqual(COLOUR_TOLERANCE);
      expect(run.afterCancel.alpha).toBeLessThanOrEqual(ALPHA_TOLERANCE);
      expect(run.presentsNext).toBe(run.presentsBefore! + (run.cancel.status === 'cancelled' ? 1 : 2));
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });
  }

  test('a device lost at a present is replaced, the canvas configured for the new device, and presents stay correct', async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const run = await page.evaluate(
      async ({ urls }) => {
        const { RenderClient } = await import(/* @vite-ignore */ urls.client);
        const R = await import(/* @vite-ignore */ urls.ref);
        const h = (globalThis as unknown as { __pework88present: Helpers }).__pework88present;
        const W = 160;
        const H = 96;
        const TS = 32;
        const grid = { width: W, height: H, tileSize: TS };
        const { makeImage, tilesOf } = h.data(W, H, TS, 13);
        // The worker destroys its device right after taking the 2nd and the 4th canvas texture:
        // during revision 2 (present only, so nothing but the present can notice the loss) and
        // during revision 3 (present and pixels).
        const client = new RenderClient({
          sessionId: 'e2e',
          documentId: 'present-loss',
          createWorker: () => h.createWorker({ loseAtPresents: [2, 4] }),
        });
        const ready = await client.start();
        const report = await client.probeCapabilities();
        const placeholder = document.createElement('canvas');
        const attached = await client.attachCanvas(placeholder.transferControlToOffscreen());
        const source = makeImage();
        const steps: Record<string, unknown>[] = [];
        for (let revision = 1; revision <= 4; revision++) {
          const out = (await client.composite({
            revision,
            grid,
            spec: { mode: 'translate', dx: revision * 5, dy: revision, tiles: tilesOf(source) },
            output: { pixels: revision % 2 === 1, present: true },
          }).done) as Outcome;
          const want = R.translateClone(source, revision * 5, revision).pixels;
          let mismatches = 0;
          if (out.frame?.pixels)
            for (let i = 0; i < want.length; i++) if (out.frame.pixels[i] !== want[i]) mismatches++;
          steps.push({
            revision,
            status: out.status,
            path: out.frame?.path,
            deviceGeneration: out.frame?.deviceGeneration,
            presented: out.frame?.presented,
            canvas: out.frame?.stats.canvas,
            pixels: out.frame?.pixels ? 'sent' : 'none',
            mismatches,
            ...h.compare(await h.probe(placeholder), want),
          });
        }
        const stats = client.stats();
        client.dispose();
        return { ready, attached, webgpu: report?.webgpu.status, steps, stats };
      },
      { urls: MODULES }
    );
    console.log(`PEWORK-88 present device loss: ${JSON.stringify(run)}`);
    await testInfo.attach('present-device-loss.json', {
      body: JSON.stringify(run, null, 2),
      contentType: 'application/json',
    });

    expect(run.ready).toBe(true);
    expect(run.attached).toBe(true);
    // Device loss needs a device; this machine's worker must have WebGPU for the test to mean anything.
    expect(run.webgpu).toBe('available');
    const [first, lostPresentOnly, lostWithPixels, after] = run.steps as {
      deviceGeneration: number;
      pixels: string;
      canvas: { configurations: number; presents: number };
      colour: number;
      alpha: number;
    }[];
    for (const s of run.steps) {
      expect(s).toMatchObject({ status: 'frame', path: 'gpu', presented: true, mismatches: 0 });
      expect(s.colour as number).toBeLessThanOrEqual(COLOUR_TOLERANCE);
      expect(s.alpha as number).toBeLessThanOrEqual(ALPHA_TOLERANCE);
    }
    expect(run.steps.map((s) => s.pixels)).toEqual(['sent', 'none', 'sent', 'none']);
    expect(first.deviceGeneration).toBe(1);
    expect(first.canvas).toMatchObject({ configurations: 1, presents: 1 });
    // Each present on a lost device was noticed, retried on a new device, and the canvas
    // configured for that device first. The lost attempt's texture counts as a present taken.
    expect(lostPresentOnly.deviceGeneration).toBe(2);
    expect(lostPresentOnly.canvas).toMatchObject({ configurations: 2, presents: 3 });
    expect(lostWithPixels.deviceGeneration).toBe(3);
    expect(lostWithPixels.canvas).toMatchObject({ configurations: 3, presents: 5 });
    // The next present stays on device 3 and needs no new configuration.
    expect(after.deviceGeneration).toBe(3);
    expect(after.canvas).toMatchObject({ configurations: 3, presents: 6 });
    expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
  });

  for (const scope of SCOPES) {
    test(`latency: present path vs readback path, warm, 3 layers, resident tile ids (${scope.name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(600_000);
      const run = await page.evaluate(
        async ({ urls, hideGpu }) => {
          const { RenderClient } = await import(/* @vite-ignore */ urls.client);
          const E = await import(/* @vite-ignore */ urls.encode);
          const h = (globalThis as unknown as { __pework88present: Helpers }).__pework88present;
          const client = new RenderClient({
            sessionId: 'e2e',
            documentId: 'present-latency',
            createWorker: () => h.createWorker(hideGpu ? 'hide-gpu' : 'as-found'),
          });
          const ready = await client.start();
          const report = await client.probeCapabilities();
          const placeholder = document.createElement('canvas');
          const attached = await client.attachCanvas(placeholder.transferControlToOffscreen());
          const median = (xs: number[]) => {
            const s = [...xs].sort((a, b) => a - b);
            return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
          };
          const round = (x: number) => Math.round(x * 10) / 10;
          const results: Record<string, unknown>[] = [];
          let revision = 0;
          for (const S of [1024, 2048]) {
            const TS = 256;
            const grid = { width: S, height: S, tileSize: TS };
            const layers = [0, 1, 2].map((l) => h.idTiles(S, S, TS, 100 + l, `L${l}`));
            const spec = (i: number) => ({
              mode: 'normal',
              layers: layers.map((tiles, l) => ({ opacity: l === 1 ? 0.5 + (i % 10) * 0.03 : 0.9, tiles })),
            });
            // Cold: uploads every tile once (and on the GPU makes them resident).
            const cold = (await client.composite({ revision: ++revision, grid, spec: spec(0) }).done) as Outcome;
            const iterations = hideGpu ? (S === 2048 ? 5 : 9) : 15;
            const present = { post: [] as number[], ack: [] as number[], frame: [] as number[] };
            const readback = { post: [] as number[], frame: [] as number[], put: [] as number[], next: [] as number[] };
            const uploads: number[] = [];
            const references: number[] = [];
            const main = document.createElement('canvas');
            main.width = S;
            main.height = S;
            const ctx = main.getContext('2d') as CanvasRenderingContext2D;
            const image = ctx.createImageData(S, S);
            for (let i = 1; i <= iterations; i++) {
              await h.nextFrame();
              let t0 = performance.now();
              const presenting = client.composite({
                revision: ++revision,
                grid,
                spec: spec(i),
                output: { pixels: false, present: true },
              });
              present.post.push(performance.now() - t0);
              const p = (await presenting.done) as Outcome;
              present.ack.push(performance.now() - t0);
              await h.nextFrame();
              present.frame.push(performance.now() - t0);
              if (!p.frame?.presented) throw new Error(`present failed: ${JSON.stringify(p)}`);
              uploads.push(p.frame.stats.gpu?.uploaded ?? -1);
              references.push(p.frame.stats.tilesReferenced);

              await h.nextFrame();
              t0 = performance.now();
              const reading = client.composite({ revision: ++revision, grid, spec: spec(i) });
              readback.post.push(performance.now() - t0);
              const r = (await reading.done) as Outcome;
              readback.frame.push(performance.now() - t0);
              if (!r.frame?.pixels) throw new Error(`readback failed: ${JSON.stringify(r)}`);
              E.encodeForDisplay(r.frame.pixels, image.data);
              ctx.putImageData(image, 0, 0);
              readback.put.push(performance.now() - t0);
              await h.nextFrame();
              readback.next.push(performance.now() - t0);
            }
            results.push({
              size: S,
              tiles: layers[0].length * 3,
              iterations,
              coldPath: cold.frame?.path,
              coldUploaded: cold.frame?.stats.gpu?.uploaded ?? null,
              warmUploaded: uploads,
              warmReferenced: references,
              presentPostMs: round(median(present.post)),
              presentAckMs: round(median(present.ack)),
              presentNextFrameMs: round(median(present.frame)),
              readbackPostMs: round(median(readback.post)),
              readbackFrameMs: round(median(readback.frame)),
              readbackPutMs: round(median(readback.put)),
              readbackNextFrameMs: round(median(readback.next)),
            });
          }
          // The frame clock the "next frame" figures are quantized to.
          const ticks: number[] = [];
          for (let i = 0; i < 11; i++) {
            await h.nextFrame();
            ticks.push(performance.now());
          }
          const frameIntervalMs = round(median(ticks.slice(1).map((t, i) => t - ticks[i])));
          const stats = client.stats();
          client.dispose();
          return { ready, attached, webgpu: report?.webgpu.status, results, frameIntervalMs, stats };
        },
        { urls: MODULES, hideGpu: scope.hideGpu }
      );
      console.log(`PEWORK-88 present latency (${scope.name}): ${JSON.stringify(run)}`);
      await testInfo.attach('present-latency.json', {
        body: JSON.stringify(run, null, 2),
        contentType: 'application/json',
      });

      expect(run.ready).toBe(true);
      expect(run.attached).toBe(true);
      const gpu = !scope.hideGpu && run.webgpu === 'available';
      for (const r of run.results as {
        size: number;
        tiles: number;
        coldPath: string;
        warmUploaded: number[];
        warmReferenced: number[];
      }[]) {
        expect(r.coldPath).toBe(gpu ? 'gpu' : 'cpu');
        // Warm renders send references only; on the GPU nothing is uploaded again.
        for (const n of r.warmReferenced) expect(n).toBe(r.tiles);
        for (const n of r.warmUploaded) expect(n).toBe(gpu ? 0 : -1);
      }
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });
  }
});
