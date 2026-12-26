// Goes in src/tools/__tests__/move-auto-select.test.ts. No registration needed: it lives under src/,
// not scripts/__tests__.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ToolArgs } from '../../contexts/tool-types.ts';
import { invertsAutoSelect, isAutoSelectOn, isSecondaryClick } from '../move-auto-select.ts';

const platform = (value: string) => vi.spyOn(navigator, 'platform', 'get').mockReturnValue(value);
afterEach(() => vi.restoreAllMocks());

const args = (patch: Record<string, unknown>) => ({ toolName: 'reposition', ...patch }) as unknown as ToolArgs;
const keys = { metaKey: false, ctrlKey: false };

describe('isAutoSelectOn', () => {
  it.each([
    ['no arguments', undefined, true],
    ['null arguments', null, true],
    ['the option never saved', args({}), true],
    ['saved on', args({ autoSelect: true }), true],
    ['saved off', args({ autoSelect: false }), false],
    ['another tool, whatever it carries', { toolName: 'crop', autoSelect: false } as unknown as ToolArgs, true],
    // Only an explicit false turns it off: anything else a stale or hand-edited value could be stays on.
    ['0', args({ autoSelect: 0 }), true],
    ['the text "false"', args({ autoSelect: 'false' }), true],
    ['null', args({ autoSelect: null }), true],
    ['undefined', args({ autoSelect: undefined }), true],
  ])('%s: %s', (_name, value, expected) => {
    expect(isAutoSelectOn(value)).toBe(expected);
  });
});

describe('the modifier that inverts Auto-Select', () => {
  it.each([
    ['MacIntel', true],
    ['MacPPC', true],
    ['iPhone', true],
    ['iPad', true],
    ['Win32', false],
    ['Linux x86_64', false],
    ['Linux armv81', false],
    ['', false],
  ])('on %j it is Cmd: %s', (name, isApple) => {
    platform(name);
    expect(invertsAutoSelect({ metaKey: true, ctrlKey: false })).toBe(isApple);
    expect(invertsAutoSelect({ metaKey: false, ctrlKey: true })).toBe(!isApple);
    expect(invertsAutoSelect({ metaKey: true, ctrlKey: true })).toBe(true);
    expect(invertsAutoSelect(keys)).toBe(false);
  });

  it.each([
    ['MacIntel', true],
    ['iPad', true],
    ['Win32', false],
    ['Linux x86_64', false],
  ])('on %j a Ctrl press with the primary button is a secondary click: %s', (name, isApple) => {
    platform(name);
    expect(isSecondaryClick({ button: 0, ctrlKey: true, metaKey: false })).toBe(isApple);
    // Cmd+Ctrl is still the Ctrl click, so it starts nothing either.
    expect(isSecondaryClick({ button: 0, ctrlKey: true, metaKey: true })).toBe(isApple);
    expect(isSecondaryClick({ button: 0, ctrlKey: false, metaKey: true })).toBe(false);
    expect(isSecondaryClick({ button: 0, ctrlKey: false, metaKey: false })).toBe(false);
    // Another button is not this rule's business: the pointer hook already refuses it.
    expect(isSecondaryClick({ button: 2, ctrlKey: true, metaKey: false })).toBe(false);
    expect(isSecondaryClick({ button: 1, ctrlKey: true, metaKey: false })).toBe(false);
  });
});
