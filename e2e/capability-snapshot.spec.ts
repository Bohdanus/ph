/**
 * PEWORK-211: the capability snapshot, tier choice, isolation decision and device-loss telemetry in
 * a real browser, against the browser's own answers.
 *
 * Expected values come from the page (`navigator`, `window.crossOriginIsolated`) or from the WebGPU
 * specification (the default limits, written out below), never from the code under test.
 *
 * What runs where:
 *  - the snapshot, tier and isolation tests need no GPU and run everywhere;
 *  - the device tests need an adapter and are skipped, with the reason recorded, when this browser
 *    has none (e2e/skip-baseline.json lists them for Linux and Windows CI);
 *  - a real `device.destroy()` is exercised. A device lost with reason "unknown" cannot be provoked
 *    from a page, so that half uses a stand-in whose `lost` promise resolves with it.
 *
 * Nothing in the application calls these modules yet; the page is only used to load them and to give
 * them a real `navigator`.
 */
import { expect, test, type Page } from './fixtures/extended-test';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

const MODULES = {
  snapshot: '/src/engine/capability/snapshot.ts',
  tiers: '/src/engine/capability/tiers.ts',
  isolation: '/src/engine/capability/isolation.ts',
  telemetry: '/src/engine/capability/telemetry.ts',
  device: '/src/engine/capability/device.ts',
  limits: '/src/engine/capability/device-limits.ts',
  tierTable: '/src/engine/capability/tier-table.ts',
};

/** The WebGPU specification's default limits for the eight the pipelines read. */
const SPEC_DEFAULT_LIMITS = {
  maxTextureDimension2D: 8192,
  maxTextureArrayLayers: 256,
  maxStorageBufferBindingSize: 134217728,
  maxBufferSize: 268435456,
  maxComputeWorkgroupStorageSize: 16384,
  maxComputeInvocationsPerWorkgroup: 256,
  maxStorageTexturesPerShaderStage: 4,
  maxStorageBuffersPerShaderStage: 8,
} as const;

const SNAPSHOT_KEYS = [
  'crossOriginIsolated',
  'deviceMemoryGiB',
  'environment',
  'gpu',
  'hardwareConcurrency',
  'jsHeapLimitBytes',
  'maxTouchPoints',
  'offscreenCanvasAvailable',
  'opfsAvailable',
  'sharedArrayBufferAvailable',
  'storage',
  'version',
  'webLocksAvailable',
];

const ISOLATED_PATH = '/__capability-isolated__';

/** What the browser itself says, read without the modules under test. */
type Truth = {
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  hardwareConcurrency: number;
  deviceMemory: number | null;
  /** `navigator.maxTouchPoints`: 0 on a headless desktop. */
  maxTouchPoints: number;
  /** `performance.memory.jsHeapSizeLimit`, Chromium only. */
  jsHeapLimit: number | null;
  hasGpuObject: boolean;
  offscreenCanvas: boolean;
  opfs: boolean;
  locks: boolean;
};

async function browserTruth(page: Page): Promise<Truth> {
  return page.evaluate(() => {
    const nav = navigator as Navigator & { deviceMemory?: number; gpu?: unknown };
    return {
      crossOriginIsolated: window.crossOriginIsolated,
      sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
      hardwareConcurrency: nav.hardwareConcurrency,
      deviceMemory: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
      maxTouchPoints: nav.maxTouchPoints,
      jsHeapLimit:
        (performance as Performance & { memory?: { jsHeapSizeLimit?: number } }).memory?.jsHeapSizeLimit ?? null,
      hasGpuObject: !!nav.gpu,
      offscreenCanvas: typeof OffscreenCanvas === 'function',
      opfs: typeof nav.storage?.getDirectory === 'function',
      locks: typeof nav.locks?.request === 'function',
    };
  });
}

/** Skips the calling test, with the reason recorded, unless this page can get a WebGPU adapter. */
async function requireAdapter(page: Page, testInfo: { annotations: { type: string; description?: string }[] }) {
  const reason = await page.evaluate(async () => {
    const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
    if (!gpu) return 'navigator.gpu is absent';
    return (await gpu.requestAdapter()) ? null : 'no WebGPU adapter';
  });
  if (reason !== null) {
    testInfo.annotations.push({ type: 'skip-reason', description: reason });
    test.skip(true, reason);
  }
}

