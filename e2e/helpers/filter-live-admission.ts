import type { Page } from '@playwright/test';

/** Exercise either interaction mode independently of the test host's renderer.
 * This only changes admission in the browser test. It provides no hardware timing evidence.
 */
export async function setFilterLiveAdmissionForTest(page: Page, admitted: boolean): Promise<void> {
  await page.route('**/src/hooks/filter-live-eligibility.ts*', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `export const LIVE_FILTER_MAX_LATENCY_MS = 1000;
export function isLiveFilterCandidate() { return ${admitted}; }`,
    })
  );
}
