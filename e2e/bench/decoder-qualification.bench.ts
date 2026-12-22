// Opt-in, bounded real-loader pilot. Run under the repository heavy-slot supervisor.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { chromium, test } from '@playwright/test';
import { makeSyntheticPng } from '../../src/engine/memory/decoder-qualification-fixture';
import { serializeReceipt } from '../../src/engine/memory/decoder-measurement-receipt';
import { buildDecoderReceipt, observedLoaderPath, type ProcessSample } from './decoder-qualification-runner';
import type * as PageModule from './decoder-qualification-page';

const run = promisify(execFile);
const PAGE = '/e2e/bench/decoder-qualification-page.ts';
const enabled = process.env.PH_DECODER_BENCH === '1';
function requireHeavySlot(): void {
  if (process.env.PH_HEAVY_REQUIRE_PROTECTION !== '1' || process.env.PH_HEAVY_HELD !== '1')
    throw new Error('Run under ph-heavy with protection required');
  // Playwright may transform this entry point to CommonJS. Check the existing ESM lock
  // helpers in a short-lived Node child, whose ancestors include the actual runner.
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { listHolders } from './scripts/lib/ph-lock/index.mjs';
    import { ancestorPids } from './scripts/lib/ph-lock/suite-exclusion.mjs';
    import { processStartToken } from './scripts/lib/process-identity.mjs';
    const ancestors = new Set(ancestorPids());
    if (!listHolders({ className: 'heavy' }).some(h => ancestors.has(h.pid) &&
      h.startToken && processStartToken(h.pid) === h.startToken)) process.exit(1);
  `,
    ],
    { stdio: 'pipe', timeout: 10000 }
  );
}

async function sampleTree(root: number): Promise<ProcessSample> {
  const startMs = Date.now();
  try {
    const { stdout } = await run('ps', ['-A', '-o', 'pid=,ppid=,rss='], { maxBuffer: 8 * 1024 * 1024, timeout: 5000 });
    const rows = stdout.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), rss: Number(match[3]) }] : [];
    });
    if (!rows.some((r) => r.pid === root && r.rss > 0)) throw new Error('Browser root unavailable');
    const ids = new Set([root]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows)
        if (!ids.has(row.pid) && ids.has(row.parent)) {
          ids.add(row.pid);
          changed = true;
        }
    }
    const bytes = rows.filter((r) => ids.has(r.pid)).reduce((sum, r) => sum + r.rss * 1024, 0);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error('Invalid process RSS');
    return { startMs, endMs: Date.now(), bytes };
  } catch (error) {
    return { startMs, endMs: Date.now(), bytes: null, reason: String(error) };
  }
}

test('bounded PNG loader measurement (PEWORK-319)', async ({ baseURL }) => {
  test.skip(!enabled, 'Opt in with PH_DECODER_BENCH=1');
  test.setTimeout(180_000);
  if (!baseURL) throw new Error('Missing local benchmark base URL');
  requireHeavySlot();
  const build = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const permitted = new Set([
    'docs/evidence/pework-319/README.md',
    ...['256-flat-stored', '256-flat-compressed', '1024-noise-compressed'].flatMap((name) => [
      `docs/evidence/pework-319/2026-12-22-blob-url/${name}.json`,
      `docs/evidence/pework-319/2026-12-22-blob-url/${name}.samples.json`,
    ]),
    ...['256-flat-stored', '256-flat-compressed', '1024-noise-compressed'].flatMap((name) => [
      `docs/evidence/pework-319/${name}.json`,
      `docs/evidence/pework-319/${name}.samples.json`,
    ]),
    'e2e/bench/decoder-qualification.md',
    'e2e/bench/decoder-qualification-contract.ts',
    'e2e/bench/decoder-qualification-page.ts',
    'e2e/bench/decoder-qualification-runner.ts',
    'e2e/bench/decoder-qualification.bench.ts',
    'e2e/bench/__tests__/decoder-qualification-page.unit.test.ts',
    'e2e/bench/__tests__/decoder-qualification-runner.unit.test.ts',
  ]);
  const changes = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  if (changes.some((entry) => !permitted.has(entry.slice(3))))
    throw new Error('Pilot requires a clean base apart from the identified decoder benchmark files');
  const sourceDigest = createHash('sha256');
  for (const file of [
    'decoder-qualification-contract.ts',
    'decoder-qualification-page.ts',
    'decoder-qualification-runner.ts',
    'decoder-qualification.bench.ts',
  ])
    sourceDigest.update(file).update(readFileSync(path.join(process.cwd(), 'e2e/bench', file)));
  const server = await chromium.launchServer({
    channel: 'chrome',
    headless: true,
    args: ['--enable-precise-memory-info'],
  });
  try {
    const browser = await chromium.connect(server.wsEndpoint());
    try {
      const inertUrl = new URL('/__decoder_bench__', baseURL).href;
      const openPage = async () => {
        const page = await browser.newPage();
        await page.route(inertUrl, (route) =>
          route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Decoder benchmark</title>' })
        );
        await page.goto(inertUrl);
        // Load the app module before the fixture baseline, excluding Vite compilation and imports.
        await page.evaluate(async (url) => {
          const mod = (await import(/* @vite-ignore */ url)) as typeof PageModule;
          await mod.realLoader();
        }, PAGE);
        return page;
      };
      let page = await openPage();
      const prepare = async (bytes: Uint8Array) => {
        await page.evaluate(
          async ({ url, data }) => {
            const mod = (await import(/* @vite-ignore */ url)) as typeof PageModule;
            mod.prepareFile(data);
          },
          { url: PAGE, data: Buffer.from(bytes).toString('base64') }
        );
      };
      const measure = (width: number, height: number) =>
        page.evaluate(
          async ({ url, width: w, height: h }) => {
            const mod = (await import(/* @vite-ignore */ url)) as typeof PageModule;
            return mod.measureFile({ width: w, height: h });
          },
          { url: PAGE, width, height }
        );
      const finish = () =>
        page.evaluate(async (url) => {
          const mod = (await import(/* @vite-ignore */ url)) as typeof PageModule;
          return mod.finishFile();
        }, PAGE);
      const clear = () =>
        page.evaluate(async (url) => {
          const mod = (await import(/* @vite-ignore */ url)) as typeof PageModule;
          mod.clearFile();
        }, PAGE);
      const malformed = () =>
        page.evaluate(async (url) => {
          const mod = (await import(/* @vite-ignore */ url)) as typeof PageModule;
          return mod.runMalformedControl(mod.makeBrowserFixture({ width: 256, height: 256, pattern: 'flat' }));
        }, PAGE);
      const directory = path.join(process.cwd(), 'test-results', 'decoder-qualification');
      await mkdir(directory, { recursive: true });
      const specs = [
        { width: 256, height: 256, pattern: 'flat', packing: 'stored' },
        { width: 256, height: 256, pattern: 'flat', packing: 'compressed' },
        { width: 1024, height: 1024, pattern: 'noise', packing: 'compressed' },
      ] as const;
      for (const spec of specs) {
        const fixture = makeSyntheticPng(
          { seed: 42, ...spec },
          spec.packing === 'compressed'
            ? { compress: (raw) => deflateSync(raw, { level: 6 }), compressorId: 'node-zlib-l6' }
            : {}
        );
        const measured = [];
        for (let i = 0; i < 3; i++) {
          // A fresh context prevents reuse of the previous run's decoded data URL.
          await page.close();
          page = await openPage();
          await prepare(fixture.bytes);
          const samples: ProcessSample[] = [await sampleTree(server.process().pid!)];
          let active = true;
          const sampling = (async () => {
            while (active) {
              samples.push(await sampleTree(server.process().pid!));
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 10);
              });
            }
          })();
          try {
            const result = await measure(fixture.width, fixture.height);
            // Hold the image element through an explicit post-load sample.
            samples.push(await sampleTree(server.process().pid!));
            result.boundaries.push(await finish());
            measured.push({ page: result, samples });
          } finally {
            active = false;
            await sampling;
            await clear();
          }
        }
        if (!(await malformed())) throw new Error('Malformed PNG was not refused');
        const now = new Date().toISOString();
        const loaderPath = observedLoaderPath(measured);
        const receipt = buildDecoderReceipt(
          {
            fixtureId: fixture.fixtureId,
            format: 'png',
            width: fixture.width,
            height: fixture.height,
            encodedBytes: fixture.encodedBytes,
            rgba8FloorBytes: fixture.rgba8FloorBytes,
            fingerprint: fixture.fingerprint,
          },
          {
            browser: { name: 'Chrome', version: browser.version() },
            build: build + ' source-sha256:' + sourceDigest.copy().digest('hex'),
            backend: 'Chrome headless, browser-default; GPU state unobserved',
            decoderPath:
              loaderPath === 'blob-url'
                ? 'loadImageFile PNG Blob URL HTMLImageElement'
                : 'loadImageFile PNG FileReader/DataURL HTMLImageElement',
          },
          measured,
          { tool: 'PEWORK-319 bounded pilot', runId: now + ':' + spec.pattern + ':' + spec.packing, collectedAt: now }
        );
        const name = spec.width + '-' + spec.pattern + '-' + spec.packing;
        await writeFile(path.join(directory, name + '.json'), serializeReceipt(receipt));
        await writeFile(
          path.join(directory, name + '.samples.json'),
          JSON.stringify({ measured, malformedRejected: true }, null, 2)
        );
      }
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
});
