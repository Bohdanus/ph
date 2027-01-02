import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { INTEGRATION_TEST_TIMEOUT_MS } from './export/helpers';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getUndoButton } from './helpers/history-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';
import { standInSecondPhotoAdmission } from './helpers/second-photo-admission-stand-in';
import type { Layer, LayersRecord, ToolLayerSource } from '../src/contexts/layer-types.ts';

/**
 * PEWORK-581: what putting a parked photo on screen really allocates, against what `activation-admission.ts` reserves for it.
 * Every RGBA8 surface the page creates is counted by its size from the moment its size is set until the page itself sets it to
 * nothing or closes it. A canvas resized in place counts at both sizes while it is resized. That is the page's own account of
 * its surfaces, not the browser's or the GPU's memory.
 */
type OffscreenAllocation = { width: number; height: number; retired: boolean };

type Meter = {
  live: number;
  peak: number;
  log: string[];
  offscreens: OffscreenAllocation[];
  reset: () => void;
};
type Photos = Readonly<{
  active: readonly [number, number];
  parked: readonly [number, number];
  layers?: 'text' | 'shape';
  allCopiesVisible?: boolean;
}>;
type MeterWindow = Window & { __surfaceMeter: Meter };
// The E2E TS project does not compile TSX. Deliberately model only the observation and semantic commands
// this fixture uses; no parked slice or public registry mutation is part of the browser probe.
type LiveFixtureState = Readonly<{
  documentId: string;
  layers: LayersRecord;
  historyIndex: number;
  totalSize: { width: number; height: number };
  documentFrame: { x: number; y: number; width: number; height: number };
}>;
type FixtureEdit = {
  type: 'COMMIT_DOCUMENT_EDIT';
  payload: { updates: { layers: LayersRecord; activeLayerId?: string }; historyItem: unknown };
};
type StoreProbe = [Readonly<{ getCurrentState: () => LiveFixtureState }>, (action: FixtureEdit) => void];
type WorkspaceProbe = Readonly<{
  workspace: Readonly<{
    getSnapshot: () => Readonly<{
      activeId: string | null;
      sessions: readonly Readonly<{ id: string; data: Readonly<{ documentId: string }> }>[];
    }>;
    switchTo: (id: string) => Promise<{ ok: boolean }>;
  }>;
  closePhoto: (id: string, decide: () => Promise<'discard'>) => Promise<{ ok: boolean }>;
  closeActiveWithoutNeighbor: (id: string) => { ok: boolean };
  activateFromShell: (id: string) => Promise<{ ok: boolean }>;
}>;
type FixtureCopy = Readonly<{
  id: string;
  visible: boolean;
  sample?: Readonly<{ x: number; y: number }>;
}>;
type ActivationFixture = Readonly<{
  targetDocumentId: string;
  outgoingSize: { width: number; height: number };
  targetSize: { width: number; height: number };
  shellEstimate: number;
  neighborEstimate: number;
  copies: readonly FixtureCopy[];
}>;

