/**
 * PEWORK-88 slice 4: the GPU compositor session inside a REAL render worker, loaded the way the
 * application would load it (`new Worker(new URL(...), { type: 'module' })` through Vite).
 *
 * The path is not assumed. The worker's own capability probe says whether WebGPU is available in
 * its scope; every frame must then come from the GPU, and without WebGPU every frame must come
 * from the CPU reference. Neither case is skipped. Each test also runs with `navigator.gpu`
 * hidden inside the worker scope (the same worker module, started from a wrapper that imports it),
 * so the CPU path is exercised in a real worker even on a machine that has WebGPU.
 *
 * Tolerances are fixed before comparing (see e2e/webgpu-composite.spec.ts):
 *  - Translation copies samples, so it must be exact on either path.
 *  - Normal composition on the GPU: per sample |gpu - cpu| <= layers * 8 * 2^-24 * (1 + max|input|).
 *    The CPU path is the tiled reference, which equals the monolithic one exactly.
 * Banks are rgba32float (the worker's default), so no input is quantized.
 */
import { expect, test } from './fixtures/extended-test';

const MODULES = {
  client: '/src/engine/workers/render-client.ts',
  ref: '/src/engine/backends/cpu/composite-reference.ts',
};

type Img = { width: number; height: number; pixels: Float32Array };
type TestData = {
  makeImage(): Img;
  tilesOf(img: Img, omit?: string[]): { tx: number; ty: number; content: Float32Array }[];
};
/** Installed on the page by `beforeEach`. */
type Helpers = {
  /** Seeded premultiplied images with HDR and negative RGB, and their tiles. */
  data(width: number, height: number, tileSize: number, seed: number): TestData;
  /** The render worker as the client would start it, or the same module with WebGPU hidden. */
  createWorker(hideGpu: boolean): unknown;
};

const SCOPES = [
  { name: 'WebGPU as the worker finds it', hideGpu: false },
  { name: 'WebGPU hidden from the worker', hideGpu: true },
] as const;

