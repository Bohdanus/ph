import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';
import { drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { assertFirstAcceptedReplayExact, assertOnlyRoundStrokeChanged } from './helpers/first-stroke-replay-oracle';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

/** Test-only, default-off second-PNG route: this does not qualify production memory or decoder peaks. */
const CROP = 480;
const LEDGER_BUDGET_BYTES = 64 * 1024 * 1024;
const PHOTO_BYTES = CROP * CROP * 4;
const PNG_EXPORT: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };
const SOURCE_PHOTO = {
  file: 'fixtures/landscape-photo.jpg',
  sha256: 'b22b6cdeb8425f0c2f2f19b54e521361638c6a0093c9ee7948f3cc165cae7ca4',
};
const STROKE_CORE_DISTANCE = 40;
const PEN_WIDTH = 10;

type Stroke = Readonly<{
  name: 'A' | 'B';
  hex: string;
  rgba: readonly [number, number, number, number];
  fromX: number;
  toX: number;
  y: number;
}>;

const STROKE_A: Stroke = { name: 'A', hex: '#ff0000', rgba: [255, 0, 0, 255], fromX: 60, toX: 420, y: 120 };
const STROKE_B: Stroke = { name: 'B', hex: '#00ff00', rgba: [0, 255, 0, 255], fromX: 60, toX: 420, y: 360 };

type HistorySnapshot = Readonly<{ ids: readonly string[]; cursorId: string | null; cursorIndex: number }>;
type SettledPresentation = Readonly<{
  source: 'legacy' | 'durable';
  cursor: number;
  sessionId: string;
  documentId: string;
  committedPaintSequence: number;
  durableDocumentId: string | null;
}>;
type AcceptedStroke = Readonly<{
  pixels: Buffer;
  historyIds: readonly string[];
  cursorId: string;
  presentation: SettledPresentation;
}>;

const photoTabs = (page: Page) => page.getByRole('tablist', { name: 'Open photos' }).getByRole('tab');
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function rgbaOf(encoded: Buffer): Promise<Buffer> {
  return sharp(encoded).ensureAlpha().raw().toBuffer();
}

async function writePhotographs(testInfo: TestInfo): Promise<{
  paths: readonly [string, string];
  pixels: readonly [Buffer, Buffer];
  encoded: readonly [Buffer, Buffer];
}> {
  const sourcePath = path.join(testInfo.config.rootDir, SOURCE_PHOTO.file);
  const source = await readFile(sourcePath);
  expect(sha256(source), 'the pinned CC0 source photograph').toBe(SOURCE_PHOTO.sha256);

  const paths = [testInfo.outputPath('a', 'photo.png'), testInfo.outputPath('b', 'photo.png')] as const;
  const encoded = await Promise.all(
    paths.map(async (filePath, index) => {
      await mkdir(path.dirname(filePath), { recursive: true });
      await sharp(source)
        .extract({ left: index * CROP, top: 80, width: CROP, height: CROP })
        .toColourspace('srgb')
        .png()
        .toFile(filePath);
      return readFile(filePath);
    })
  );
  const pixels = await Promise.all(encoded.map(rgbaOf));
  expect(pixels[0]!.equals(pixels[1]!), 'the two pinned photo crops are distinct').toBe(false);
  return { paths, pixels: [pixels[0]!, pixels[1]!] as const, encoded: [encoded[0]!, encoded[1]!] as const };
}

async function installWorkspaceLedger(page: Page): Promise<void> {
  await page.evaluate(async (budgetBytes) => {
    const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
    const { setExportMemoryPolicy } = await load('/src/contexts/export-memory-gate.ts');
    const { WorkspaceMemoryLedger } = await load('/src/engine/memory/architecture-workspace-memory-ledger.ts');
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(budgetBytes),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
  }, LEDGER_BUDGET_BYTES);
}

