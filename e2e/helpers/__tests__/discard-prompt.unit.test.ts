import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from '@playwright/test';
import {
  acceptDiscardPrompt,
  acceptDiscardPromptIfPresent,
  declineDiscardPrompt,
  discardPrompt,
  discardPromptMessage,
  expectNoDiscardPrompt,
} from '../discard-prompt';

const { calls, checksToUse, playwrightExpect, PlaywrightTimeoutError } = vi.hoisted(() => {
  const calls: Array<{
    locator: unknown;
    message: string | undefined;
    checks: {
      toBeVisible: ReturnType<typeof vi.fn>;
      toHaveCount: ReturnType<typeof vi.fn>;
    };
  }> = [];
  const checksToUse: Array<{
    toBeVisible: ReturnType<typeof vi.fn>;
    toHaveCount: ReturnType<typeof vi.fn>;
  }> = [];

  class PlaywrightTimeoutError extends Error {}

  const playwrightExpect = vi.fn((locator: unknown, message?: string) => {
    const checks = checksToUse.shift() ?? {
      toBeVisible: vi.fn(async () => undefined),
      toHaveCount: vi.fn(async (_count: number) => undefined),
    };
    calls.push({ locator, message, checks });
    return checks;
  });

  return { calls, checksToUse, playwrightExpect, PlaywrightTimeoutError };
});

vi.mock('@playwright/test', () => ({
  errors: { TimeoutError: PlaywrightTimeoutError },
  expect: playwrightExpect,
}));

function createPage() {
  const createLocator = (testId: string) => ({
    testId,
    waitFor: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
  });
  const locators = {
    dialog: createLocator('confirm-dialog'),
    message: createLocator('confirm-dialog-message'),
    confirm: createLocator('confirm-dialog-confirm-button'),
    cancel: createLocator('confirm-dialog-cancel-button'),
  };
  const page = {
    getByTestId: vi.fn((testId: string) => Object.values(locators).find((locator) => locator.testId === testId)),
  } as unknown as Page;

  return { page, locators };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('discard-prompt helpers', () => {
  beforeEach(() => {
    calls.length = 0;
    checksToUse.length = 0;
  });

  it('returns the dialog and message locators', () => {
    const { page, locators } = createPage();

    expect(discardPrompt(page)).toBe(locators.dialog);
    expect(discardPromptMessage(page)).toBe(locators.message);
  });

  it('accepts a visible prompt and waits for it to leave', async () => {
    const { page, locators } = createPage();

    await acceptDiscardPrompt(page);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ locator: locators.dialog, message: 'the unsaved-changes prompt was never shown' });
    expect(calls[0]?.checks.toBeVisible).toHaveBeenCalledOnce();
    expect(locators.confirm.click).toHaveBeenCalledOnce();
    expect(calls[1]?.checks.toHaveCount).toHaveBeenCalledWith(0);
  });

  it('waits for visibility and dismissal checks to settle before completing', async () => {
    const { page, locators } = createPage();
    const visibility = deferred();
    const dismissal = deferred();
    let markDismissalCheckStarted!: () => void;
    const dismissalCheckStarted = new Promise<void>((resolve) => {
      markDismissalCheckStarted = resolve;
    });
    const visibilityChecks = {
      toBeVisible: vi.fn(() => visibility.promise),
      toHaveCount: vi.fn(async (_count: number) => undefined),
    };
    const dismissalChecks = {
      toBeVisible: vi.fn(async () => undefined),
      toHaveCount: vi.fn((_count: number) => {
        markDismissalCheckStarted();
        return dismissal.promise;
      }),
    };
    checksToUse.push(visibilityChecks, dismissalChecks);

    let completed = false;
    const acceptance = acceptDiscardPrompt(page).then(() => {
      completed = true;
    });

    expect(calls).toHaveLength(1);
    expect(visibilityChecks.toBeVisible).toHaveBeenCalledOnce();
    expect(completed).toBe(false);
    expect(locators.confirm.click).not.toHaveBeenCalled();

    visibility.resolve();
    await dismissalCheckStarted;

    expect(calls).toHaveLength(2);
    expect(locators.confirm.click).toHaveBeenCalledOnce();
    expect(dismissalChecks.toHaveCount).toHaveBeenCalledWith(0);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(completed).toBe(false);

    dismissal.resolve();
    await acceptance;
    expect(completed).toBe(true);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ locator: locators.dialog, message: 'the unsaved-changes prompt was never shown' });
    expect(calls[0]?.checks.toBeVisible).toHaveBeenCalledOnce();
    expect(locators.confirm.click).toHaveBeenCalledOnce();
    expect(calls[1]?.checks.toHaveCount).toHaveBeenCalledWith(0);
  });

  it('waits for an optional prompt and accepts it when it appears', async () => {
    const { page, locators } = createPage();

    await acceptDiscardPromptIfPresent(page);

    expect(locators.dialog.waitFor).toHaveBeenCalledWith({ state: 'visible', timeout: 500 });
    expect(locators.confirm.click).toHaveBeenCalledOnce();
    expect(calls[1]?.checks.toHaveCount).toHaveBeenCalledWith(0);
  });

  it('ignores only a Playwright timeout when an optional prompt does not appear', async () => {
    const { page, locators } = createPage();
    locators.dialog.waitFor.mockRejectedValueOnce(new PlaywrightTimeoutError('prompt not found'));

    await expect(acceptDiscardPromptIfPresent(page)).resolves.toBeUndefined();

    expect(calls).toHaveLength(0);
    expect(locators.confirm.click).not.toHaveBeenCalled();
  });

  it('propagates non-timeout failures while waiting for an optional prompt', async () => {
    const { page, locators } = createPage();
    const failure = new Error('page closed');
    locators.dialog.waitFor.mockRejectedValueOnce(failure);

    await expect(acceptDiscardPromptIfPresent(page)).rejects.toBe(failure);
    expect(calls).toHaveLength(0);
  });

  it('declines a visible prompt and waits for it to leave', async () => {
    const { page, locators } = createPage();

    await declineDiscardPrompt(page);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.checks.toBeVisible).toHaveBeenCalledOnce();
    expect(locators.cancel.click).toHaveBeenCalledOnce();
    expect(locators.confirm.click).not.toHaveBeenCalled();
    expect(calls[1]?.checks.toHaveCount).toHaveBeenCalledWith(0);
  });

  it('asserts that no discard prompt remains', async () => {
    const { page, locators } = createPage();

    await expectNoDiscardPrompt(page);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.locator).toBe(locators.dialog);
    expect(calls[0]?.checks.toHaveCount).toHaveBeenCalledWith(0);
  });
});
