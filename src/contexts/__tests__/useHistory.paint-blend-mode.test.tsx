import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultSettings } from '../../tools/settings.ts';
import { SET_LAYER_BLEND_MODE_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { mount, redo, releaseAll, run, topLayer, undo } from './pixel-history.harness.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

afterEach(releaseAll);

describe('paint blend mode at the live commit and History boundary', () => {
  it.each(['brush', 'pencil'] as const)(
    'replays a %s layer mode independently of the underlying layer',
    async (tool) => {
      const hook = mount(`paint-mode-${tool}`);
      const store = () => hook.result.current.store;
      await run(() => {
        hook.result.current.layers.updateLayer('raster', { blendMode: 'screen' }, SET_LAYER_BLEND_MODE_ACTION);
        hook.result.current.layers.updateLayer('raster', { opacity: 0.4 }, SET_LAYER_OPACITY_ACTION);
      });
      const previousCursor = store().historyIndex;
      expect(store().activeLayerId).toBe('raster');
      expect(store().layers.raster).toMatchObject({ blendMode: 'screen', opacity: 0.4 });

      await run(() =>
        hook.result.current.layers.createLayerFromTool({
          args: {
            ...defaultSettings[tool],
            blendMode: 'multiply',
            color: '#ff0000',
            points: [
              { x: 2, y: 3 },
              { x: 7, y: 3 },
            ],
          },
          pos: { x: 10, y: 8, width: 10, height: 7 },
        })
      );

      const painted = topLayer(hook);
      expect(store().historyIndex).toBe(previousCursor + 1);
      expect(painted.id).not.toBe('raster');
      expect(painted.blendMode).toBe('multiply');
      expect(store().layers.raster).toMatchObject({ blendMode: 'screen', opacity: 0.4 });

      const durable = replayDurableDocument(store().durableDocument!);
      expect(durable.layers[painted.id]?.snapshot.blendMode).toBe('multiply');
      expect(durable.layers.raster?.snapshot).toMatchObject({ blendMode: 'screen', opacity: 0.4 });

      await undo(hook);
      expect(store().historyIndex).toBe(previousCursor);
      expect(store().layers[painted.id]).toBeUndefined();
      expect(store().layers.raster).toMatchObject({ blendMode: 'screen', opacity: 0.4 });

      await redo(hook);
      expect(store().historyIndex).toBe(previousCursor + 1);
      expect(store().layers[painted.id]?.blendMode).toBe('multiply');
      expect(store().layers.raster).toMatchObject({ blendMode: 'screen', opacity: 0.4 });
    }
  );
});