async function installTestOnlyProfile(page: Page): Promise<void> {
  const installed = await page.evaluate(async (axis) => {
    const { installTestOnlySecondPhotoProfile } = await import(
      new URL('/src/contexts/second-photo-open-admission.ts', window.location.origin).href
    );
    return installTestOnlySecondPhotoProfile({
      kind: 'test-only',
      maxWidth: axis,
      maxHeight: axis,
      maxEncodedBytes: 1024 * 1024,
    });
  }, CROP);
  expect(installed, 'the development build installs only its bounded test-only profile').toBe(true);
}

async function holdFirstPhotoCharge(page: Page): Promise<() => Promise<void>> {
  const handle = await page.evaluateHandle(async (bytes) => {
    const { getWorkspaceLedger } = await import(
      new URL('/src/contexts/open-admission-gate.ts', window.location.origin).href
    );
    const ledger = getWorkspaceLedger();
    if (!ledger) throw new Error('The test workspace ledger is not installed');
    const held = ledger.tryReserve(bytes);
    if (!held.ok) throw new Error('The test ledger could not reserve photo A');
    return held.reservation as { fail(): void };
  }, PHOTO_BYTES);
  return () => handle.evaluate((reservation) => reservation.fail());
}

async function openFile(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(filePath);
}

async function addSecondPhoto(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-add-photo-button').click();
  await (await chooser).setFiles(filePath);
  await expect(photoTabs(page)).toHaveCount(2);
  await expect(photoTabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
}

async function selectPhoto(page: Page, index: number, expectedId: string): Promise<void> {
  await photoTabs(page).nth(index).click();
  await expect(photoTabs(page).nth(index)).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(() => activePhotoId(page), { message: `photo ${index + 1} is the active document session` })
    .toBe(expectedId);
}

async function activePhotoId(page: Page): Promise<string | null> {
  const selected = page.locator('[data-testid="photo-carousel"] [role="tab"][aria-selected="true"]');
  if ((await selected.count()) !== 1) return null;
  return selected.getAttribute('data-photo-id');
}

async function historySnapshot(page: Page): Promise<HistorySnapshot> {
  const rows = historyRows(page);
  const ids = await rows.evaluateAll((elements) =>
    elements.map((element) => (element as HTMLElement).dataset.historyId ?? '')
  );
  const currentRows = page.locator('li[data-history-id][aria-current="step"]');
  if ((await currentRows.count()) > 1) return { ids, cursorId: null, cursorIndex: -2 };
  const cursorId = await currentRows.getAttribute('data-history-id');
  const foundIndex = cursorId === null ? -1 : ids.indexOf(cursorId);
  return { ids, cursorId, cursorIndex: cursorId === null ? -1 : foundIndex >= 0 ? foundIndex : -2 };
}

type SettledCanvasFrame = Readonly<{
  pngDataUrl: string;
  source: 'legacy' | 'durable';
  cursor: number;
  documentId: string;
  committedPaintSequence: number;
  durablePublication: string;
}>;
type SettledCanvasAttempt = Readonly<{ frame: SettledCanvasFrame | null; reason: string }>;

async function settledCanvasFrame(page: Page, expectedCursor: number): Promise<SettledCanvasAttempt> {
  return page.evaluate(async (cursor) => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]');
    const strip = document.querySelector<HTMLElement>('[data-testid="dev-status-strip"]');
    if (!canvas || !strip) return { frame: null, reason: 'canvas or Store status strip is unavailable' };
    const readState = () => ({
      paintDocumentId: canvas.getAttribute('data-presentation-paint-document-id'),
      paintSequenceValue: canvas.getAttribute('data-presentation-paint-sequence'),
      previewLayerCountValue: canvas.getAttribute('data-presentation-preview-layer-count'),
      source: canvas.getAttribute('data-presentation-paint-source'),
      cursorValue: canvas.getAttribute('data-presentation-paint-cursor'),
      documentId: strip.getAttribute('data-document-id'),
      status: strip.getAttribute('data-presentation-status'),
      durablePublication: strip.getAttribute('data-durable-publication') ?? '',
    });
    const before = readState();
    if (before.previewLayerCountValue !== '0') {
      return {
        frame: null,
        reason:
          `canvas render is not marked preview-free (preview layers=${String(before.previewLayerCountValue)}, ` +
          `source=${String(before.source)}, ` +
          `cursor=${String(before.cursorValue)}, document=${String(before.documentId)}, ` +
          `status=${String(before.status)}, size=${canvas.width}x${canvas.height})`,
      };
    }
    const paintSequence = Number(before.paintSequenceValue);
    if (!before.paintDocumentId || !Number.isSafeInteger(paintSequence) || paintSequence <= 0) {
      return { frame: null, reason: 'canvas has no committed-paint identity/sequence' };
    }
    if (!before.documentId) return { frame: null, reason: 'live Store document id is unavailable' };
    if (before.paintDocumentId !== before.documentId) {
      return {
        frame: null,
        reason: `canvas paint belongs to ${before.paintDocumentId}, live Store document is ${before.documentId}`,
      };
    }
    if (before.source !== 'legacy' && before.source !== 'durable') {
      return { frame: null, reason: `canvas paint source is ${String(before.source)}` };
    }
    if (before.cursorValue !== String(cursor)) {
      return {
        frame: null,
        reason: `canvas paint cursor ${String(before.cursorValue)} differs from History cursor ${cursor}`,
      };
    }
    if (before.source === 'durable' && before.status !== 'durable') {
      return { frame: null, reason: `durable canvas has Store status ${String(before.status)}` };
    }
    if (before.source === 'legacy' && before.status !== 'legacy-fallback' && before.status !== 'unpublished') {
      return { frame: null, reason: `legacy canvas has Store status ${String(before.status)}` };
    }
    const first = canvas.toDataURL('image/png');
    for (let frame = 0; frame < 2; frame += 1) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      if (
        !canvas.isConnected ||
        !strip.isConnected ||
        document.querySelector('[data-testid="workspace-canvas"]') !== canvas ||
        document.querySelector('[data-testid="dev-status-strip"]') !== strip
      ) {
        return { frame: null, reason: 'display canvas or Store status strip was replaced while sampling' };
      }
      if (canvas.toDataURL('image/png') !== first)
        return { frame: null, reason: 'canvas pixels changed during two animation frames' };
    }
    const after = readState();
    if (
      after.paintDocumentId !== before.paintDocumentId ||
      after.paintSequenceValue !== before.paintSequenceValue ||
      after.previewLayerCountValue !== before.previewLayerCountValue ||
      after.source !== before.source ||
      after.cursorValue !== before.cursorValue ||
      after.documentId !== before.documentId ||
      after.status !== before.status ||
      after.durablePublication !== before.durablePublication
    ) {
      return {
        frame: null,
        reason: 'committed canvas identity, paint sequence, or presentation changed while sampling',
      };
    }
    return {
      frame: {
        pngDataUrl: first,
        source: before.source,
        cursor,
        documentId: before.documentId,
        committedPaintSequence: paintSequence,
        durablePublication: before.durablePublication,
      },
      reason: '',
    };
  }, expectedCursor);
}