function installSurfaceMeter() {
  const meter: Meter = {
    live: 0,
    peak: 0,
    log: [],
    offscreens: [],
    reset() {
      meter.peak = meter.live;
      meter.log = [];
      meter.offscreens = [];
    },
  };
  (window as unknown as MeterWindow).__surfaceMeter = meter;
  const sizes = new WeakMap<object, number>();
  const offscreens = new WeakMap<object, OffscreenAllocation>();
  const measure = (surface: object, kind: string, bytes: number) => {
    const before = sizes.get(surface) ?? 0;
    if (before === bytes) return;
    // The old backing is still there while the new one is made.
    meter.peak = Math.max(meter.peak, meter.live + bytes);
    meter.live += bytes - before;
    sizes.set(surface, bytes);
    if (bytes > 65536 || before > 65536) meter.log.push(`${kind} ${before}->${bytes} live=${meter.live}`);
  };
  for (const [prototype, kind] of [
    [HTMLCanvasElement.prototype, 'canvas'],
    [OffscreenCanvas.prototype, 'offscreen'],
  ] as const) {
    for (const side of ['width', 'height'] as const) {
      const native = Object.getOwnPropertyDescriptor(prototype, side)!;
      Object.defineProperty(prototype, side, {
        ...native,
        set(this: HTMLCanvasElement | OffscreenCanvas, value: number) {
          native.set!.call(this, value);
          const allocation = offscreens.get(this);
          if (allocation) allocation.retired = this.width === 0 && this.height === 0;
          const testId = 'dataset' in this ? (this.dataset.testid ?? '') : '';
          measure(this, `${kind}[${testId}]`, this.width * this.height * 4);
        },
      });
    }
  }
  window.OffscreenCanvas = new Proxy(OffscreenCanvas, {
    construct(target, args, newTarget) {
      const canvas = Reflect.construct(target, args, newTarget) as OffscreenCanvas;
      const allocation = { width: canvas.width, height: canvas.height, retired: false };
      offscreens.set(canvas, allocation);
      meter.offscreens.push(allocation);
      measure(canvas, 'offscreen', canvas.width * canvas.height * 4);
      return canvas;
    },
  });
  const createBitmap = window.createImageBitmap;
  window.createImageBitmap = async (...args: unknown[]) => {
    const bitmap = await (createBitmap as (...input: unknown[]) => Promise<ImageBitmap>)(...args);
    measure(bitmap, 'bitmap', bitmap.width * bitmap.height * 4);
    return bitmap;
  };
  const close = ImageBitmap.prototype.close;
  ImageBitmap.prototype.close = function () {
    close.call(this);
    measure(this, 'bitmap', 0);
  };
  for (const prototype of [CanvasRenderingContext2D.prototype, OffscreenCanvasRenderingContext2D.prototype]) {
    const read = prototype.getImageData;
    prototype.getImageData = function (this: CanvasRenderingContext2D, ...args: Parameters<typeof read>) {
      const pixels = read.apply(this, args);
      measure(pixels, 'readback', pixels.data.byteLength);
      return pixels;
    } as typeof read;
  }
}

const CASES = [
  { name: 'the same size', active: [1000, 800], parked: [1000, 800] },
  { name: 'larger', active: [500, 400], parked: [1000, 800] },
  { name: 'smaller', active: [1000, 800], parked: [500, 400] },
  { name: 'turned a quarter', active: [400, 1000], parked: [1000, 400] },
  // Opposite shapes, each way: the height is written first on one and the width on the other, and neither passes through
  // a backing larger than the two photos (PEWORK-2226).
  { name: 'from tall to wide', active: [100, 2000], parked: [2000, 100] },
  { name: 'from wide to tall', active: [2000, 100], parked: [100, 2000] },
  { name: 'the same size with a text layer', active: [1000, 800], parked: [1000, 800], layers: 'text' },
  // The layer is made by hand and then repeated, half of the copies hidden.
  { name: 'full of large text layers', active: [1000, 800], parked: [1000, 800], layers: 'text', copies: 8 },
  { name: 'small, full of large text layers', active: [1000, 800], parked: [500, 400], layers: 'text', copies: 8 },
  {
    name: 'full of visible large shape layers',
    active: [1000, 800],
    parked: [1000, 800],
    layers: 'shape',
    copies: 8,
    allCopiesVisible: true,
  },
  {
    name: 'full of mixed visible and hidden large shape layers',
    active: [1000, 800],
    parked: [1000, 800],
    layers: 'shape',
    copies: 8,
  },
] as const;

for (const ratio of [1, 2]) {
  test.describe(`at ${ratio}x`, () => {
    test.use({ deviceScaleFactor: ratio });
    for (const photos of CASES) {
      for (const way of ['switch', 'neighbor', 'shell'] as const) {
        test(`${way}: showing a photo that is ${photos.name} stays within its estimate`, async ({ page }, testInfo) => {
          test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
          const fixture = await openPhotos(page, testInfo, photos, ratio, 'copies' in photos ? photos.copies : 0);
          const result = await measureActivation(page, way, ratio, fixture);
          await testInfo.attach('surfaces.json', {
            body: JSON.stringify(result, null, 2),
            contentType: 'application/json',
          });

          expect(result.outcome).toMatchObject({ ok: true });
          expect(result.allocated, result.log.join('\n')).toBeLessThanOrEqual(result.estimate);
          if ('layers' in photos && photos.layers === 'shape') {
            // Only visible copies need a full backing for the photo. The layer list may use a smaller thumbnail.
            const retiredFullSize = result.offscreens.filter(
              ({ width, height, retired }) =>
                retired && width === fixture.targetSize.width * ratio && height === fixture.targetSize.height * ratio
            );
            const visibleCount = fixture.copies.filter(({ visible }) => visible).length;
            expect(retiredFullSize.length, result.log.join('\n')).toBeGreaterThanOrEqual(visibleCount);
            expect(result.shapePixels).toEqual(
              fixture.copies.map(({ visible }) => (visible ? [20, 184, 90, 255] : [51, 102, 204, 255]))
            );
          } else if ('copies' in photos) {
            // Each visible text layer is redrawn at the photo's size. A hidden one needs no such raster: its layer list
            // thumbnail is drawn at the size it is shown (PEWORK-2225).
            const fullSize = result.offscreens.filter(
              ({ width, height }) =>
                width === fixture.targetSize.width * ratio && height === fixture.targetSize.height * ratio
            );
            const visibleCount = fixture.copies.filter(({ visible }) => visible).length;
            expect(fullSize.length, result.log.join('\n')).toBeGreaterThanOrEqual(visibleCount);
          }
          // The staging canvas and its copy at least: a meter that saw nothing would pass the line above.
          expect(result.allocated).toBeGreaterThan(result.shown);
        });
      }
    }
  });
}