test.describe('GPU compositor in the render worker (PEWORK-88)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(async (urls) => {
      const R = await import(/* @vite-ignore */ urls.ref);
      const { defaultCreateWorker } = await import(/* @vite-ignore */ urls.client);
      const helpers: Helpers = {
        createWorker(hideGpu) {
          if (!hideGpu) return defaultCreateWorker();
          // A static import runs the worker module (which installs its message handler) before
          // this body; the module reads navigator.gpu only when a composite needs a device.
          const entry = new URL('/src/engine/workers/render-worker.ts', location.href).href;
          const source = `import ${JSON.stringify(entry)};
Object.defineProperty(self.navigator, 'gpu', { value: undefined, configurable: true });`;
          const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
          return new Worker(url, { type: 'module', name: 'ph-render-worker-no-webgpu' });
        },
        data(W, H, TS, seed0) {
          let seed = seed0;
          const random = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 2 ** 32;
          };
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
            tilesOf(img, omit = []) {
              return [...(R.splitIntoTiles(img, TS) as Map<string, Float32Array>)]
                .filter(([key]) => !omit.includes(key))
                .map(([key, content]) => {
                  const [tx, ty] = key.split(',').map(Number);
                  return { tx, ty, content };
                });
            },
          };
        },
      };
      (globalThis as unknown as { __pework88: Helpers }).__pework88 = helpers;
    }, MODULES);
  });

  for (const scope of SCOPES) {
    test(`composites on the path the worker probe predicts: exact translation, bounded normal error, refusals (${scope.name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(120_000);
      const run = await page.evaluate(
        async ({ urls, hideGpu }) => {
          const { RenderClient } = await import(/* @vite-ignore */ urls.client);
          const R = await import(/* @vite-ignore */ urls.ref);
          const W = 203;
          const H = 157;
          const TS = 64; // 4 x 3 tiles; the last column is 11 wide and the last row 29 high
          const grid = { width: W, height: H, tileSize: TS };
          const helpers = (globalThis as unknown as { __pework88: Helpers }).__pework88;
          const { makeImage, tilesOf } = helpers.data(W, H, TS, 7);

          const client = new RenderClient({
            sessionId: 'e2e',
            documentId: 'composite',
            createWorker: () => helpers.createWorker(hideGpu),
          });
          const ready = await client.start();
          const report = await client.probeCapabilities();
          const expectedPath = report?.webgpu.status === 'available' ? 'gpu' : 'cpu';
          const paths = new Set<string>();
          let revision = 0;

          // --- translation across seams, partial tiles, both directions and off the document
          const source = makeImage();
          const translate: Record<string, unknown>[] = [];
          let coldMs = 0;
          for (const [dx, dy] of [
            [0, 0],
            [1, 0],
            [-1, 3],
            [64, -64],
            [13, 7],
            [-150, -100],
            [202, 156],
            [203, 0],
          ]) {
            const t0 = performance.now();
            const out = await client.composite({
              revision: ++revision,
              grid,
              spec: { mode: 'translate', dx, dy, tiles: tilesOf(source) },
            }).done;
            if (revision === 1) coldMs = performance.now() - t0;
            const want = R.translateClone(source, dx, dy).pixels;
            let mismatches = -1;
            if (out.status === 'frame') {
              paths.add(out.frame.path);
              mismatches = 0;
              for (let i = 0; i < want.length; i++) if (out.frame.pixels[i] !== want[i]) mismatches++;
            }
            translate.push({ dx, dy, status: out.status, mismatches });
          }

          // --- normal: three visible layers (one with an empty tile) and a hidden nonresident one
          const images: Img[] = [makeImage(), makeImage(), makeImage()];
          const opacities = [1, 0.6, 0.85];
          const cleared = new Float32Array(images[1].pixels);
          for (let y = TS; y < 2 * TS; y++) cleared.fill(0, (y * W + 2 * TS) * 4, (y * W + 3 * TS) * 4);
          const expected = R.compositeNormal(
            W,
            H,
            [images[0], { ...images[1], pixels: cleared }, images[2]].map((image, i) => ({
              image,
              opacity: opacities[i],
            }))
          ).pixels;
          const layers = images.map((img, i) => ({
            opacity: opacities[i],
            tiles: tilesOf(img).map((t) => (i === 1 && t.tx === 2 && t.ty === 1 ? { ...t, content: 'empty' } : t)),
          }));
          layers.push({ opacity: 0, tiles: [] }); // hidden: its tiles are nonresident and not needed
          const normalOut = await client.composite({ revision: ++revision, grid, spec: { mode: 'normal', layers } })
            .done;
          let maxAbs = 0;
          for (const img of images) for (const v of img.pixels) maxAbs = Math.max(maxAbs, Math.abs(v));
          const tol = 3 * 8 * 2 ** -24 * (1 + maxAbs);
          let maxErr = -1;
          if (normalOut.status === 'frame') {
            paths.add(normalOut.frame.path);
            maxErr = 0;
            for (let i = 0; i < expected.length; i++) {
              maxErr = Math.max(maxErr, Math.abs(normalOut.frame.pixels[i] - expected[i]));
            }
          }

          // --- a tile the translation reads is not resident: refused, naming it, never a frame
          const refusal = await client.composite({
            revision: ++revision,
            grid,
            spec: { mode: 'translate', dx: 0, dy: 0, tiles: tilesOf(source, ['1,1']) },
          }).done;

          // --- end-to-end latency on a larger document (copy, transfer, render, transfer back, checks)
          const BW = 512;
          const BT = 128;
          const big = helpers.data(BW, BW, BT, 99);
          const bigGrid = { width: BW, height: BW, tileSize: BT };
          const bigSource = big.makeImage();
          const bigLayers = [big.makeImage(), big.makeImage(), big.makeImage()].map((img, i) => ({
            opacity: [1, 0.5, 0.75][i],
            tiles: big.tilesOf(img),
          }));
          const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
          const translate512: number[] = [];
          const normal512: number[] = [];
          let bigFirstMs = 0;
          for (let i = 0; i < 11; i++) {
            let t0 = performance.now();
            const tOut = await client.composite({
              revision: ++revision,
              grid: bigGrid,
              spec: { mode: 'translate', dx: i, dy: -i, tiles: big.tilesOf(bigSource) },
            }).done;
            if (tOut.status === 'frame') paths.add(tOut.frame.path);
            if (i === 0) bigFirstMs = performance.now() - t0;
            else translate512.push(performance.now() - t0);
            t0 = performance.now();
            const nOut = await client.composite({
              revision: ++revision,
              grid: bigGrid,
              spec: { mode: 'normal', layers: bigLayers },
            }).done;
            if (nOut.status === 'frame') paths.add(nOut.frame.path);
            if (i > 0) normal512.push(performance.now() - t0);
          }

          const stats = client.stats();
          client.dispose();
          const webgpu = report?.webgpu;
          return {
            ready,
            webgpuStatus: webgpu?.status ?? null,
            adapter: webgpu?.status === 'available' ? `${webgpu.adapter.vendor} ${webgpu.adapter.architecture}` : null,
            expectedPath,
            paths: [...paths],
            translate,
            normal: { status: normalOut.status, maxErr, tol },
            refusal,
            stats,
            timing: {
              coldFirstCompositeMs: coldMs,
              grid512FirstCompositeMs: bigFirstMs,
              translate512MedianMs: median(translate512),
              translate512MaxMs: Math.max(...translate512),
              normal3Layers512MedianMs: median(normal512),
              normal3Layers512MaxMs: Math.max(...normal512),
            },
          };
        },
        { urls: MODULES, hideGpu: scope.hideGpu }
      );

      console.log(`PEWORK-88 worker composite (${scope.name}): ${JSON.stringify(run)}`);
      await testInfo.attach('worker-composite.json', {
        body: JSON.stringify(run, null, 2),
        contentType: 'application/json',
      });

      expect(run.ready).toBe(true);
      if (scope.hideGpu) expect(run.expectedPath).toBe('cpu');
      // Every frame came from the path the worker's own probe predicts, and no other.
      expect(run.paths).toEqual([run.expectedPath]);
      for (const t of run.translate) expect(t, JSON.stringify(t)).toMatchObject({ status: 'frame', mismatches: 0 });
      expect(run.normal.status).toBe('frame');
      expect(run.normal.maxErr).toBeGreaterThanOrEqual(0);
      expect(run.normal.maxErr).toBeLessThanOrEqual(run.normal.tol);
      if (run.expectedPath === 'cpu') expect(run.normal.maxErr).toBe(0);
      expect(run.refusal).toEqual({ status: 'refused', reason: 'nonresident', tile: { tx: 1, ty: 1 } });
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });

    test(`cancel wins and revisions publish in order through the real worker (${scope.name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(120_000);
      const run = await page.evaluate(
        async ({ urls, hideGpu }) => {
          const { RenderClient } = await import(/* @vite-ignore */ urls.client);
          const R = await import(/* @vite-ignore */ urls.ref);
          const W = 160;
          const H = 96;
          const TS = 32;
          const grid = { width: W, height: H, tileSize: TS };
          const helpers = (globalThis as unknown as { __pework88: Helpers }).__pework88;
          const { makeImage, tilesOf } = helpers.data(W, H, TS, 5);
          const source = makeImage();

          // Every reply the worker posts, in arrival order, before the client sees it.
          const tapped: { type: string; operationId?: string; revision?: number }[] = [];
          type Listener = ((event: { data: unknown }) => void) | null;
          const client = new RenderClient({
            sessionId: 'e2e',
            documentId: 'composite-order',
            createWorker: () => {
              const inner = helpers.createWorker(hideGpu) as {
                postMessage(m: unknown, t: Transferable[]): void;
                onmessage:
                  ((event: { data: { type: string; operationId?: string; revision?: number } }) => void) | null;
                onerror: ((event: { data: unknown }) => void) | null;
                terminate(): void;
              };
              const tap = {
                onmessage: null as Listener,
                onerror: null as Listener,
                postMessage: (m: unknown, t: Transferable[]) => inner.postMessage(m, t),
                terminate: () => inner.terminate(),
              };
              inner.onmessage = (event: { data: { type: string; operationId?: string; revision?: number } }) => {
                const { type, operationId, revision } = event.data;
                tapped.push({ type, operationId, revision });
                tap.onmessage?.(event);
              };
              inner.onerror = (event: { data: unknown }) => tap.onerror?.(event);
              return tap;
            },
          });
          await client.start();
          const report = await client.probeCapabilities();
          const expectedPath = report?.webgpu.status === 'available' ? 'gpu' : 'cpu';
          const translateTo = (revision: number, dx: number) => ({
            revision,
            grid,
            spec: { mode: 'translate', dx, dy: 1, tiles: tilesOf(source) },
          });

          // --- cancel right after submitting: the client ends it as cancelled whatever the worker sent
          const cancelled = client.composite(translateTo(1, 3));
          client.cancel(cancelled.operationId);
          const cancelOutcome = await cancelled.done;
          const workerRepliesForCancelled = tapped
            .filter((m) => m.operationId === cancelled.operationId)
            .map((m) => m.type);
          const after = await client.composite(translateTo(2, 4)).done;

          // --- six revisions back to back: frames in revision order, superseded ones stale
          const order: { revision: number; status: string; newerRevision?: number; mismatches?: number }[] = [];
          const runs = [3, 4, 5, 6, 7, 8].map((revision) =>
            client
              .composite(translateTo(revision, revision))
              .done.then(
                (o: { status: string; newerRevision?: number; frame?: { revision: number; pixels: Float32Array } }) => {
                  let mismatches: number | undefined;
                  if (o.status === 'frame' && o.frame) {
                    const want = R.translateClone(source, revision, 1).pixels;
                    mismatches = 0;
                    for (let i = 0; i < want.length; i++) if (o.frame.pixels[i] !== want[i]) mismatches++;
                  }
                  order.push({ revision, status: o.status, newerRevision: o.newerRevision, mismatches });
                }
              )
          );
          await Promise.all(runs);
          // --- revisions that do not increase are refused, not accepted
          const repeat = await client.composite(translateTo(8, 0)).done;
          const older = await client.composite(translateTo(5, 0)).done;
          const stats = client.stats();
          client.dispose();
          return {
            expectedPath,
            cancelOutcome,
            workerRepliesForCancelled,
            afterCancel: { status: after.status, path: after.frame?.path },
            order,
            tappedFrames: tapped.filter((m) => m.type === 'frame').map((m) => m.revision),
            repeat,
            older,
            stats,
          };
        },
        { urls: MODULES, hideGpu: scope.hideGpu }
      );

      console.log(`PEWORK-88 worker composite order (${scope.name}): ${JSON.stringify(run)}`);
      await testInfo.attach('worker-composite-order.json', {
        body: JSON.stringify(run, null, 2),
        contentType: 'application/json',
      });

      if (scope.hideGpu) expect(run.expectedPath).toBe('cpu');
      // Cancel wins at the client on either path.
      expect(run.cancelOutcome).toEqual({ status: 'cancelled' });
      expect(run.workerRepliesForCancelled[0]).toBe('accepted');
      if (run.expectedPath === 'gpu') {
        // The GPU run was still in flight when the cancel arrived: the worker itself posted no frame.
        expect(run.workerRepliesForCancelled).toEqual(['accepted', 'cancelled']);
      } else {
        // The CPU render finishes inside the composite message, before the cancel is read; the
        // worker's frame is then dropped by the client.
        expect(run.workerRepliesForCancelled).toEqual(['accepted', 'frame']);
      }
      expect(run.afterCancel).toEqual({ status: 'frame', path: run.expectedPath });

      // Frames reach the client in strictly increasing revision order, and match their revision.
      const frames = run.order.filter((o) => o.status === 'frame');
      const frameRevisions = frames.map((o) => o.revision);
      expect(frameRevisions).toEqual([...frameRevisions].sort((a, b) => a - b));
      for (const f of frames) expect(f.mismatches).toBe(0);
      // The worker posted frames in the same order (cancelled revision 1 aside).
      expect(run.tappedFrames.filter((r) => r !== 1)).toEqual([2, ...frameRevisions]);
      // Every superseded revision is stale and names a newer submitted revision; the newest always publishes.
      for (const o of run.order) {
        expect(['frame', 'stale']).toContain(o.status);
        if (o.status === 'stale') {
          expect(o.newerRevision).toBeGreaterThan(o.revision);
          expect(o.newerRevision).toBeLessThanOrEqual(8);
        }
      }
      expect(run.order.find((o) => o.revision === 8)?.status).toBe('frame');
      if (run.expectedPath === 'gpu') {
        // The GPU render is asynchronous, so later revisions arrive while one is in flight.
        expect(run.order.filter((o) => o.status === 'stale').length).toBeGreaterThan(0);
      }
      expect(run.repeat).toMatchObject({ status: 'error', code: 'revision-order' });
      expect(run.older).toMatchObject({ status: 'error', code: 'revision-order' });
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });
  }
});
