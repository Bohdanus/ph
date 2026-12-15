import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolbarTool } from '../../../toolbar-mapping';

const fixture = vi.hoisted(() => ({ test: Object.assign(vi.fn(), { skip: vi.fn() }) }));
vi.mock('../../fixtures/extended-test', () => ({ test: fixture.test }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('experimental tool visibility', () => {
  it('hides unfinished tools and skips their scenarios by default', async () => {
    vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', '');
    const { isVisibleTool, experimentalToolTest } = await import('../experimental-tools');
    expect(isVisibleTool({ name: 'pen' } as ToolbarTool)).toBe(false);
    expect(isVisibleTool({ name: 'blur' } as ToolbarTool)).toBe(false);
    expect(isVisibleTool({ name: 'brush' } as ToolbarTool)).toBe(true);
    expect(experimentalToolTest).toBe(fixture.test.skip);
  });

  it('enables unfinished tools and their scenarios only for the explicit opt-in', async () => {
    vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', 'true');
    const { isVisibleTool, experimentalToolTest } = await import('../experimental-tools');
    expect(isVisibleTool({ name: 'pen' } as ToolbarTool)).toBe(true);
    expect(isVisibleTool({ name: 'blur' } as ToolbarTool)).toBe(true);
    expect(experimentalToolTest).toBe(fixture.test);
  });

  it('does not interpret other truthy strings as an opt-in', async () => {
    vi.stubEnv('VITE_EXPERIMENTAL_TOOLS', 'false');
    const { isVisibleTool, experimentalToolTest } = await import('../experimental-tools');
    expect(isVisibleTool({ name: 'pen' } as ToolbarTool)).toBe(false);
    expect(experimentalToolTest).toBe(fixture.test.skip);
  });
});