/** The photo that is activated is B, opened first and parked; A is active on top of it. */
async function openPhotos(
  page: Page,
  testInfo: TestInfo,
  { active: a, parked: b, ...photo }: Photos,
  pixelRatio: number,
  copyCount: number
): Promise<ActivationFixture> {
  await page.addInitScript(installSurfaceMeter);
  await standInSecondPhotoAdmission(page, ADMISSION);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeAttached({ timeout: 60_000 });
  await page.evaluate(async () => {
    const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const [{ setExportMemoryPolicy }, { WorkspaceMemoryLedger }] = await Promise.all([
      import(at('/src/contexts/export-memory-gate.ts')),
      import(at('/src/engine/memory/architecture-workspace-memory-ledger.ts')),
    ]);
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(2 ** 31),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
  });
  const dir = testInfo.outputPath(`${a.join('x')}-${b.join('x')}`);
  await mkdir(dir, { recursive: true });
  const file = async (label: string, [width, height]: readonly [number, number], color: string) => {
    const target = path.join(dir, `${label}.png`);
    await sharp({ create: { width, height, channels: 4, background: color } })
      .png()
      .toFile(target);
    return target;
  };
  const first = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await first).setFiles(await file('b', b, '#3366cc'));
  await expect(page.getByTestId('header-file-menu-button')).toBeVisible();
  await expect.poll(() => cornerPixel(page)).toEqual([51, 102, 204, 255]);
  if (photo.layers === 'shape') {
    await openToolFlyout(page, 'shape');
    await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.1);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.9, { steps: 5 });
    await page.mouse.up();
    await expect(getUndoButton(page)).toBeEnabled();
  }
  if (photo.layers === 'text') {
    await clickToolButton(page, 'text');
    const commit = page.getByRole('button', { name: 'Commit', exact: true });
    // The canvas may still be moving into place under the photo that was just opened, and a drag then opens no draft or loses it.
    await expect(async () => {
      const box = (await getWorkspaceCanvas(page).boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.35);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.6, { steps: 5 });
      await page.mouse.up();
      await commit.click({ timeout: 2000 });
      await expect(getUndoButton(page)).toBeEnabled({ timeout: 2000 });
    }).toPass({ timeout: 30_000 });
  }
  // Construct the fixture while B is live. Each copy is a real accepted layer/history edit; no parked slice
  // is exposed or rewritten. Calculate the estimate from that accepted B and the known next-photo geometry,
  // and transport only numeric values/IDs across the park boundary.
  const fixture = await page.evaluate(
    async ({ count, nextSize, ratio, allVisible }): Promise<ActivationFixture> => {
      const root = document.getElementById('root')!;
      const key = Object.keys(root).find((name) => name.startsWith('__reactContainer$'))!;
      type Fiber = { memoizedProps?: { value?: unknown }; child: Fiber | null; sibling: Fiber | null };
      const findStore = (fiber: Fiber | null): StoreProbe | null => {
        for (let node = fiber; node; node = node.sibling) {
          const value = node.memoizedProps?.value as StoreProbe | undefined;
          if (Array.isArray(value) && typeof value[0]?.getCurrentState === 'function' && typeof value[1] === 'function')
            return value;
          const inner = findStore(node.child);
          if (inner) return inner;
        }
        return null;
      };
      const store = findStore((root as unknown as Record<string, Fiber>)[key]!);
      if (!store) throw new Error('test fixture could not locate the live Store');
      const [live, dispatch] = store;
      const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
      const [
        { deriveLayerNameAndOrder, insertLayerRecordAfter },
        { createHistoryItem },
        { NEW_LAYER_ACTION, HIDE_LAYER_ACTION },
        { shellActivationBytes, neighborActivationBytes },
      ] = await Promise.all([
        import(at('/src/contexts/layer-utils.ts')),
        import(at('/src/contexts/history-utils.ts')),
        import(at('/src/util/constants.ts')),
        import(at('/src/contexts/activation-admission.ts')),
      ]);
      const before = live.getCurrentState();
      const drawn = Object.values(before.layers).find((layer) => layer.source?.kind === 'tool');
      const copies: FixtureCopy[] = [];
      for (let copy = 0; copy < count; copy++) {
        if (drawn?.source?.kind !== 'tool') throw new Error('test fixture expected an accepted shape or text layer');
        const current = live.getCurrentState();
        if (current.documentId !== before.documentId)
          throw new Error('fixture target changed during layer construction');
        const id = 'activation-fixture-copy-' + copy;
        const pos = { x: 0, y: 0, ...current.totalSize };
        // Each shape puts an opaque fill in its own probe cell, above the hand-drawn rectangle.
        const sample = drawn.source.args.toolName === 'shape' ? { x: 36 + copy * 40, y: 32 } : undefined;
        const visible = allVisible || copy % 2 === 0;
        const source = {
          ...drawn.source,
          pos,
          args: sample
            ? {
                ...drawn.source.args,
                alpha: 1,
                color: '#14b85a',
                backgroundColor: '#14b85a',
                hasFill: true,
                figure: 'rectangle',
                lineWidth: 1,
                cornerRadius: 0,
                toolMode: 'shape',
                start: { x: sample.x - 12, y: sample.y - 12 },
                end: { x: sample.x + 12, y: sample.y + 12 },
              }
            : { ...drawn.source.args, text: id },
        } as ToolLayerSource;
        // Source-only fixture, not a copied cached bitmap or tmpCanvas. That would make the activation
        // measurement reuse an already materialized surface, defeating the original cold-redraw control.
        const layer: Layer = {
          ...drawn,
          ...deriveLayerNameAndOrder(current.layers, source),
          id,
          pos,
          source,
          operations: [],
          bitmap: null,
          tmpCanvas: null,
          presentationBounds: null,
          visible: true,
          isBedrock: false,
        };
        dispatch({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { layers: insertLayerRecordAfter(current.layers, layer), activeLayerId: id },
            historyItem: createHistoryItem({ actionName: NEW_LAYER_ACTION, layerId: id, layerSource: source }),
          },
        });
        const added = live.getCurrentState();
        if (!added.layers[id] || added.historyIndex !== current.historyIndex + 1)
          throw new Error('fixture layer Add was not accepted: ' + id);
        if (!visible) {
          dispatch({
            type: 'COMMIT_DOCUMENT_EDIT',
            payload: {
              updates: { layers: { ...added.layers, [id]: { ...added.layers[id]!, visible: false } } },
              historyItem: createHistoryItem({ actionName: HIDE_LAYER_ACTION, layerId: id, args: { visible: false } }),
            },
          });
          if (
            live.getCurrentState().layers[id]?.visible !== false ||
            live.getCurrentState().historyIndex !== added.historyIndex + 1
          )
            throw new Error('fixture layer Hide was not accepted: ' + id);
        }
        copies.push({ id, visible, sample });
      }
      const target = live.getCurrentState();
      for (const { id, visible } of copies) {
        const layer = target.layers[id];
        if (
          !layer ||
          layer.pos.width !== target.totalSize.width ||
          layer.pos.height !== target.totalSize.height ||
          layer.visible !== visible ||
          layer.source?.kind !== 'tool' ||
          layer.bitmap !== null ||
          layer.tmpCanvas !== null
        )
          throw new Error('fixture did not retain the intended distinct full-frame tool layer: ' + id);
      }
      const outgoingSize = { width: nextSize[0], height: nextSize[1] };
      const outgoing = { totalSize: outgoingSize, documentFrame: { x: 0, y: 0, ...outgoingSize } };
      return {
        targetDocumentId: target.documentId,
        outgoingSize,
        targetSize: { ...target.totalSize },
        shellEstimate: shellActivationBytes(target, ratio) as number,
        neighborEstimate: neighborActivationBytes(outgoing, target, ratio) as number,
        copies,
      };
    },
    { count: copyCount, nextSize: a, ratio: pixelRatio, allVisible: photo.allCopiesVisible ?? false }
  );
  const second = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-add-photo-button').click();
  await (await second).setFiles(await file('a', a, '#cc6633'));
  await expect(page.getByRole('tab')).toHaveCount(2);
  await expect.poll(() => cornerPixel(page)).toEqual([204, 102, 51, 255]);
  return fixture;
}