async function captureSettledRgba(
  page: Page,
  expectedSessionId: string,
  expectedHistory: HistorySnapshot
): Promise<{
  pixels: Buffer;
  presentation: SettledPresentation;
}> {
  const capture: { value: { pixels: Buffer; presentation: SettledPresentation } | null } = { value: null };
  const diagnostic = { value: 'settlement was not checked' };
  try {
    await expect
      .poll(
        async () => {
          const before = await historySnapshot(page);
          if (
            (await activePhotoId(page)) !== expectedSessionId ||
            before.cursorId !== expectedHistory.cursorId ||
            before.cursorIndex !== expectedHistory.cursorIndex ||
            before.ids.length !== expectedHistory.ids.length ||
            before.ids.some((id, index) => id !== expectedHistory.ids[index])
          )
            return false;
          const settled = await settledCanvasFrame(page, before.cursorIndex);
          if (!settled.frame) {
            diagnostic.value = settled.reason;
            return false;
          }
          const after = await historySnapshot(page);
          if (
            (await activePhotoId(page)) !== expectedSessionId ||
            before.cursorId !== after.cursorId ||
            before.ids.length !== after.ids.length ||
            before.ids.some((id, index) => id !== after.ids[index])
          ) {
            diagnostic.value = 'photo session or History changed while sampling';
            return false;
          }
          const publication = settled.frame.durablePublication;
          let durableDocumentId: string | null = null;
          if (settled.frame.source === 'durable') {
            const match = publication.match(/^([^@]+)@rev\d+\.branch\d+\.history(-?\d+)\.durable\d+$/);
            if (!match || Number(match[2]) !== before.cursorIndex || match[1] !== settled.frame.documentId) {
              diagnostic.value = `durable publication identity/cursor is invalid: ${publication}`;
              return false;
            }
            durableDocumentId = match[1]!;
          }
          const pixels = await rgbaOf(
            Buffer.from(settled.frame.pngDataUrl.slice(settled.frame.pngDataUrl.indexOf(',') + 1), 'base64')
          );
          capture.value = {
            pixels,
            presentation: {
              source: settled.frame.source,
              cursor: settled.frame.cursor,
              sessionId: expectedSessionId,
              documentId: settled.frame.documentId,
              committedPaintSequence: settled.frame.committedPaintSequence,
              durableDocumentId,
            },
          };
          return true;
        },
        { message: 'the active photo History cursor has a settled durable or legacy canvas presentation' }
      )
      .toBe(true);
  } catch (error) {
    throw new Error(
      `the active photo History cursor did not settle: ${diagnostic.value}; ` +
        `expected session=${expectedSessionId} historyEntries=${expectedHistory.ids.length} ` +
        `cursor=${expectedHistory.cursorIndex} cursorId=${expectedHistory.cursorId ?? 'before-first'}`,
      { cause: error }
    );
  }
  const captured = capture.value;
  if (!captured) throw new Error('The settled canvas poll succeeded without a raster');
  return captured;
}

