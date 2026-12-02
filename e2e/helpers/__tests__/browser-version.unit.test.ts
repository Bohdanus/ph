import { describe, expect, it, vi } from 'vitest';

import { inspectLaunchedBrowserVersion } from '../../global-setup/browser-version';

describe('inspectLaunchedBrowserVersion', () => {
  it('logs the actual pinned version and closes the probe browser', async () => {
    const close = vi.fn(async () => {});
    const log = vi.fn();

    await expect(
      inspectLaunchedBrowserVersion({
        launch: async () => ({ version: () => '156.0.8078.80', close }),
        expectedVersion: '156.0.8078.80',
        enforceExpectedVersion: true,
        log,
      })
    ).resolves.toBe('156.0.8078.80');

    expect(log).toHaveBeenCalledWith(
      '[global-setup] Browser version 156.0.8078.80 (expected Chrome for Testing 156.0.8078.80)'
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it('fails and still closes the probe browser when the pinned version differs', async () => {
    const close = vi.fn(async () => {});

    await expect(
      inspectLaunchedBrowserVersion({
        launch: async () => ({ version: () => '157.0.8103.38', close }),
        expectedVersion: '156.0.8078.80',
        enforceExpectedVersion: true,
        log: vi.fn(),
      })
    ).rejects.toThrow('Expected Chrome for Testing 156.0.8078.80, launched 157.0.8103.38');

    expect(close).toHaveBeenCalledOnce();
  });

  it('reports but does not reject an explicitly selected local browser channel', async () => {
    const log = vi.fn();

    await expect(
      inspectLaunchedBrowserVersion({
        launch: async () => ({ version: () => '157.0.8103.38', close: vi.fn(async () => {}) }),
        expectedVersion: '156.0.8078.80',
        enforceExpectedVersion: false,
        log,
      })
    ).resolves.toBe('157.0.8103.38');

    expect(log).toHaveBeenCalledWith(
      '[global-setup] Browser version 157.0.8103.38 (explicit local browser channel override)'
    );
  });
});
