import { expect, test } from './fixtures/extended-test';
// No mounted tool, history or mode routing: this fixture isolates the current renderer and
// bounds helper, on a transparent oversized reference versus the real rebased processor.
test('current shape stroke envelope retains all reference ink on rebasing (PEWORK-1324)', async ({ page }) => {
  await page.route('**/shape-stroke-envelope-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('/shape-stroke-envelope-probe');
  const results = await page.evaluate(async () => {
    const moduleUrl = '/e2e/helpers/shape-stroke-envelope.ts';
    const { probeShapeStrokeEnvelope } = (await import(moduleUrl)) as typeof import('./helpers/shape-stroke-envelope');
    return probeShapeStrokeEnvelope();
  });
  expect(results).toHaveLength(16);
  for (const {
    name,
    scale,
    referenceInk,
    supportLost,
    supportGained,
    maxChannelDelta,
    maxAlphaDelta,
    localDrift,
    cropDrift,
    ...diagnostics
  } of results) {
    const label = `${name} at ${scale}x (pixels lost ${supportLost}, gained ${supportGained}, max channel delta ${maxChannelDelta}, max alpha delta ${maxAlphaDelta}, bytes from rebasing ${localDrift}, from canvas size ${cropDrift})`;
    expect(referenceInk, label).toBeGreaterThan(0);
    // Soft, so one run reports every case that differs.
    expect.soft(diagnostics, label).toEqual({
      outsideInk: 0,
      edgeInk: 0,
      mismatchedBytes: 0,
      fitsReference: true,
      correctSize: true,
    });
  }
});