function expectPhotographStroked(raster: Buffer, file: Buffer, stroke: Stroke): void {
  for (const x of [stroke.fromX + 20, (stroke.fromX + stroke.toX) / 2, stroke.toX - 20]) {
    const offset = (stroke.y * CROP + x) * 4;
    const maxDelta = Math.max(...stroke.rgba.map((channel, index) => Math.abs(raster[offset + index]! - channel)));
    expect(maxDelta, `${stroke.name}'s brush core at (${x}, ${stroke.y})`).toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
  }
  expect(() =>
    assertOnlyRoundStrokeChanged(
      file,
      raster,
      {
        width: CROP,
        height: CROP,
        fromX: stroke.fromX,
        fromY: stroke.y,
        toX: stroke.toX,
        toY: stroke.y,
        lineWidth: PEN_WIDTH,
      },
      `${stroke.name} footprint`
    )
  ).not.toThrow();
}

function assertIntentionalFirstPaintMismatchIsRejected(firstPaint: Buffer, replayed: Buffer, stroke: Stroke): void {
  const wrongFirstPaint = Buffer.from(firstPaint);
  for (const x of [stroke.fromX + 20, (stroke.fromX + stroke.toX) / 2, stroke.toX - 20]) {
    const red = (stroke.y * CROP + x) * 4;
    wrongFirstPaint[red] = firstPaint[red]! ^ 0xff;
  }
  expect(() =>
    assertFirstAcceptedReplayExact(wrongFirstPaint, replayed, `${stroke.name} negative-control first paint`)
  ).toThrow(/pixel/);
}

