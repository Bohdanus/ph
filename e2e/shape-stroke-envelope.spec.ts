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
  for (const { name, scale, referenceInk, mismatchedBytes, maxAlphaDelta, ...exact } of results) {
    const label = `${name} at ${scale}x (${mismatchedBytes} bytes differ from the oversized canvas, alpha by up to ${maxAlphaDelta})`;
    expect(referenceInk, label).toBeGreaterThan(0);
    // Soft, so one run reports every case that differs. localDrift is against the same canvas size: exact.
    expect.soft(exact, label).toEqual({
      outsideInk: 0,
      edgeInk: 0,
      localDrift: 0,
      fitsReference: true,
      correctSize: true,
    });
    // Chrome shades a few edge pixels differently on a smaller canvas, by up to 18 of 255 on hosted Linux. A one
    // pixel shift measured 52 or more; ink cut off by the bounds is what outsideInk catches.
    expect.soft(maxAlphaDelta, label).toBeLessThanOrEqual(32);
  }
});