/** The photos are one flat colour each, so a corner tells which one is drawn, whatever lies in the middle. */
const cornerPixel = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((canvas) =>
    Array.from((canvas as HTMLCanvasElement).getContext('2d')!.getImageData(2, 2, 1, 1).data)
  );

// Test-only analytic profile: the outgoing A hold is zero bytes, so this does not qualify total A+B residency.
const ADMISSION = `
import { admitPngOpen } from '/src/engine/memory/open-admission.ts';
import { getWorkspaceLedger, openRefusalMessage } from '/src/contexts/open-admission-gate.ts';
import { PNG_HEADER_BYTES } from '/src/engine/memory/png-open-preflight.ts';
export const hasSecondPhotoOpenAdmission = () => getWorkspaceLedger() !== null;
export const isSecondPhotoOpenFeatureEnabled = () => true;
// This spec drives Add Photo only; File > New beside a photo has its own journeys in two-photo-real-journeys.
export function reserveBlankPhoto() {
  return { ok: false, reason: 'unqualified', message: 'This stand-in admits no new blank image.' };
}
export const newPhotoSubmitRefusal = () => 'This stand-in admits no new blank image.';

export async function reserveSecondPhotoOpen(file, outgoingPhoto) {
  const ledger = getWorkspaceLedger();
  if (!ledger) return { ok: false, reason: 'unqualified', message: 'The test workspace ledger is unavailable.' };
  const header = new Uint8Array(await file.slice(0, PNG_HEADER_BYTES).arrayBuffer());
  const result = admitPngOpen(header, ledger, { peakExtraBytes: 0 });
  if (!result.ok) return { ...result, message: openRefusalMessage(result, file.name) };
  let outgoingState = 'open';
  const outgoing = {
    bytes: { photo: 0, workspace: 0 },
    commit(secondDocumentId) {
      if (
        outgoingState !== 'open' ||
        result.pending.state !== 'materialized' ||
        secondDocumentId === outgoingPhoto?.documentId
      ) return false;
      outgoingState = 'committed';
      return true;
    },
    drain() {
      return { ok: true };
    },
    rollback() {
      if (outgoingState !== 'open' || result.pending.state === 'pending') return false;
      outgoingState = 'rolled-back';
      return true;
    },
  };
  return { ...result, outgoing, isCurrent: () => getWorkspaceLedger() === ledger };
}
`;

