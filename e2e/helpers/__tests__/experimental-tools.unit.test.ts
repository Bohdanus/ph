import { afterEach, describe, expect, it, vi } from 'vitest';
import { toolbarMap } from '../../../toolbar-mapping';
import { isVisibleTool } from '../experimental-tools';

const { playwrightTest } = vi.hoisted(() => ({ playwrightTest: Object.assign(() => {}, { skip: () => {} }) }));
vi.mock('../../fixtures/extended-test', () => ({ test: playwrightTest }));

const hiddenNames = [
  'pen',
  'freeform-pen',
  'curvature-pen',
  'add-anchor-point',
  'delete-anchor-point',
  'convert-point',
  'custom-shape',
  'blur',
  'sharpen',
];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('experimental tools', () => {
  it('hides precisely the experimental toolbar entries in the default build', () => {
    vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', 'false');
    const tools = toolbarMap.flat(2);
    expect(
      tools
        .filter((tool) => !isVisibleTool(tool))
        .map((tool) => tool.name)
        .sort()
    ).toEqual([...hiddenNames].sort());
  });

  it('shows every toolbar entry in the experimental build', () => {
    vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', 'true');
    expect(toolbarMap.flat(2).every(isVisibleTool)).toBe(true);
  });

  it.each([
    ['false', false],
    ['true', true],
  ])('selects the Playwright registration for VITE_EXPERIMENTAL_TOOLS=%s', async (value, enabled) => {
    vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', value);
    vi.resetModules();
    const { experimentalToolTest } = await import('../experimental-tools');
    expect(experimentalToolTest).toBe(enabled ? playwrightTest : playwrightTest.skip);
  });
});