test.describe('capability snapshot, tier, isolation and telemetry (PEWORK-211)', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('a real snapshot has the versioned shape and agrees with the browser', async ({ page }, testInfo) => {
    const truth = await browserTruth(page);
    const result = await page.evaluate(async (urls) => {
      const { takeCapabilitySnapshot, parseCapabilitySnapshot } = await import(/* @vite-ignore */ urls.snapshot);
      const snapshot = await takeCapabilitySnapshot();
      const wire = JSON.parse(JSON.stringify(snapshot));
      return { snapshot, roundTrips: JSON.stringify(parseCapabilitySnapshot(wire)) === JSON.stringify(snapshot) };
    }, MODULES);
    const { snapshot } = result;
    testInfo.annotations.push({ type: 'snapshot', description: JSON.stringify(snapshot) });

    expect(Object.keys(snapshot).sort()).toEqual(SNAPSHOT_KEYS);
    expect(snapshot.version).toBe(1);
    expect(snapshot.environment).toBe('window');
    expect(snapshot.hardwareConcurrency).toBe(truth.hardwareConcurrency);
    expect(snapshot.deviceMemoryGiB).toBe(truth.deviceMemory);
    expect(snapshot.jsHeapLimitBytes).toBe(truth.jsHeapLimit);
    expect(snapshot.maxTouchPoints).toBe(truth.maxTouchPoints);
    expect(snapshot.crossOriginIsolated).toBe(truth.crossOriginIsolated);
    expect(snapshot.sharedArrayBufferAvailable).toBe(truth.sharedArrayBuffer);
    expect(snapshot.offscreenCanvasAvailable).toBe(truth.offscreenCanvas);
    expect(snapshot.opfsAvailable).toBe(truth.opfs);
    expect(snapshot.webLocksAvailable).toBe(truth.locks);
    expect(Object.keys(snapshot.storage).sort()).toEqual(['quotaBytes', 'usageBytes']);
    for (const value of Object.values(snapshot.storage)) {
      expect(value === null || (typeof value === 'number' && value >= 0)).toBe(true);
    }
    expect(result.roundTrips).toBe(true);
    if (snapshot.gpu.status === 'available' && snapshot.gpu.limits) {
      // No request in the snapshot is ever above the adapter limit it records alongside it.
      for (const lowered of snapshot.gpu.limits.loweredRequests) {
        expect(lowered.asked === null || lowered.asked <= lowered.adapterLimit).toBe(true);
      }
      for (const [name, asked] of Object.entries(snapshot.gpu.limits.requestedLimits as Record<string, number>)) {
        expect(asked, name).toBeLessThanOrEqual(snapshot.gpu.limits.adapterLimits[name]);
      }
    }

    if (!truth.hasGpuObject) {
      expect(snapshot.gpu).toEqual({ status: 'absent' });
    } else {
      expect(['available', 'no-adapter', 'device-failed']).toContain(snapshot.gpu.status);
    }
  });

  test('a snapshot with the GPU hidden says "absent" and still yields a tier', async ({ page }) => {
    const result = await page.evaluate(async (urls) => {
      const { takeCapabilitySnapshot, currentSnapshotEnvironment } = await import(/* @vite-ignore */ urls.snapshot);
      const { chooseTier } = await import(/* @vite-ignore */ urls.tiers);
      const env = currentSnapshotEnvironment();
      const snapshot = await takeCapabilitySnapshot({ ...env, probe: { ...env.probe, gpu: undefined } });
      return { gpu: snapshot.gpu, choice: chooseTier(snapshot), cores: snapshot.hardwareConcurrency };
    }, MODULES);
    expect(result.gpu).toEqual({ status: 'absent' });
    expect(['desktop', 'mobile']).toContain(result.choice.tier);
    // Without WebGPU the adapter rules do not apply; only memory and cores can lower the tier.
    expect(
      result.choice.reasons.every(
        (r: string) => r.startsWith('cores-') || r === 'device-memory-low' || r === 'touch-device-without-memory-hint'
      )
    ).toBe(true);
    expect(result.choice.inputs.adapterLimits.use).toBe('not-applicable');
  });

  test('the tier choice is deterministic, records its inputs and honours an override', async ({ page }, testInfo) => {
    const result = await page.evaluate(async (urls) => {
      const { takeCapabilitySnapshot } = await import(/* @vite-ignore */ urls.snapshot);
      const { chooseTier, telemetryTier } = await import(/* @vite-ignore */ urls.tiers);
      const first = await takeCapabilitySnapshot();
      const second = await takeCapabilitySnapshot();
      const calls = [chooseTier(first), chooseTier(first), chooseTier(first)];
      return {
        calls,
        telemetry: telemetryTier(first),
        again: chooseTier(second),
        toDesktop: chooseTier(first, 'desktop'),
        toMobile: chooseTier(first, 'mobile'),
        invalid: chooseTier(first, 'tablet'),
        nullSnapshot: chooseTier(null),
      };
    }, MODULES);
    const [a, b, c] = result.calls;
    testInfo.annotations.push({ type: 'tier', description: JSON.stringify(a) });

    // Same snapshot, same answer, down to the byte.
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(JSON.stringify(c)).toBe(JSON.stringify(a));
    // A second snapshot of the same page agrees on the tier and why (the quota can move between reads).
    expect(result.again.tier).toBe(a.tier);
    expect(result.again.reasons).toEqual(a.reasons);

    expect(['desktop', 'mobile']).toContain(a.tier);
    expect(a.source).toBe('auto');
    expect(a.tier).toBe(a.autoTier);
    expect(result.telemetry).toBe(a.tier);
    // Desktop exactly when no rule lowered it.
    expect(a.reasons.length === 0).toBe(a.tier === 'desktop');
    // The table: 512 tiles and 256 MiB, or 192 tiles and 96 MiB, at 524,288 bytes a tile.
    expect([a.tierTiles, a.tierBytes]).toEqual(a.tier === 'desktop' ? [512, 268_435_456] : [192, 100_663_296]);
    expect(a.tileBudget).toBeLessThanOrEqual(a.tierTiles);
    expect(a.tileBudget).toBeGreaterThanOrEqual(16);
    expect(a.byteBudget).toBe(a.tileBudget * 524_288);
    expect(a.inputs.override).toBe('none');
    // The touch rule agrees with what the browser itself reports: it applies exactly when there is no
    // memory hint and the browser says 2 or more touch points.
    const touchPoints = await page.evaluate(() => navigator.maxTouchPoints);
    expect(a.inputs.maxTouchPoints.value).toBe(touchPoints);
    expect(a.inputs.maxTouchPoints.tabletMinimum).toBe(2);
    expect(a.reasons.includes('touch-device-without-memory-hint')).toBe(
      a.inputs.deviceMemory.valueGiB === null && touchPoints >= 2
    );

    expect([result.toDesktop.tier, result.toDesktop.source, result.toDesktop.autoTier]).toEqual([
      'desktop',
      'override',
      a.autoTier,
    ]);
    expect([result.toMobile.tier, result.toMobile.source, result.toMobile.autoTier]).toEqual([
      'mobile',
      'override',
      a.autoTier,
    ]);
    // An override that names no tier is ignored, and the record says so.
    expect([result.invalid.tier, result.invalid.source, result.invalid.inputs.override]).toEqual([
      a.tier,
      'auto',
      'invalid-ignored',
    ]);
    // No snapshot at all is a defined answer, not an exception.
    expect(result.nullSnapshot.tier).toBe('mobile');
  });

  test('real touch emulation: with no memory hint 5 touch points is mobile, 0 and 1 are not, a known memory keeps desktop', async ({
    page,
  }) => {
    const truth = await browserTruth(page);
    const cdp = await page.context().newCDPSession(page);
    const read = async (maxTouchPoints: number) => {
      // Chromium reports exactly this many touch points once touch emulation is on, and 0 when it is off.
      // (Chromium accepts 1 to 16 points when emulation is on; off is how a page gets 0.)
      await cdp.send(
        'Emulation.setTouchEmulationEnabled',
        maxTouchPoints > 0 ? { enabled: true, maxTouchPoints } : { enabled: false }
      );
      return page.evaluate(async (urls) => {
        const { takeCapabilitySnapshot, currentSnapshotEnvironment } = await import(/* @vite-ignore */ urls.snapshot);
        const { chooseTier } = await import(/* @vite-ignore */ urls.tiers);
        const env = currentSnapshotEnvironment();
        // No GPU, so only the memory, cores and touch rules are in play. The snapshot reads the real navigator.
        const bare = { ...env, probe: { ...env.probe, gpu: undefined } };
        const known = await takeCapabilitySnapshot(bare);
        // An iPad-shaped page: the same navigator, without a memory hint.
        const hidden = await takeCapabilitySnapshot({ ...bare, deviceMemory: undefined });
        const summary = (snapshot: typeof known) => {
          const choice = chooseTier(snapshot);
          return {
            snapshotTouch: snapshot.maxTouchPoints,
            memory: snapshot.deviceMemoryGiB,
            tier: choice.tier,
            reasons: choice.reasons as string[],
            touch: choice.inputs.maxTouchPoints,
          };
        };
        return { reported: navigator.maxTouchPoints, known: summary(known), hidden: summary(hidden) };
      }, MODULES);
    };
    const TOUCH_REASON = 'touch-device-without-memory-hint';

    const five = await read(5);
    expect(five.reported).toBe(5);
    expect(five.hidden.snapshotTouch).toBe(5);
    expect(five.hidden.memory).toBeNull();
    expect(five.hidden.tier).toBe('mobile');
    expect(five.hidden.reasons).toContain(TOUCH_REASON);
    expect(five.hidden.touch).toEqual({ value: 5, tabletMinimum: 2, use: 'touch-tablet-forces-mobile' });
    if (truth.deviceMemory !== null) {
      // A touch laptop on Chrome reports its memory: the touch rule does not apply.
      expect(five.known.memory).toBe(truth.deviceMemory);
      expect(five.known.reasons).not.toContain(TOUCH_REASON);
      expect(five.known.touch).toEqual({ value: 5, tabletMinimum: 2, use: 'memory-known-not-applied' });
    }

    for (const touchPoints of [1, 0]) {
      const low = await read(touchPoints);
      expect(low.reported, String(touchPoints)).toBe(touchPoints);
      expect(low.hidden.snapshotTouch, String(touchPoints)).toBe(touchPoints);
      expect(low.hidden.reasons, String(touchPoints)).not.toContain(TOUCH_REASON);
      expect(low.hidden.touch, String(touchPoints)).toEqual({
        value: touchPoints,
        tabletMinimum: 2,
        use: 'below-tablet-minimum',
      });
    }
  });

  test('this page is not cross-origin isolated, so the decision is single-threaded', async ({ page }, testInfo) => {
    const truth = await browserTruth(page);
    const decision = await page.evaluate(async (urls) => {
      const { takeCapabilitySnapshot } = await import(/* @vite-ignore */ urls.snapshot);
      const { decideIsolation } = await import(/* @vite-ignore */ urls.isolation);
      return decideIsolation(await takeCapabilitySnapshot());
    }, MODULES);
    testInfo.annotations.push({ type: 'isolation', description: JSON.stringify(decision) });

    // The dev server sends no COOP/COEP headers. If that changes this expectation changes with it.
    expect(truth.crossOriginIsolated).toBe(false);
    expect(decision).toEqual({
      mode: 'single-threaded',
      workerPoolSize: 1,
      wasmThreads: 1,
      reason: 'not-cross-origin-isolated',
    });
  });

  test('a cross-origin-isolated page is decided threaded, with a pool bounded by its cores', async ({ page }) => {
    await page.route(`**${ISOLATED_PATH}`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        headers: { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' },
        body: '<!doctype html><title>isolated</title>',
      })
    );
    await page.goto(ISOLATED_PATH);
    const truth = await browserTruth(page);
    expect(truth.crossOriginIsolated).toBe(true);
    expect(truth.sharedArrayBuffer).toBe(true);

    const decision = await page.evaluate(async (urls) => {
      const { takeCapabilitySnapshot } = await import(/* @vite-ignore */ urls.snapshot);
      const { decideIsolation } = await import(/* @vite-ignore */ urls.isolation);
      return decideIsolation(await takeCapabilitySnapshot());
    }, MODULES);

    const expectedPool = Math.min(4, Math.max(2, truth.hardwareConcurrency - 1));
    expect(decision).toEqual({
      mode: 'threaded',
      workerPoolSize: expectedPool,
      wasmThreads: expectedPool,
      reason: 'cross-origin-isolated-with-shared-array-buffer',
    });
  });

  test('the default-limits table matches a device made with no requested limits', async ({ page }, testInfo) => {
    await requireAdapter(page, testInfo);
    const result = await page.evaluate(async (urls) => {
      const { WEBGPU_DEFAULT_LIMITS } = await import(/* @vite-ignore */ urls.limits);
      const adapter = await (navigator as Navigator & { gpu: GPU }).gpu.requestAdapter();
      const device = await adapter!.requestDevice();
      const names = Object.keys(WEBGPU_DEFAULT_LIMITS);
      const real: Record<string, number> = {};
      for (const name of names) real[name] = (device.limits as unknown as Record<string, number>)[name];
      device.destroy();
      return { table: { ...WEBGPU_DEFAULT_LIMITS }, real };
    }, MODULES);
    expect(result.table).toEqual(SPEC_DEFAULT_LIMITS);
    expect(result.real).toEqual(SPEC_DEFAULT_LIMITS);
  });

  test('acquireDevice gives a working device from a fresh adapter every time, with the limits it asked for', async ({
    page,
  }, testInfo) => {
    await requireAdapter(page, testInfo);
    const result = await page.evaluate(async (urls) => {
      const { acquireDevice } = await import(/* @vite-ignore */ urls.device);
      const { pipelineNeedsForTier } = await import(/* @vite-ignore */ urls.tierTable);
      const gpu = (navigator as Navigator & { gpu: GPU }).gpu;
      const needs = pipelineNeedsForTier('desktop');
      const first = await acquireDevice(gpu, { needs });
      const second = await acquireDevice(gpu, { needs });
      const used = [];
      for (const acquired of [first, second]) {
        if (acquired.status !== 'ok') {
          used.push(false);
          continue;
        }
        // GPUBufferUsage.COPY_DST, spelled out because the e2e type environment declares no GPUBufferUsage.
        const buffer = acquired.device.createBuffer({ size: 16, usage: 0x08 });
        await acquired.device.queue.onSubmittedWorkDone();
        buffer.destroy();
        used.push(true);
      }
      const out = {
        needs,
        statuses: [first.status, second.status],
        distinct: first.device !== second.device,
        used,
        records: [first.record, second.record],
      };
      first.device?.destroy();
      second.device?.destroy();
      return out;
    }, MODULES);

    expect(result.needs).toEqual({ maxBufferSize: 268_435_456, maxStorageBufferBindingSize: 268_435_456 });
    // The second acquisition is the one that fails if an adapter is reused: a consumed adapter cannot make a device.
    expect(result.statuses).toEqual(['ok', 'ok']);
    expect(result.distinct).toBe(true);
    expect(result.used).toEqual([true, true]);
    for (const record of result.records) {
      testInfo.annotations.push({ type: 'acquisition', description: JSON.stringify(record) });
      expect(record.limitMismatches).toEqual([]);
      // Whatever was requested was granted; the record says what was not offered.
      for (const [name, wanted] of Object.entries(record.requestedLimits as Record<string, number>)) {
        expect(record.grantedLimits[name]).toBeGreaterThanOrEqual(wanted);
      }
      expect(record.grantedLimits.maxStorageBufferBindingSize).toBeGreaterThanOrEqual(
        SPEC_DEFAULT_LIMITS.maxStorageBufferBindingSize
      );
    }
    // 268,435,456 is the default maxBufferSize, so only the storage binding size is ever requested for it.
    // Where the adapter offers that much (every adapter this was run on), the request is exactly that.
    const unmet = result.records.map((r: { unmetNeeds: unknown[] }) => r.unmetNeeds.length);
    testInfo.annotations.push({ type: 'unmet-needs', description: JSON.stringify(unmet) });
    for (const record of result.records) {
      expect(record.requestedLimits).toEqual({ maxStorageBufferBindingSize: 268_435_456 });
      expect(record.unmetNeeds).toEqual([]);
    }
  });

  test('a request above the real adapter limit is rejected with an OperationError, and acquireDevice lowers it instead', async ({
    page,
  }, testInfo) => {
    await requireAdapter(page, testInfo);
    const result = await page.evaluate(async (urls) => {
      const { acquireDevice } = await import(/* @vite-ignore */ urls.device);
      const gpu = (navigator as Navigator & { gpu: GPU }).gpu;
      const limit = (await gpu.requestAdapter())!.limits.maxTextureDimension2D;
      // What the real adapter does with a request one above its own limit.
      let direct: string;
      try {
        const device = await (await gpu.requestAdapter())!.requestDevice({
          requiredLimits: { maxTextureDimension2D: limit + 1 },
        });
        device.destroy();
        direct = 'accepted';
      } catch (error) {
        direct = (error as { name?: string })?.name ?? 'unnamed';
      }
      const acquired = await acquireDevice(gpu, { needs: { maxTextureDimension2D: limit + 1 } });
      const out = {
        limit,
        direct,
        status: acquired.status,
        record: acquired.record,
        granted: acquired.device ? acquired.device.limits.maxTextureDimension2D : null,
      };
      acquired.device?.destroy();
      return out;
    }, MODULES);

    // The browser's own behaviour first: this is why the request must be lowered.
    expect(result.direct).toBe('OperationError');
    // WebGPU defaults maxTextureDimension2D to 8192, and an adapter offers at least that.
    expect(result.limit).toBeGreaterThanOrEqual(8192);
    const asked = result.limit > 8192 ? result.limit : null;
    expect(result.status).toBe('ok');
    expect(result.record.loweredRequests).toEqual([
      { name: 'maxTextureDimension2D', needed: result.limit + 1, asked, adapterLimit: result.limit },
    ]);
    expect(result.record.requestedLimits).toEqual(asked === null ? {} : { maxTextureDimension2D: asked });
    expect(result.granted).toBe(asked ?? 8192);
    expect(result.record.limitMismatches).toEqual([]);
  });

  test('a real device.destroy() is a deliberate teardown, not a crash', async ({ page }, testInfo) => {
    await requireAdapter(page, testInfo);
    const result = await page.evaluate(async (urls) => {
      const { createTelemetry, isCrash } = await import(/* @vite-ignore */ urls.telemetry);
      const adapter = await (navigator as Navigator & { gpu: GPU }).gpu.requestAdapter();
      const device = await adapter!.requestDevice();
      const events: unknown[] = [];
      const telemetry = createTelemetry((event: unknown) => events.push(event), { tier: () => 'desktop' });
      telemetry.watchDevice(device);
      device.destroy();
      const info = await device.lost;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      return { browserReason: info.reason, events, crashes: events.filter((e) => isCrash(e)).length };
    }, MODULES);

    // The browser's own word for it, then what we made of it.
    expect(result.browserReason).toBe('destroyed');
    expect(result.events).toEqual([
      { schema: 1, tier: 'desktop', type: 'device-lost', reason: 'destroyed', deliberate: true },
    ]);
    expect(result.crashes).toBe(0);
  });

  test('a device lost for an unknown reason is a crash, and its message is never reported', async ({ page }) => {
    const result = await page.evaluate(async (urls) => {
      const { createTelemetry, isCrash } = await import(/* @vite-ignore */ urls.telemetry);
      const events: unknown[] = [];
      const telemetry = createTelemetry((event: unknown) => events.push(event), { tier: () => 'mobile' });
      // A page cannot make a driver reset, so the device is a stand-in with the shape of the real one.
      const secret = 'GPU hang at /Users/someone/private/project.psd';
      telemetry.watchDevice({ lost: Promise.resolve({ reason: 'unknown', message: secret }) });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      return { events, crashes: events.filter((e) => isCrash(e)).length, wire: JSON.stringify(events), secret };
    }, MODULES);
    expect(result.events).toEqual([
      { schema: 1, tier: 'mobile', type: 'device-lost', reason: 'unknown', deliberate: false },
    ]);
    expect(result.crashes).toBe(1);
    expect(result.wire).not.toContain('someone');
    expect(result.wire).not.toContain('psd');
  });

  test('a real GPUValidationError is classified by kind, and an uncaptured one is reported without its message', async ({
    page,
  }, testInfo) => {
    await requireAdapter(page, testInfo);
    const result = await page.evaluate(async (urls) => {
      const { createTelemetry, classifyGpuError } = await import(/* @vite-ignore */ urls.telemetry);
      const adapter = await (navigator as Navigator & { gpu: GPU }).gpu.requestAdapter();
      const device = await adapter!.requestDevice();
      device.pushErrorScope('validation');
      // A buffer with no usage is invalid.
      device.createBuffer({ size: 16, usage: 0 });
      const error = await device.popErrorScope();

      const events: unknown[] = [];
      const telemetry = createTelemetry((event: unknown) => events.push(event), { tier: () => 'desktop' });
      telemetry.watchDevice(device);
      device.dispatchEvent(new GPUUncapturedErrorEvent('uncapturederror', { error: error! }));
      device.destroy();
      await device.lost;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      return {
        constructorName: error?.constructor?.name ?? null,
        kind: classifyGpuError(error),
        message: (error as GPUError | null)?.message ?? '',
        events,
      };
    }, MODULES);

    expect(result.constructorName).toBe('GPUValidationError');
    expect(result.kind).toBe('validation');
    expect(result.message.length).toBeGreaterThan(0);
    expect(result.events).toEqual([
      { schema: 1, tier: 'desktop', type: 'uncaptured-error', errorKind: 'validation' },
      { schema: 1, tier: 'desktop', type: 'device-lost', reason: 'destroyed', deliberate: true },
    ]);
    expect(JSON.stringify(result.events)).not.toContain(result.message);
  });
});
