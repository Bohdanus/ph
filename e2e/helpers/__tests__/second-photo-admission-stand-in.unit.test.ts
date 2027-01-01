import { describe, expect, it, vi } from 'vitest';
import type { Page, Route } from '@playwright/test';
import { standInSecondPhotoAdmission } from '../second-photo-admission-stand-in';

const MODULE = '/src/contexts/second-photo-open-admission.ts';

/** Installs the stand-in on a fake page and asks its handler for `url`. */
async function requested(url: string, standIn = 'export const own = 1;') {
  const route = vi.fn();
  await standInSecondPhotoAdmission({ route } as unknown as Page, standIn);
  const [pattern, handler] = route.mock.calls[0] as [string, (route: Route) => unknown];
  const answer = { fulfill: vi.fn(), fallback: vi.fn() };
  await handler({ request: () => ({ url: () => url }), ...answer } as unknown as Route);
  return { pattern, ...answer };
}

describe('the second-photo admission stand-in', () => {
  it('serves the stand-in over a re-export of the real module', async () => {
    const { pattern, fulfill, fallback } = await requested(`http://127.0.0.1:5173${MODULE}`);

    expect(pattern).toBe(`**${MODULE}*`);
    expect(fulfill).toHaveBeenCalledExactlyOnceWith({
      status: 200,
      contentType: 'text/javascript',
      body: `export * from '${MODULE}?real';\nexport const own = 1;`,
    });
    expect(fallback).not.toHaveBeenCalled();
  });

  it('leaves the request for the real module to the dev server', async () => {
    const { fulfill, fallback } = await requested(`http://127.0.0.1:5173${MODULE}?real`);

    expect(fallback).toHaveBeenCalledOnce();
    expect(fulfill).not.toHaveBeenCalled();
  });
});
