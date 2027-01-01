import type { Page } from '@playwright/test';

const ADMISSION_PATH = '/src/contexts/second-photo-open-admission.ts';

/**
 * Serves `standIn` in place of the second-photo admission module. A name the stand-in declares replaces the real one;
 * every other export is the real module's, so an export added to it does not stop the editor from loading.
 */
export async function standInSecondPhotoAdmission(page: Page, standIn: string): Promise<void> {
  await page.route(`**${ADMISSION_PATH}*`, (route) =>
    // The stand-in's own re-export, which the dev server answers.
    new URL(route.request().url()).searchParams.has('real')
      ? route.fallback()
      : route.fulfill({
          status: 200,
          contentType: 'text/javascript',
          body: `export * from '${ADMISSION_PATH}?real';\n${standIn}`,
        })
  );
}
