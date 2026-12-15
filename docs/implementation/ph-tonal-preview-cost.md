# Tonal and Sponge live-preview cost (PEWORK-397, evidence only)

**No decision has been taken.** The owner deferred it on 14 December 2026 and asked for evidence first.
The open question: how large an image and stroke must the Dodge, Burn and Sponge live preview stay
responsive for, and is any change needed?

## What was measured

One preview call of the real `dodge` and `sponge` processors, which is what one pointer move triggers,
in headless Chrome on origin/main `5274d001`. `io-only` rows time only a full-image copy, read-back and
write-back.

## Caveats before using the numbers

- Software rendering on a 2-core WSL host that other agents were loading. Absolute times are inflated
  and noisy; some rows are not monotonic. Compare the faster-run column and the shape, not single cells.
- No real pointer, no compositing of the preview onto the screen, no GPU. Burn was not timed separately
  (same arithmetic path as Dodge).
- Repeat on a desktop with GPU acceleration before choosing a size limit.

## What the runs show

- Cost rises with image area even for a short stroke with a small brush. For a 200 px stroke with a 30 px
  brush the two runs gave 46 to 207 ms per move at 2 MP, 443 to 747 ms at 12 MP and 897 to 1253 ms at
  24 MP (medians). The ordering by image size held; the absolute figures differ by up to about 2x
  between runs, so do not derive a budget from them. 60 frames per second needs under 17 ms.
- The `io-only` rows show that copying, reading back and writing the whole image is itself a large part
  of the cost (about 45 to 77 % of a short stroke at 2 MP in run 2). This is an indication, not a
  decomposition: the floor was measured in one run only.
- Longer strokes and larger brushes do not give a clean trend in these data: noise hides it.

## Candidate changes to weigh later (none of them has been measured)

1. Process only the stroke's bounding rectangle. An earlier estimate that this would save only about
   33 ms came from a Node measurement without canvas read-back (PEMSG-866), so it does not settle it.
2. Latest-wins coalescing of pointer moves per animation frame.
3. Persistent arc sampler with finalized coverage tiles and a replaceable transient tail.

## Before deciding

On a GPU-accelerated desktop, with compositing and realistic pointer input: compare full-image with
partial-image read/compute/write, per-event with per-frame preview, and full-stroke replay with
incremental coverage. Include Protect Tones, scene-linear Sponge, a selection and Burn.

An adversarial free-model review of this benchmark (14 December 2026) raised the noise, the single-run
floor and the unmeasured candidates; the text above reflects it.

## Run 1

```
chrome 156.0.8078.73
tool    image      brush stroke  median  min (ms per preview call)
dodge   1920x1080     30    200      55   49
sponge  1920x1080     30    200      46   42
dodge   1920x1080     30   1000      52   50
sponge  1920x1080     30   1000      51   48
dodge   1920x1080     30   3000      80   77
sponge  1920x1080     30   3000      67   59
dodge   1920x1080    200    200      54   51
sponge  1920x1080    200    200      49   48
dodge   1920x1080    200   1000     101   97
sponge  1920x1080    200   1000     120  106
dodge   1920x1080    200   3000     351  269
sponge  1920x1080    200   3000     308  255
dodge   4000x3000     30    200     522  325
sponge  4000x3000     30    200     747  628
dodge   4000x3000     30   1000     473  428
sponge  4000x3000     30   1000     483  416
dodge   4000x3000     30   3000     406  394
sponge  4000x3000     30   3000     768  537
dodge   4000x3000    200    200     800  605
sponge  4000x3000    200    200     593  367
dodge   4000x3000    200   1000     414  387
sponge  4000x3000    200   1000     524  296
dodge   4000x3000    200   3000     901  795
sponge  4000x3000    200   3000    1728  758
dodge   6000x4000     30    200     959  565
sponge  6000x4000     30    200    1029  535
dodge   6000x4000     30   1000    1247  705
sponge  6000x4000     30   1000     628  609
dodge   6000x4000     30   3000     855  622
sponge  6000x4000     30   3000    1622  981
dodge   6000x4000    200    200     868  656
sponge  6000x4000    200    200    1851  851
dodge   6000x4000    200   1000    1509  884
sponge  6000x4000    200   1000    1403  886
dodge   6000x4000    200   3000    2355 1225
sponge  6000x4000    200   3000    1748  957
```

## Run 2 (adds io-only floor)

```
chrome 156.0.8078.73
tool    image      brush stroke  median  min (ms per preview call)
io-only 1920x1080      0      0      94   60
dodge   1920x1080     30    200     122  102
sponge  1920x1080     30    200     207  144
dodge   1920x1080     30   1000     206  161
sponge  1920x1080     30   1000     203  182
dodge   1920x1080     30   3000     277  258
sponge  1920x1080     30   3000     296  272
dodge   1920x1080    200    200     254  204
sponge  1920x1080    200    200     171  115
dodge   1920x1080    200   1000     235  213
sponge  1920x1080    200   1000     164  137
dodge   1920x1080    200   3000     496  416
sponge  1920x1080    200   3000     392  312
io-only 4000x3000      0      0     257  185
dodge   4000x3000     30    200     443  348
sponge  4000x3000     30    200     506  391
dodge   4000x3000     30   1000     400  389
sponge  4000x3000     30   1000     896  684
dodge   4000x3000     30   3000     630  337
sponge  4000x3000     30   3000     337  296
dodge   4000x3000    200    200     374  313
sponge  4000x3000    200    200     407  337
dodge   4000x3000    200   1000     467  402
sponge  4000x3000    200   1000     455  434
dodge   4000x3000    200   3000     500  479
sponge  4000x3000    200   3000     685  416
io-only 6000x4000      0      0     923  286
dodge   6000x4000     30    200     897  706
sponge  6000x4000     30    200    1253  825
dodge   6000x4000     30   1000     624  617
sponge  6000x4000     30   1000    1535 1234
dodge   6000x4000     30   3000    1004  710
sponge  6000x4000     30   3000    1281  819
dodge   6000x4000    200    200     614  531
sponge  6000x4000    200    200    1403  901
dodge   6000x4000    200   1000     737  716
sponge  6000x4000    200   1000     570  537
dodge   6000x4000    200   3000    2186 1230
sponge  6000x4000    200   3000     650  608
```

