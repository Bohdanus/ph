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
import {
  RENDER_WORKER_COMPOSITE_TEST_TIMEOUT_MS,
  RENDER_WORKER_TILE_EVICTION_TEST_TIMEOUT_MS,
  RENDER_WORKER_TILE_ID_TEST_TIMEOUT_MS,
} from './helpers/timeouts';

const MODULES = {
  client: '/src/engine/workers/render-client.ts',
  ref: '/src/engine/backends/cpu/composite-reference.ts',
  bootstrap: '/e2e/helpers/blob-worker-bootstrap.ts',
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
  workerUrls(): { created: string[]; revoked: string[] };
};

const SCOPES = [
  { name: 'WebGPU as the worker finds it', hideGpu: false },
  { name: 'WebGPU hidden from the worker', hideGpu: true },
] as const;

/** The eviction test's tile store budget: 2 MiB, more than one 1.5 MiB document, less than two. */
const STORE_BUDGET = 2 * 1024 * 1024;

test.describe('GPU compositor in the render worker (PEWORK-88)', () => {
  test.describe.configure({ timeout: RENDER_WORKER_COMPOSITE_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(async (urls) => {
      const R = await import(/* @vite-ignore */ urls.ref);
      const { defaultCreateWorker } = await import(/* @vite-ignore */ urls.client);
      const { createBlobWorkerUrlTracker, createTrackedBlobModuleWorker } = await import(
        /* @vite-ignore */ urls.bootstrap
      );
      const workerUrls = createBlobWorkerUrlTracker();
      const helpers: Helpers = {
        createWorker(hideGpu) {
          if (!hideGpu) return defaultCreateWorker();
          // A static import runs the worker module (which installs its message handler) before
          // this body; the module reads navigator.gpu only when a composite needs a device.
          const entry = new URL('/src/engine/workers/render-worker.ts', location.href).href;
          const source = `import ${JSON.stringify(entry)};
Object.defineProperty(self.navigator, 'gpu', { value: undefined, configurable: true });`;
          const wrappedSource = source;
          return createTrackedBlobModuleWorker(wrappedSource, 'ph-render-worker-no-webgpu', workerUrls);
        },
        workerUrls() {
          return { created: [...workerUrls.created], revoked: [...workerUrls.revoked] };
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
          const workerUrls = helpers.workerUrls();
          const webgpu = report?.webgpu;
          return {
            ready,
            workerUrls,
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
      if (scope.hideGpu) {
        expect(run.expectedPath).toBe('cpu');
        expect(run.workerUrls.created).toHaveLength(1);
        expect(run.workerUrls.revoked).toEqual(run.workerUrls.created);
      } else {
        expect(run.workerUrls).toEqual({ created: [], revoked: [] });
      }
      // Every frame came from the path the worker's own probe predicts, and no other.
      expect(run.paths).toEqual([run.expectedPath]);
      for (const t of run.translate) expect(t, JSON.stringify(t)).toMatchObject({ status: 'frame', mismatches: 0 });
      expect(run.normal.status).toBe('frame');
      expect(run.normal.maxErr).toBeGreaterThanOrEqual(0);
      expect(run.normal.maxErr).toBeLessThanOrEqual(run.normal.tol);
      if (run.expectedPath === 'cpu') expect(run.normal.maxErr).toBe(0);
      expect(run.refusal).toEqual({
        status: 'refused',
        reason: 'nonresident',
        tile: { tx: 1, ty: 1 },
        unknownTiles: [],
      });
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });

    test(`stable tile ids: frames equal the CPU reference, warm renders send references and the compositor reuses them (${scope.name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(RENDER_WORKER_TILE_ID_TEST_TIMEOUT_MS);
      const run = await page.evaluate(
        async ({ urls, hideGpu }) => {
          const { RenderClient } = await import(/* @vite-ignore */ urls.client);
          const R = await import(/* @vite-ignore */ urls.ref);
          type Stats = {
            tilesWithContent: number;
            tilesReferenced: number;
            gpu: { uploaded: number; reused: number; evicted: number } | null;
          };
          type Outcome = {
            status: string;
            frame?: { path: string; pixels: Float32Array; stats: Stats; resent: boolean };
          };
          const W = 203;
          const H = 157;
          const TS = 64;
          const grid = { width: W, height: H, tileSize: TS };
          const helpers = (globalThis as unknown as { __pework88: Helpers }).__pework88;
          const { makeImage, tilesOf } = helpers.data(W, H, TS, 7);
          const withIds = (img: Img, prefix: string, version = 1) =>
            tilesOf(img).map((t) => ({ ...t, tileId: `${prefix}:${t.tx},${t.ty}`, tileVersion: version }));

          const client = new RenderClient({
            sessionId: 'e2e',
            documentId: 'composite-tile-ids',
            createWorker: () => helpers.createWorker(hideGpu),
          });
          const ready = await client.start();
          const report = await client.probeCapabilities();
          const expectedPath = report?.webgpu.status === 'available' ? 'gpu' : 'cpu';
          const paths = new Set<string>();
          let revision = 0;
          const record = (out: Outcome) => {
            if (out.status === 'frame' && out.frame) paths.add(out.frame.path);
            return out.frame?.stats ?? null;
          };
          const mismatchesOf = (out: Outcome, want: Float32Array) => {
            if (out.status !== 'frame' || !out.frame) return -1;
            let n = 0;
            for (let i = 0; i < want.length; i++) if (out.frame.pixels[i] !== want[i]) n++;
            return n;
          };

          // --- translation: the first render uploads, later ones reference the same tiles
          const source = makeImage();
          const sourceTiles = withIds(source, 'src');
          const translate: { dx: number; dy: number; mismatches: number; stats: Stats | null }[] = [];
          for (const [dx, dy] of [
            [0, 0],
            [13, 7],
            [-150, -100],
            [64, -64],
          ]) {
            const out: Outcome = await client.composite({
              revision: ++revision,
              grid,
              spec: { mode: 'translate', dx, dy, tiles: sourceTiles },
            }).done;
            translate.push({
              dx,
              dy,
              mismatches: mismatchesOf(out, R.translateClone(source, dx, dy).pixels),
              stats: record(out),
            });
          }

          // --- one tile edited: a new version with new content; the frame shows the edit, exactly
          const patch = makeImage();
          const editedTile = tilesOf(patch).find((t) => t.tx === 1 && t.ty === 1)!;
          const edited = sourceTiles.map((t) =>
            t.tx === 1 && t.ty === 1 ? { ...t, content: editedTile.content, tileVersion: 2 } : t
          );
          const editedImage = new Float32Array(source.pixels);
          for (let y = TS; y < 2 * TS; y++) {
            const row = (y * W + TS) * 4;
            editedImage.set(patch.pixels.subarray(row, row + TS * 4), row);
          }
          const editOut: Outcome = await client.composite({
            revision: ++revision,
            grid,
            spec: { mode: 'translate', dx: 0, dy: 0, tiles: edited },
          }).done;
          const edit = { mismatches: mismatchesOf(editOut, editedImage), stats: record(editOut) };

          // --- normal: three identified layers (one empty tile) and a hidden one, cold then warm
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
            tiles: withIds(img, `layer${i}`).map((t) =>
              i === 1 && t.tx === 2 && t.ty === 1 ? { tx: t.tx, ty: t.ty, content: 'empty' } : t
            ),
          }));
          layers.push({ opacity: 0, tiles: [] });
          let maxAbs = 0;
          for (const img of images) for (const v of img.pixels) maxAbs = Math.max(maxAbs, Math.abs(v));
          const tol = 3 * 8 * 2 ** -24 * (1 + maxAbs);
          const normal: { maxErr: number; stats: Stats | null }[] = [];
          for (let i = 0; i < 2; i++) {
            const out: Outcome = await client.composite({
              revision: ++revision,
              grid,
              spec: { mode: 'normal', layers },
            }).done;
            let maxErr = -1;
            if (out.status === 'frame' && out.frame) {
              maxErr = 0;
              for (let k = 0; k < expected.length; k++) {
                maxErr = Math.max(maxErr, Math.abs(out.frame.pixels[k] - expected[k]));
              }
            }
            normal.push({ maxErr, stats: record(out) });
          }

          // --- 512 x 512 latency with identified tiles: the first render is cold, the rest warm
          const BW = 512;
          const BT = 128;
          const big = helpers.data(BW, BW, BT, 99);
          const bigGrid = { width: BW, height: BW, tileSize: BT };
          const bigIds = (img: Img, prefix: string) =>
            big.tilesOf(img).map((t) => ({ ...t, tileId: `${prefix}:${t.tx},${t.ty}`, tileVersion: 1 }));
          const bigSource = bigIds(big.makeImage(), 'big-src');
          const bigLayers = [big.makeImage(), big.makeImage(), big.makeImage()].map((img, i) => ({
            opacity: [1, 0.5, 0.75][i],
            tiles: bigIds(img, `big-layer${i}`),
          }));
          const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
          const translate512: number[] = [];
          const normal512: number[] = [];
          const cold512 = { translateMs: 0, normalMs: 0 };
          let warmStats: { translate: Stats | null; normal: Stats | null } = { translate: null, normal: null };
          for (let i = 0; i < 11; i++) {
            let t0 = performance.now();
            const tOut: Outcome = await client.composite({
              revision: ++revision,
              grid: bigGrid,
              spec: { mode: 'translate', dx: i, dy: -i, tiles: bigSource },
            }).done;
            const tMs = performance.now() - t0;
            t0 = performance.now();
            const nOut: Outcome = await client.composite({
              revision: ++revision,
              grid: bigGrid,
              spec: { mode: 'normal', layers: bigLayers },
            }).done;
            const nMs = performance.now() - t0;
            if (i === 0) {
              cold512.translateMs = tMs;
              cold512.normalMs = nMs;
            } else {
              translate512.push(tMs);
              normal512.push(nMs);
            }
            warmStats = { translate: record(tOut), normal: record(nOut) };
          }

          const stats = client.stats();
          const tileStats = client.tileStats();
          client.dispose();
          return {
            ready,
            expectedPath,
            paths: [...paths],
            translate,
            edit,
            normal,
            tol,
            warmStats,
            stats,
            tileStats,
            timing: {
              grid512ColdTranslateMs: cold512.translateMs,
              grid512ColdNormalMs: cold512.normalMs,
              translate512WarmMedianMs: median(translate512),
              translate512WarmMaxMs: Math.max(...translate512),
              normal3Layers512WarmMedianMs: median(normal512),
              normal3Layers512WarmMaxMs: Math.max(...normal512),
            },
          };
        },
        { urls: MODULES, hideGpu: scope.hideGpu }
      );

      console.log(`PEWORK-88 worker tile ids (${scope.name}): ${JSON.stringify(run)}`);
      await testInfo.attach('worker-tile-ids.json', {
        body: JSON.stringify(run, null, 2),
        contentType: 'application/json',
      });

      expect(run.ready).toBe(true);
      if (scope.hideGpu) expect(run.expectedPath).toBe('cpu');
      expect(run.paths).toEqual([run.expectedPath]);
      const gpu = run.expectedPath === 'gpu';

      // (a) Frames equal the CPU reference: translation exactly, normal within the fixed bound.
      for (const t of run.translate) expect(t.mismatches, JSON.stringify(t)).toBe(0);
      expect(run.edit.mismatches).toBe(0);
      for (const n of run.normal) {
        expect(n.maxErr).toBeGreaterThanOrEqual(0);
        expect(n.maxErr).toBeLessThanOrEqual(run.tol);
        if (!gpu) expect(n.maxErr).toBe(0);
      }

      // (b) The first render sends content; warm renders send only references, and on the GPU
      // the compositor uploads nothing and reuses the resident tiles.
      const [cold, ...warm] = run.translate.map((t) => t.stats!);
      expect(cold).toMatchObject({ tilesWithContent: 12, tilesReferenced: 0 });
      for (const s of warm) {
        expect(s).toMatchObject({ tilesWithContent: 0, tilesReferenced: 12 });
        if (gpu) {
          expect(s.gpu!.uploaded).toBe(0);
          expect(s.gpu!.reused).toBeGreaterThan(0);
        } else {
          expect(s.gpu).toBeNull();
        }
      }
      if (gpu) expect(cold.gpu!.uploaded).toBeGreaterThan(0);
      // The edit sends one tile's content; the GPU uploads exactly that tile.
      expect(run.edit.stats).toMatchObject({ tilesWithContent: 1, tilesReferenced: 11 });
      if (gpu) expect(run.edit.stats!.gpu).toMatchObject({ uploaded: 1 });
      // Normal, warm: references only (the empty tile is plain), nothing uploaded on the GPU.
      expect(run.normal[0].stats).toMatchObject({ tilesWithContent: 36, tilesReferenced: 0 });
      expect(run.normal[1].stats).toMatchObject({ tilesWithContent: 1, tilesReferenced: 35 });
      if (gpu) {
        expect(run.normal[1].stats!.gpu).toMatchObject({ uploaded: 0, evicted: 0 });
        expect(run.normal[1].stats!.gpu!.reused).toBeGreaterThan(0);
        expect(run.warmStats.translate!.gpu!.uploaded).toBe(0);
        expect(run.warmStats.normal!.gpu!.uploaded).toBe(0);
      }
      expect(run.warmStats.translate).toMatchObject({ tilesWithContent: 0, tilesReferenced: 16 });
      expect(run.warmStats.normal).toMatchObject({ tilesWithContent: 0, tilesReferenced: 48 });
      expect(run.tileStats.resends).toBe(0);
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });

    test(`a tile store smaller than two documents: eviction and the automatic resend in the real worker (${scope.name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(RENDER_WORKER_TILE_EVICTION_TEST_TIMEOUT_MS);
      const run = await page.evaluate(
        async ({ urls, hideGpu, budget }) => {
          const { RenderClient } = await import(/* @vite-ignore */ urls.client);
          const R = await import(/* @vite-ignore */ urls.ref);
          type Store = { budgetBytes: number; bytes: number; entries: number; evictions: number };
          type Stats = { tilesWithContent: number; tilesReferenced: number; tileStore: Store };
          type Outcome = {
            status: string;
            frame?: { revision: number; path: string; pixels: Float32Array; stats: Stats; resent: boolean };
          };
          // 6 x 4 tiles of 64 x 64 rgba32float, 64 KiB each: 1.5 MiB per document, 3 MiB for both.
          const W = 384;
          const H = 256;
          const TS = 64;
          const grid = { width: W, height: H, tileSize: TS };
          const helpers = (globalThis as unknown as { __pework88: Helpers }).__pework88;
          const { makeImage, tilesOf } = helpers.data(W, H, TS, 21);
          const docs = { a: makeImage(), b: makeImage() };
          const withIds = (img: Img, prefix: string) =>
            tilesOf(img).map((t) => ({ ...t, tileId: `${prefix}:${t.tx},${t.ty}`, tileVersion: 1 }));
          const tiles = { a: withIds(docs.a, 'doc-a'), b: withIds(docs.b, 'doc-b') };

          const client = new RenderClient({
            sessionId: 'e2e',
            documentId: 'composite-eviction',
            createWorker: () => helpers.createWorker(hideGpu),
            tileStoreBytes: budget,
          });
          const ready = await client.start();
          const report = await client.probeCapabilities();
          const expectedPath = report?.webgpu.status === 'available' ? 'gpu' : 'cpu';
          const summary = (out: Outcome, requested: number) => ({
            status: out.status,
            requested,
            revision: out.frame?.revision,
            path: out.frame?.path,
            resent: out.frame?.resent,
            tilesWithContent: out.frame?.stats.tilesWithContent,
            tilesReferenced: out.frame?.stats.tilesReferenced,
            tileStore: out.frame?.stats.tileStore,
          });

          // --- the two documents in turn, each translated by its own offset
          let revision = 0;
          const alternating = [];
          for (const [i, doc] of (['a', 'b', 'a', 'b', 'a', 'b'] as const).entries()) {
            const dx = 11 * i - 20;
            const dy = 7 - 3 * i;
            const out: Outcome = await client.composite({
              revision: ++revision,
              grid,
              spec: { mode: 'translate', dx, dy, tiles: tiles[doc] },
            }).done;
            const want = R.translateClone(docs[doc], dx, dy).pixels;
            let mismatches = -1;
            if (out.status === 'frame' && out.frame) {
              mismatches = 0;
              for (let k = 0; k < want.length; k++) if (out.frame.pixels[k] !== want[k]) mismatches++;
            }
            alternating.push({ doc, ...summary(out, revision), mismatches });
          }

          // --- one frame whose working set alone (both documents) exceeds the budget
          const out: Outcome = await client.composite({
            revision: ++revision,
            grid,
            spec: {
              mode: 'normal',
              layers: [
                { opacity: 1, tiles: tiles.a },
                { opacity: 0.6, tiles: tiles.b },
              ],
            },
          }).done;
          const expected = R.compositeNormal(W, H, [
            { image: docs.a, opacity: 1 },
            { image: docs.b, opacity: 0.6 },
          ]).pixels;
          let maxAbs = 0;
          for (const img of [docs.a, docs.b]) for (const v of img.pixels) maxAbs = Math.max(maxAbs, Math.abs(v));
          let maxErr = -1;
          if (out.status === 'frame' && out.frame) {
            maxErr = 0;
            for (let k = 0; k < expected.length; k++) {
              maxErr = Math.max(maxErr, Math.abs(out.frame.pixels[k] - expected[k]));
            }
          }
          const overBudget = { ...summary(out, revision), maxErr, tol: 2 * 8 * 2 ** -24 * (1 + maxAbs) };

          const tileStats = client.tileStats();
          const stats = client.stats();
          client.dispose();
          return { ready, expectedPath, alternating, overBudget, tileStats, stats };
        },
        { urls: MODULES, hideGpu: scope.hideGpu, budget: STORE_BUDGET }
      );

      console.log(`PEWORK-88 worker eviction (${scope.name}): ${JSON.stringify(run)}`);
      await testInfo.attach('worker-eviction.json', {
        body: JSON.stringify(run, null, 2),
        contentType: 'application/json',
      });

      expect(run.ready).toBe(true);
      if (scope.hideGpu) expect(run.expectedPath).toBe('cpu');
      const frames = [...run.alternating, run.overBudget];
      for (const f of frames) {
        // Every composite ends in a frame, on the predicted path, at the revision it was sent as.
        expect(f, JSON.stringify(f)).toMatchObject({ status: 'frame', path: run.expectedPath });
        expect(f.revision).toBe(f.requested);
        // Memory stays bounded: the store holds at most the budget the client asked for.
        expect(f.tileStore!.budgetBytes).toBe(STORE_BUDGET);
        expect(f.tileStore!.bytes).toBeLessThanOrEqual(STORE_BUDGET);
      }
      // Frames equal the CPU reference: translation exactly, the normal frame within the bound.
      for (const f of run.alternating) expect(f.mismatches, JSON.stringify(f)).toBe(0);
      expect(run.overBudget.maxErr).toBeGreaterThanOrEqual(0);
      expect(run.overBudget.maxErr).toBeLessThanOrEqual(run.overBudget.tol);
      if (run.expectedPath === 'cpu') expect(run.overBudget.maxErr).toBe(0);

      // Each document fits, both do not. The first two frames upload everything; from then on
      // each frame finds 16 of its document's 24 tiles evicted by the other's: the worker refuses
      // it unknown-tile, and the client resends it once with those 16 and references the other 8.
      expect(run.alternating.map((f) => f.resent)).toEqual([false, false, true, true, true, true]);
      expect(run.alternating.map((f) => [f.tilesWithContent, f.tilesReferenced])).toEqual([
        [24, 0],
        [24, 0],
        [16, 8],
        [16, 8],
        [16, 8],
        [16, 8],
      ]);
      // The store evicts as it goes and is full after every frame from the second on.
      const evictions = frames.map((f) => f.tileStore!.evictions);
      expect(evictions).toEqual([...evictions].sort((x, y) => x - y));
      expect(evictions[1]).toBeGreaterThan(0);
      for (const f of frames.slice(1)) expect(f.tileStore!.bytes).toBe(STORE_BUDGET);

      // The frame that needs both documents (3 MiB against 2 MiB) still renders, after one resend:
      // the resend's references resolve before its uploads are stored, so it cannot refuse itself.
      expect(run.overBudget.resent).toBe(true);
      expect([run.overBudget.tilesWithContent, run.overBudget.tilesReferenced]).toEqual([16, 32]);
      expect(run.tileStats.resends).toBe(5);
      expect(run.stats).toEqual({ invalid: 0, staleIdentity: 0, unknownOperation: 0, outOfOrder: 0, pending: 0 });
    });

    test(`cancel wins and revisions publish in order through the real worker (${scope.name})`, async ({
      page,
    }, testInfo) => {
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

          // --- cancel right after submitting: the client ends it as cancelled whichever race wins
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
      // Device detection and fallback can resolve before or after the worker reads cancel. Either
      // worker terminal reply is valid; the client must still report cancellation and drop a frame.
      expect(run.workerRepliesForCancelled).toHaveLength(2);
      expect(['cancelled', 'frame']).toContain(run.workerRepliesForCancelled[1]);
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
