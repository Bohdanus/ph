function firstLine(error) {
  let text;
  try {
    text = String(error);
  } catch {
    text = 'unprintable failure';
  }
  const line = text.split(/\r?\n/, 1)[0].slice(0, 300);
  return line.trim() === '' ? 'unprintable failure' : line;
}

function unique(entries) {
  const seen = new Map();
  for (const entry of entries) {
    if (!seen.has(entry.text)) seen.set(entry.text, { ...entry, count: 0 });
    seen.get(entry.text).count += 1;
  }
  return [...seen.values()];
}

function pageStateInPage() {
  const canvas = document.querySelector('[data-testid="workspace-canvas"]');
  const result = { dpr: window.devicePixelRatio, fonts: document.fonts.size, canvas: null };
  if (canvas instanceof HTMLCanvasElement) {
    const box = canvas.getBoundingClientRect();
    result.canvas = {
      attribute: `${canvas.width}x${canvas.height}`,
      css: `${Math.round(box.width)}x${Math.round(box.height)}`,
      expectedAtThisDpr: `${Math.round(box.width * window.devicePixelRatio)}x${Math.round(
        box.height * window.devicePixelRatio
      )}`,
    };
  }
  return result;
}

function renderReport({
  url,
  viewport,
  deviceScaleFactor,
  pageState,
  loadFailure,
  probeFailure,
  probeFailures,
  cleanupFailures,
  consoleErrors,
  pageErrors,
  consoleWarnings,
  requestFailures,
}) {
  const lines = [
    `probe:console  ${url}  ${viewport} @${deviceScaleFactor}x`,
    loadFailure ? `  LOAD FAILED: ${loadFailure}` : null,
    `  page: ${pageState === null ? 'unavailable' : JSON.stringify(pageState)}`,
    `  console errors: ${consoleErrors.length}   page errors: ${pageErrors.length}`,
    `  console warnings: ${consoleWarnings.length}   failed requests: ${requestFailures.length}`,
  ].filter((line) => line !== null);

  if (probeFailure) lines.push(`  PROBE INCOMPLETE (${probeFailure.phase}): ${probeFailure.message}`);
  for (const failure of probeFailures.slice(1)) {
    lines.push(`  PROBE ALSO INCOMPLETE (${failure.phase}): ${failure.message}`);
  }
  for (const failure of cleanupFailures) {
    lines.push(`  CLEANUP FAILED (${failure.resource}): ${failure.message}`);
  }

  for (const [label, group] of [
    ['CONSOLE ERROR', consoleErrors],
    ['PAGE ERROR', pageErrors],
    ['CONSOLE WARNING', consoleWarnings],
    ['FAILED REQUEST', requestFailures],
  ]) {
    if (!group.length) continue;
    lines.push('', `  ${label}`);
    for (const entry of group) {
      lines.push(`    x${entry.count}  ${entry.text}`);
      if (entry.location?.url) lines.push(`          ${entry.location.url}:${entry.location.lineNumber}`);
    }
  }
  lines.push(
    '',
    probeFailures.length || cleanupFailures.length || loadFailure || consoleErrors.length || pageErrors.length
      ? 'probe:console FAILED — the probe is incomplete or the page reported errors.'
      : 'probe:console clean — no console errors, no page errors.'
  );
  return lines;
}

/**
 * Runs the headless console probe through injected browser and output seams.
 * Every acquired resource is closed once, even when a later setup or capture
 * phase fails. A cleanup failure is reported separately and makes the probe
 * unsuccessful; it never replaces the primary probe failure.
 */
export async function runConsoleProbe({
  chromium,
  resolveExecutablePath,
  url,
  viewport,
  deviceScaleFactor,
  allow = [],
  outputPath,
  waitMs = 2500,
  write = () => {},
}) {
  const captured = { consoleErrors: [], consoleWarnings: [], pageErrors: [], requestFailures: [] };
  let browser = null;
  let context = null;
  let page = null;
  let pageState = null;
  let loadFailure = null;
  let probeFailure = null;
  const probeFailures = [];
  const cleanupFailures = [];
  const recordProbeFailure = (failurePhase, error) => {
    const failure = { phase: failurePhase, message: firstLine(error) };
    probeFailures.push(failure);
    probeFailure ??= failure;
  };
  let phase = 'resolve Chrome for Testing';

  try {
    const executablePath = await resolveExecutablePath();
    phase = 'launch browser';
    browser = await chromium.launch({ executablePath, headless: true });
    phase = 'create browser context';
    context = await browser.newContext({ viewport, deviceScaleFactor });
    phase = 'create page';
    page = await context.newPage();

    phase = 'register page listeners';
    page.on('console', (message) => {
      const entry = { text: message.text().slice(0, 300), location: message.location() };
      if (message.type() === 'error') captured.consoleErrors.push(entry);
      if (message.type() === 'warning') captured.consoleWarnings.push(entry);
    });
    page.on('pageerror', (error) => captured.pageErrors.push({ text: String(error).slice(0, 300) }));
    page.on('requestfailed', (request) =>
      captured.requestFailures.push({ text: `${request.url().slice(0, 140)} :: ${request.failure()?.errorText}` })
    );

    phase = 'navigate';
    try {
      await page.goto(url, { waitUntil: 'load', timeout: 45_000 });
    } catch (error) {
      // Navigation errors are already an established diagnostic and still
      // allow the probe to capture the partial page and its logs.
      loadFailure = firstLine(error);
    }

    phase = 'settle page';
    await page.waitForTimeout(waitMs);
    phase = 'inspect page';
    try {
      pageState = await page.evaluate(pageStateInPage);
    } catch (error) {
      // Preserve the screenshot attempt: it can still help diagnose a page that
      // refused the lightweight state inspection. The probe remains incomplete.
      recordProbeFailure(phase, error);
    }
    phase = 'save screenshot';
    await page.screenshot({ path: outputPath });
  } catch (error) {
    recordProbeFailure(phase, error);
  } finally {
    if (context) {
      try {
        await context.close();
      } catch (error) {
        cleanupFailures.push({ resource: 'browser context', message: firstLine(error) });
      }
    }
    if (browser) {
      try {
        await browser.close();
      } catch (error) {
        cleanupFailures.push({ resource: 'browser', message: firstLine(error) });
      }
    }
  }

  const notAllowed = (entries) => entries.filter((entry) => !allow.some((text) => entry.text.includes(text)));
  const consoleErrors = unique(notAllowed(captured.consoleErrors));
  const pageErrors = unique(notAllowed(captured.pageErrors));
  const consoleWarnings = unique(captured.consoleWarnings);
  const requestFailures = unique(captured.requestFailures);
  const failed =
    Boolean(loadFailure) ||
    probeFailures.length > 0 ||
    cleanupFailures.length > 0 ||
    consoleErrors.length > 0 ||
    pageErrors.length > 0;
  const result = {
    exitCode: failed ? 1 : 0,
    failed,
    pageState,
    loadFailure,
    probeFailure,
    probeFailures,
    cleanupFailures,
    consoleErrors,
    pageErrors,
    consoleWarnings,
    requestFailures,
  };
  for (const line of renderReport({
    url,
    viewport: `${viewport.width}x${viewport.height}`,
    deviceScaleFactor,
    ...result,
  })) {
    write(line);
  }
  return result;
}