## entry.ts

```ts
// Cost of ONE live-preview call (what a pointer move triggers) for Dodge and Sponge, in a real browser engine.
import { dodge } from '@ph/tools/dodgeBurn.ts';
import { sponge } from '@ph/tools/sponge.ts';

type Row = { tool: string; w: number; h: number; brush: number; strokePx: number; medianMs: number; minMs: number };

const textured = (w: number, h: number): OffscreenCanvas => {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
  const image = ctx.createImageData(w, h);
  let seed = 11;
  for (let i = 0; i < image.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    image.data[i] = 50 + ((seed >>> 8) % 150);
    image.data[i + 1] = 40 + ((seed >>> 12) % 150);
    image.data[i + 2] = 30 + ((seed >>> 16) % 150);
    image.data[i + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
};

// A zig-zag of the requested path length with a point every 8 px, kept inside the image.
const stroke = (w: number, h: number, length: number) => {
  const points = [{ x: 100, y: h / 3 }];
  let x = 100;
  let direction = 1;
  let y = h / 3;
  for (let travelled = 0; travelled < length; travelled += 8) {
    x += 8 * direction;
    if (x > w - 100 || x < 100) {
      direction *= -1;
      y += 40;
    }
    points.push({ x, y });
  }
  return points;
};

(globalThis as unknown as { runBench: () => Row[] }).runBench = () => {
  const rows: Row[] = [];
  for (const [w, h] of [
    [1920, 1080],
    [4000, 3000],
    [6000, 4000],
  ] as const) {
    const source = textured(w, h);
    // Floor for any processor that round-trips the whole image: copy the source, read it back, write it.
    const floor: number[] = [];
    for (let repeat = 0; repeat < 6; repeat += 1) {
      const start = performance.now();
      const out = new OffscreenCanvas(w, h);
      const ctx = out.getContext('2d')!;
      ctx.drawImage(source, 0, 0);
      ctx.putImageData(ctx.getImageData(0, 0, w, h), 0, 0);
      ctx.getImageData(0, 0, 1, 1);
      floor.push(performance.now() - start);
    }
    const warmFloor = floor.slice(1).sort((x, y) => x - y);
    rows.push({
      tool: 'io-only',
      w,
      h,
      brush: 0,
      strokePx: 0,
      medianMs: Math.round(warmFloor[2]!),
      minMs: Math.round(warmFloor[0]!),
    });
    for (const brush of [30, 200]) {
      for (const strokePx of [200, 1000, 3000]) {
        const points = stroke(w, h, strokePx);
        const calls = {
          dodge: () =>
            dodge({ bitmap: source, size: { width: w, height: h } })({
              toolName: 'dodge',
              exposure: 60,
              range: 'midtones',
              size: brush,
              hardness: 50,
              points,
            } as never),
          sponge: () =>
            sponge({ bitmap: source, size: { width: w, height: h } })({
              toolName: 'sponge',
              mode: 'saturate',
              flow: 50,
              vibrance: false,
              size: brush,
              hardness: 50,
              points,
            } as never),
        };
        for (const [tool, call] of Object.entries(calls)) {
          const times: number[] = [];
          for (let repeat = 0; repeat < 6; repeat += 1) {
            const start = performance.now();
            const [canvas] = call() as unknown as OffscreenCanvas[];
            // Force the pending write to complete, as compositing the preview would.
            canvas!.getContext('2d')!.getImageData(0, 0, 1, 1);
            times.push(performance.now() - start);
          }
          const warm = times.slice(1).sort((a, b) => a - b);
          rows.push({ tool, w, h, brush, strokePx, medianMs: Math.round(warm[2]!), minMs: Math.round(warm[0]!) });
        }
      }
    }
  }
  return rows;
};
```

## run.mjs

```js
// Usage: node run.mjs <ph worktree>. Bundles entry.ts against that tree and runs it in headless system Chrome.
import { createRequire } from 'node:module';

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const tree = process.argv[2];
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(tree, 'package.json'));
const { build } = await import(require.resolve('vite'));
const { chromium } = require('playwright');

const result = await build({
  configFile: false,
  root: here,
  logLevel: 'error',
  resolve: { alias: { '@ph': join(tree, 'src') } },
  build: {
    write: false,
    minify: true,
    lib: { entry: join(here, 'entry.ts'), formats: ['iife'], name: 'bench' },
  },
});
const code = (Array.isArray(result) ? result[0] : result).output[0].code;

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
const page = await browser.newPage();
page.on('pageerror', (error) => console.error('pageerror', error.message));
await page.setContent('<!doctype html><title>bench</title>');
await page.addScriptTag({ content: code });
page.setDefaultTimeout(0);
const rows = await page.evaluate(() => globalThis.runBench());
console.log(`chrome ${browser.version()}`);
console.log('tool    image      brush stroke  median  min (ms per preview call)');
for (const r of rows) {
  console.log(
    `${r.tool.padEnd(7)} ${`${r.w}x${r.h}`.padEnd(10)} ${String(r.brush).padStart(5)} ${String(r.strokePx).padStart(6)} ${String(r.medianMs).padStart(7)} ${String(r.minMs).padStart(4)}`
  );
}
await browser.close();
```
