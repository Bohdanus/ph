import { describe, expect, it, vi } from 'vitest';
import { useApp } from '../useApp.ts';

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  commitDirtyTool: vi.fn(),
}));

vi.mock('../../tools/tool-visibility.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/tool-visibility.ts')>();
  return {
    ...actual,
    isToolVisible: (name: Parameters<typeof actual.isToolVisible>[0]) =>
      actual.isToolVisible(name, { experimentalTools: false, toolsMenu: false }),
  };
});

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{}, harness.dispatch],
}));
vi.mock('../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ commitDirtyTool: harness.commitDirtyTool }),
}));

describe('tool visibility when switching tools', () => {
  it('rejects withheld tools before committing or dispatching', () => {
    const app = useApp();
    for (const name of ['pen', 'custom-shape', 'blur', 'sharpen'] as const) {
      expect(app.goToTool(name)).toBe(false);
    }
    expect(harness.commitDirtyTool).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
  });
});