async function drawStroke(page: Page, stroke: Stroke): Promise<void> {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, stroke.hex, true);
  await page.locator('#pen-type').selectOption('pen');
  const size = page.locator('#size-slider');
  await size.fill(String(PEN_WIDTH));
  await expect(size).toHaveValue(String(PEN_WIDTH));
  const opacity = page.locator('#alpha-slider');
  await opacity.fill('1');
  await expect(opacity).toHaveValue('1');
  const canvas = getWorkspaceCanvas(page);
  const box = await canvas.boundingBox();
  if (!box) throw new Error(`The active ${stroke.name} photo has no canvas bounding box`);
  await drawLineFromDocument(
    page,
    box,
    stroke.fromX,
    stroke.y,
    stroke.toX,
    stroke.y,
    { steps: 12 },
    {
      width: CROP,
      height: CROP,
    }
  );
}

async function acceptAndReplayFirstStroke(
  page: Page,
  file: Buffer,
  stroke: Stroke,
  sessionId: string
): Promise<AcceptedStroke> {
  const before = await historySnapshot(page);
  expect(before.cursorIndex, `${stroke.name} starts at a valid History state`).toBeGreaterThanOrEqual(-1);
  await drawStroke(page, stroke);
  // Leaving the canvas and switching tools settles any brush preview; only committed paint may be sampled below.
  await page.mouse.move(0, 0);
  await clickToolButton(page, 'reposition');

  const acceptedState: {
    value: { history: HistorySnapshot; sample: { pixels: Buffer; presentation: SettledPresentation } } | null;
  } = { value: null };
  await expect
    .poll(
      async () => {
        const history = await historySnapshot(page);
        if (
          (await activePhotoId(page)) !== sessionId ||
          history.ids.length !== before.ids.length + 1 ||
          history.ids.slice(0, before.ids.length).some((id, index) => id !== before.ids[index]) ||
          history.cursorId !== history.ids.at(-1) ||
          history.cursorIndex !== history.ids.length - 1 ||
          history.cursorId === before.cursorId
        )
          return null;
        const sample = await captureSettledRgba(page, sessionId, history);
        if (!sample) return null;
        expect(sample.presentation.cursor).toBe(history.cursorIndex);
        acceptedState.value = { history, sample };
        return true;
      },
      { message: `${stroke.name} first live stroke is accepted at its own current History cursor` }
    )
    .toBe(true);
  const accepted = acceptedState.value;
  if (!accepted) throw new Error(`${stroke.name} first accepted stroke did not publish a settled presentation`);

  const firstPixels = accepted.sample.pixels;
  expectPhotographStroked(firstPixels, file, stroke);

  for (const replayNumber of [1, 2]) {
    await getUndoButton(page).click();
    const undone = await captureSettledRgba(page, sessionId, {
      ids: accepted.history.ids,
      cursorId: before.cursorId,
      cursorIndex: before.cursorIndex,
    });
    assertFirstAcceptedReplayExact(
      file,
      undone.pixels,
      `${stroke.name} Undo ${replayNumber} returns to its source PNG`
    );

    await getRedoButton(page).click();
    const redone = await captureSettledRgba(page, sessionId, accepted.history);
    assertFirstAcceptedReplayExact(
      firstPixels,
      redone.pixels,
      `${stroke.name} Redo ${replayNumber} matches first accepted pixels`
    );
    if (replayNumber === 1) {
      // Alter only a copied first-paint sample, then compare it to the real settled Redo. Runtime state stays untouched.
      assertIntentionalFirstPaintMismatchIsRejected(firstPixels, redone.pixels, stroke);
    }
  }

  return {
    pixels: firstPixels,
    historyIds: accepted.history.ids,
    cursorId: accepted.history.cursorId!,
    presentation: accepted.sample.presentation,
  };
}