/**
 * `allocated` is the peak over what was held before, plus the display canvases on screen then, which the estimate counts because
 * nothing else does. `shown` is those canvases alone, or for the shell the photo's own four.
 */
async function measureActivation(
  page: Page,
  way: 'switch' | 'neighbor' | 'shell',
  pixelRatio: number,
  activationFixture: ActivationFixture
) {
  return page.evaluate(
    async ({ how, ratio, fixture }) => {
      // No control for the shell exists yet, so the workspace is taken from the React tree that owns it.
      const root = document.getElementById('root')!;
      const key = Object.keys(root).find((name) => name.startsWith('__reactContainer$'))!;
      type Fiber = { memoizedProps?: { value?: unknown }; child: Fiber | null; sibling: Fiber | null };
      const find = <T>(fiber: Fiber | null, matches: (value: unknown) => value is T): T | null => {
        for (let node = fiber; node; node = node.sibling) {
          const value = node.memoizedProps?.value;
          if (matches(value)) return value;
          const inner = find(node.child, matches);
          if (inner) return inner;
        }
        return null;
      };
      const tree = () => (root as unknown as Record<string, Fiber>)[key]!;
      const workspace = find(
        tree(),
        (value): value is WorkspaceProbe => !!value && typeof value === 'object' && 'activateFromShell' in value
      );
      if (!workspace) throw new Error('test fixture could not locate the Workspace facade');
      const meter = (window as unknown as MeterWindow).__surfaceMeter;
      const settle = () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 700);
        });
      const sizeOf = (canvas: HTMLCanvasElement) => canvas.width * canvas.height * 4;
      const display = () =>
        [...document.querySelectorAll<HTMLCanvasElement>('[data-testid="canvas-gesture-root"] canvas')]
          .map(sizeOf)
          .reduce((sum, bytes) => sum + bytes, 0);
      const { activeId, sessions } = workspace.workspace.getSnapshot();
      const target = sessions.find(
        (session) => session.id !== activeId && session.data.documentId === fixture.targetDocumentId
      );
      if (!target || !activeId) throw new Error('fixture target did not park under the same identity');
      const parked = target.id;
      const main = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]')!;
      if (main.width / ratio !== fixture.outgoingSize.width || main.height / ratio !== fixture.outgoingSize.height)
        throw new Error('actual outgoing backing differs from the estimate input');
      let outcome: { ok: boolean };
      let before: number;
      let onScreen: number;
      if (how === 'shell') {
        workspace.closeActiveWithoutNeighbor(activeId!);
        await settle();
        onScreen = display();
        before = meter.live;
        meter.reset();
        outcome = await workspace.activateFromShell(parked);
      } else {
        onScreen = display();
        before = meter.live;
        meter.reset();
        outcome =
          how === 'switch'
            ? await workspace.workspace.switchTo(parked)
            : await workspace.closePhoto(activeId!, async () => 'discard');
      }
      await settle();
      if (outcome.ok) {
        if (workspace.workspace.getSnapshot().activeId !== parked)
          throw new Error('activation accepted a different session');
        const store = find(
          tree(),
          (value): value is StoreProbe =>
            Array.isArray(value) && typeof value[0]?.getCurrentState === 'function' && typeof value[1] === 'function'
        );
        const activated = store?.[0].getCurrentState();
        if (!activated || activated.documentId !== fixture.targetDocumentId)
          throw new Error('activation did not publish the matching Store document');
        const { shellActivationBytes, neighborActivationBytes } = await import(
          new URL('/src/contexts/activation-admission.ts', window.location.origin).href
        );
        const outgoing = { totalSize: fixture.outgoingSize, documentFrame: { x: 0, y: 0, ...fixture.outgoingSize } };
        if (
          shellActivationBytes(activated, ratio) !== fixture.shellEstimate ||
          neighborActivationBytes(outgoing, activated, ratio) !== fixture.neighborEstimate
        )
          throw new Error('fixture estimate inputs drifted between live capture and reactivation');
        for (const { id, visible } of fixture.copies) {
          const layer = activated.layers[id];
          if (
            !layer ||
            layer.pos.width !== fixture.targetSize.width ||
            layer.pos.height !== fixture.targetSize.height ||
            layer.visible !== visible ||
            layer.source?.kind !== 'tool' ||
            layer.bitmap !== null ||
            layer.tmpCanvas !== null
          )
            throw new Error('activation lost or changed its accepted fixture layer: ' + id);
        }
      }
      // Snapshot the meter before the test's own pixel readback.
      const allocated = meter.peak - before + onScreen;
      const log = [...meter.log];
      const offscreens = [...meter.offscreens];
      const shapePixels: number[][] = [];
      if (outcome.ok && fixture.copies.some(({ sample }) => sample)) {
        const shownCanvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]');
        if (
          !shownCanvas ||
          shownCanvas.width !== fixture.targetSize.width * ratio ||
          shownCanvas.height !== fixture.targetSize.height * ratio
        ) {
          throw new Error('activated canvas backing differs from the shape fixture');
        }
        const context = shownCanvas.getContext('2d')!;
        for (const { sample } of fixture.copies) {
          if (sample) shapePixels.push(Array.from(context.getImageData(sample.x * ratio, sample.y * ratio, 1, 1).data));
        }
      }
      return {
        outcome,
        estimate: how === 'shell' ? fixture.shellEstimate : fixture.neighborEstimate,
        allocated,
        shown: how === 'shell' ? display() : onScreen,
        log,
        offscreens,
        shapePixels,
      };
    },
    { how: way, ratio: pixelRatio, fixture: activationFixture }
  );
}
