import { describe, expect, it } from 'vitest';

import { beginAutosaveActivity, isAutosaveRunning } from '../autosave-activity.ts';

describe('the autosave activity count', () => {
  it('reads idle until an activity begins and idle again when it ends', () => {
    expect(isAutosaveRunning()).toBe(false);
    const end = beginAutosaveActivity();
    expect(isAutosaveRunning()).toBe(true);
    end();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('counts activities, so one that ends does not hide another that is still running', () => {
    const first = beginAutosaveActivity();
    const second = beginAutosaveActivity();
    first();
    expect(isAutosaveRunning()).toBe(true);
    second();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('ends an activity once: a repeated end neither ends another activity nor leaves a debt for the next one', () => {
    const first = beginAutosaveActivity();
    const second = beginAutosaveActivity();
    first();
    first();
    first();
    expect(isAutosaveRunning()).toBe(true);
    second();
    expect(isAutosaveRunning()).toBe(false);
    const third = beginAutosaveActivity();
    expect(isAutosaveRunning()).toBe(true);
    third();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('is not idle for an activity that began after an earlier one ended twice', () => {
    const first = beginAutosaveActivity();
    first();
    first();
    const second = beginAutosaveActivity();
    expect(isAutosaveRunning()).toBe(true);
    second();
    expect(isAutosaveRunning()).toBe(false);
  });
});