async function downloadPng(page: Page, testInfo: TestInfo, name: string): Promise<Buffer> {
  await openSaveDialog(page);
  await fillSaveDialog(page, name, PNG_EXPORT.label);
  const download = await submitSaveDialogForDownload(page, PNG_EXPORT);
  expect(download.suggestedFilename()).toBe(`${name}.png`);
  const savedPath = testInfo.outputPath(`${name}.png`);
  await download.saveAs(savedPath);
  const encoded = await readFile(savedPath);
  expect(encoded.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(await sharp(encoded).metadata()).toMatchObject({ width: CROP, height: CROP });
  return rgbaOf(encoded);
}

test.describe('first accepted brush pixels across two photo History replays', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });
  test.use({ viewport: { width: 1440, height: 900 } });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await installWorkspaceLedger(page);
    await installTestOnlyProfile(page);
  });

  test('each first accepted live stroke equals every Undo/Redo, switch-back, and UI PNG export', async ({
    page,
  }, testInfo) => {
    const fixture = await writePhotographs(testInfo);
    await openFile(page, fixture.paths[0]);
    await expect
      .poll(() =>
        getWorkspaceCanvas(page).evaluate((canvas) => ({
          width: (canvas as HTMLCanvasElement).width,
          height: (canvas as HTMLCanvasElement).height,
        }))
      )
      .toEqual({ width: CROP, height: CROP });
    await expect
      .poll(
        async () => {
          const dataUrl = await getWorkspaceCanvas(page).evaluate((canvas) =>
            (canvas as HTMLCanvasElement).toDataURL('image/png')
          );
          return (await rgbaOf(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'))).equals(
            fixture.pixels[0]
          );
        },
        { message: 'File > Open adopts photo A pixels before its ledger charge' }
      )
      .toBe(true);
    const releaseFirstPhotoCharge = await holdFirstPhotoCharge(page);

    try {
      await addSecondPhoto(page, fixture.paths[1]);
      await expect(photoTabs(page)).toHaveCount(2);
      const sessionA = await photoTabs(page).nth(0).getAttribute('data-photo-id');
      const sessionB = await photoTabs(page).nth(1).getAttribute('data-photo-id');
      expect(sessionA, 'A has its own live session identity').toBeTruthy();
      expect(sessionB, 'B has its own live session identity').toBeTruthy();
      expect(sessionA, 'the two photographs are separate document sessions').not.toBe(sessionB);

      await selectPhoto(page, 0, sessionA!);
      const acceptedA = await acceptAndReplayFirstStroke(page, fixture.pixels[0], STROKE_A, sessionA!);

      await selectPhoto(page, 1, sessionB!);
      const acceptedB = await acceptAndReplayFirstStroke(page, fixture.pixels[1], STROKE_B, sessionB!);
      expect(acceptedA.presentation.documentId, 'the photographs hold separate live Store documents').not.toBe(
        acceptedB.presentation.documentId
      );

      await selectPhoto(page, 0, sessionA!);
      const switchedBackA = await captureSettledRgba(page, sessionA!, {
        ids: acceptedA.historyIds,
        cursorId: acceptedA.cursorId,
        cursorIndex: acceptedA.historyIds.length - 1,
      });
      assertFirstAcceptedReplayExact(
        acceptedA.pixels,
        switchedBackA.pixels,
        'A switch-back matches first accepted pixels'
      );
      expect(switchedBackA.presentation.sessionId).toBe(sessionA);
      expect(switchedBackA.presentation.documentId).toBe(acceptedA.presentation.documentId);
      expect(switchedBackA.presentation.durableDocumentId).toBe(acceptedA.presentation.durableDocumentId);

      await selectPhoto(page, 1, sessionB!);
      const switchedBackB = await captureSettledRgba(page, sessionB!, {
        ids: acceptedB.historyIds,
        cursorId: acceptedB.cursorId,
        cursorIndex: acceptedB.historyIds.length - 1,
      });
      assertFirstAcceptedReplayExact(
        acceptedB.pixels,
        switchedBackB.pixels,
        'B switch-back matches first accepted pixels'
      );
      expect(switchedBackB.presentation.sessionId).toBe(sessionB);
      expect(switchedBackB.presentation.documentId).toBe(acceptedB.presentation.documentId);
      expect(switchedBackB.presentation.durableDocumentId).toBe(acceptedB.presentation.durableDocumentId);

      await selectPhoto(page, 0, sessionA!);
      const exportedA = await downloadPng(page, testInfo, 'first-accepted-a');
      assertFirstAcceptedReplayExact(acceptedA.pixels, exportedA, 'A UI PNG export matches first accepted pixels');
      const afterSaveA = await captureSettledRgba(page, sessionA!, {
        ids: acceptedA.historyIds,
        cursorId: acceptedA.cursorId,
        cursorIndex: acceptedA.historyIds.length - 1,
      });
      assertFirstAcceptedReplayExact(acceptedA.pixels, afterSaveA.pixels, 'A remains exact after its UI PNG export');

      await selectPhoto(page, 1, sessionB!);
      const exportedB = await downloadPng(page, testInfo, 'first-accepted-b');
      assertFirstAcceptedReplayExact(acceptedB.pixels, exportedB, 'B UI PNG export matches first accepted pixels');
      const afterSaveB = await captureSettledRgba(page, sessionB!, {
        ids: acceptedB.historyIds,
        cursorId: acceptedB.cursorId,
        cursorIndex: acceptedB.historyIds.length - 1,
      });
      assertFirstAcceptedReplayExact(acceptedB.pixels, afterSaveB.pixels, 'B remains exact after its UI PNG export');

      const screenshots: Record<string, string> = {};
      for (const [index, label] of [
        [0, 'a'],
        [1, 'b'],
      ] as const) {
        await selectPhoto(page, index, index === 0 ? sessionA! : sessionB!);
        const expected = index === 0 ? acceptedA : acceptedB;
        const checked = await captureSettledRgba(page, index === 0 ? sessionA! : sessionB!, {
          ids: expected.historyIds,
          cursorId: expected.cursorId,
          cursorIndex: expected.historyIds.length - 1,
        });
        assertFirstAcceptedReplayExact(
          expected.pixels,
          checked.pixels,
          `${label} screenshot state is the accepted edit`
        );
        await page.mouse.move(0, 0);
        const filePath = testInfo.outputPath(`photo-${label}-active.png`);
        const screenshot = await page.screenshot({ path: filePath });
        await testInfo.attach(`photo-${label}-active`, { body: screenshot, contentType: 'image/png' });
        screenshots[label] = sha256(screenshot);
      }

      const receiptPath = testInfo.outputPath('first-stroke-replay-receipt.json');
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: testInfo.config.rootDir, encoding: 'utf8' }).trim();
      await writeFile(
        receiptPath,
        JSON.stringify(
          {
            head: git('rev-parse', 'HEAD'),
            tree: git('rev-parse', 'HEAD^{tree}'),
            branch: git('branch', '--show-current'),
            uncommitted: git('status', '--porcelain') !== '',
            source: SOURCE_PHOTO,
            crops: fixture.encoded.map((bytes, index) => ({
              title: 'photo.png',
              width: CROP,
              height: CROP,
              sha256: sha256(bytes),
              firstAcceptedSha256: sha256(index === 0 ? acceptedA.pixels : acceptedB.pixels),
              uiPngSha256: sha256(index === 0 ? exportedA : exportedB),
              photoSessionId: index === 0 ? sessionA : sessionB,
              documentId: index === 0 ? acceptedA.presentation.documentId : acceptedB.presentation.documentId,
              durableDocumentId:
                index === 0 ? acceptedA.presentation.durableDocumentId : acceptedB.presentation.durableDocumentId,
              presentationSource: index === 0 ? acceptedA.presentation.source : acceptedB.presentation.source,
            })),
            negativeControl:
              'three-point first-paint mutation differs from actual Redo and is rejected by the exact byte oracle',
            screenshots,
            browser: page.context().browser()!.version(),
            devicePixelRatio: await page.evaluate(() => window.devicePixelRatio),
            admission: 'real Add Photo path with test-only profile; not a production decoder or OOM qualification',
          },
          null,
          2
        )
      );
      await testInfo.attach('first-stroke-replay-receipt', { path: receiptPath, contentType: 'application/json' });
    } finally {
      await releaseFirstPhotoCharge();
    }
  });
});
