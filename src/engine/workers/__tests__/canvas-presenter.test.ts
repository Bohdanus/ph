/**
 * PEWORK-88 slice 7: the worker's canvas presenter, against a fake canvas.
 */
import { describe, expect, it } from 'vitest';

import { encodeForDisplay } from '../../backends/cpu/display-encode';
import { CanvasPresenter } from '../canvas-presenter';
import { fakeCanvas } from './fake-canvas';

const deviceA = { label: 'a' } as unknown as GPUDevice;
const deviceB = { label: 'b' } as unknown as GPUDevice;

describe('CanvasPresenter', () => {
  it('the first GPU present makes a WebGPU canvas, premultiplied, configured for the device and size', () => {
    const { canvas, log } = fakeCanvas();
    const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
    const texture = presenter.gpuTexture(deviceA, 8, 4);
    expect(texture).toEqual({ device: deviceA, width: 8, height: 4 });
    expect(log.configures).toEqual([{ device: deviceA, format: 'bgra8unorm', alphaMode: 'premultiplied' }]);
    expect([canvas.width, canvas.height]).toEqual([8, 4]);
    expect(presenter.stats).toEqual({ context: 'webgpu', presents: 1, configurations: 1 });
  });

  it('configures again for a new device and for a new size, and only then', () => {
    const { canvas, log } = fakeCanvas();
    const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
    presenter.gpuTexture(deviceA, 8, 4);
    presenter.gpuTexture(deviceA, 8, 4);
    expect(log.configures).toHaveLength(1);
    // A replacement device (after a loss, or a new session).
    presenter.gpuTexture(deviceB, 8, 4);
    expect(log.configures.map((c) => c.device)).toEqual([deviceA, deviceB]);
    expect(log.textures.at(-1)?.device).toBe(deviceB);
    // A new grid.
    presenter.gpuTexture(deviceB, 16, 2);
    expect(log.configures).toHaveLength(3);
    expect(log.textures.at(-1)).toEqual({ device: deviceB, width: 16, height: 2 });
    expect(presenter.stats).toEqual({ context: 'webgpu', presents: 4, configurations: 3 });
  });

  it('a CPU frame is encoded with the display policy and put on a 2D canvas, resized to the frame', () => {
    const { canvas, log } = fakeCanvas();
    const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
    const pixels = Float32Array.from([0.25, 0.1, 0, 0.5, 2, -1, 0.5, 1]);
    expect(presenter.present2d(pixels, 2, 1)).toBe(true);
    expect(log.puts).toHaveLength(1);
    expect(log.puts[0].width).toBe(2);
    expect(Array.from(log.puts[0].data)).toEqual(Array.from(encodeForDisplay(pixels)));
    expect([canvas.width, canvas.height]).toEqual([2, 1]);
    expect(presenter.stats).toEqual({ context: '2d', presents: 1, configurations: 0 });
  });

  it('keeps the context type of the first present: the other path is refused, nothing drawn', () => {
    const gpuFirst = fakeCanvas();
    const p1 = new CanvasPresenter(gpuFirst.canvas, 'bgra8unorm');
    p1.gpuTexture(deviceA, 2, 1);
    expect(p1.present2d(new Float32Array(8), 2, 1)).toBe(false);
    expect(gpuFirst.log.getContext).toEqual(['webgpu']);
    expect(p1.stats.presents).toBe(1);

    const cpuFirst = fakeCanvas();
    const p2 = new CanvasPresenter(cpuFirst.canvas, 'bgra8unorm');
    p2.present2d(new Float32Array(8), 2, 1);
    expect(p2.gpuTexture(deviceA, 2, 1)).toBeNull();
    expect(cpuFirst.log.configures).toEqual([]);
    expect(p2.stats.presents).toBe(1);
  });

  it('a canvas without a WebGPU context refuses GPU frames', () => {
    const { canvas } = fakeCanvas({ webgpu: false });
    const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
    expect(presenter.gpuTexture(deviceA, 2, 1)).toBeNull();
    expect(presenter.stats).toEqual({ context: null, presents: 0, configurations: 0 });
  });

  describe('a GPU texture that could not be acquired is not a present (PEWORK-373)', () => {
    /** A presenter on a fake canvas whose next getCurrentTexture calls fail, as scripted, then work. */
    const failing = (failures: number) => {
      const fake = fakeCanvas();
      const ctx = fake.canvas.getContext('webgpu') as { getCurrentTexture(): unknown };
      const real = ctx.getCurrentTexture.bind(ctx);
      let remaining = failures;
      ctx.getCurrentTexture = () => {
        if (remaining > 0) {
          remaining -= 1;
          throw new Error('device lost while acquiring');
        }
        return real();
      };
      return { ...fake, presenter: new CanvasPresenter(fake.canvas, 'bgra8unorm') };
    };

    it('a throwing acquisition counts nothing, and the next success counts exactly one for its one texture', () => {
      const { presenter, log } = failing(1);
      expect(() => presenter.gpuTexture(deviceA, 8, 4)).toThrow('device lost while acquiring');
      expect(presenter.stats).toEqual({ context: 'webgpu', presents: 0, configurations: 1 });
      expect(log.textures).toEqual([]);

      const texture = presenter.gpuTexture(deviceA, 8, 4);
      expect(texture).toEqual({ device: deviceA, width: 8, height: 4 });
      expect(presenter.stats).toEqual({ context: 'webgpu', presents: 1, configurations: 1 });
      expect(log.textures).toHaveLength(1);
      expect(log.configures).toHaveLength(1);
    });

    it('presents always equal the textures actually handed out, however many acquisitions failed on the way', () => {
      const { presenter, log } = failing(2);
      const attempts = [deviceA, deviceA, deviceA, deviceB, deviceB].map((device) => {
        try {
          return presenter.gpuTexture(device, 8, 4) !== null;
        } catch {
          return false;
        }
      });
      expect(attempts).toEqual([false, false, true, true, true]);
      expect(presenter.stats.presents).toBe(3);
      expect(log.textures).toHaveLength(3);
    });

    it('leaves configure accounting and the error itself as they were: the configure before a failed acquisition still counts', () => {
      const { presenter, log } = failing(1);
      let thrown: unknown;
      try {
        presenter.gpuTexture(deviceA, 8, 4);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe('device lost while acquiring');
      expect(presenter.stats.configurations).toBe(1);
      // a new size configures again, whether or not an earlier acquisition failed
      presenter.gpuTexture(deviceA, 16, 2);
      expect(presenter.stats).toEqual({ context: 'webgpu', presents: 1, configurations: 2 });
      expect(log.configures).toHaveLength(2);
    });

    it('a 2D put that throws is not a present either, and one that works still counts once', () => {
      const { canvas, log } = fakeCanvas();
      const ctx = canvas.getContext('2d') as { putImageData(...args: unknown[]): void };
      const put = ctx.putImageData.bind(ctx);
      let fail = true;
      ctx.putImageData = (...args) => {
        if (fail) throw new Error('canvas lost');
        put(...args);
      };
      const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
      expect(() => presenter.present2d(new Float32Array(4), 1, 1)).toThrow('canvas lost');
      expect(presenter.stats.presents).toBe(0);
      fail = false;
      expect(presenter.present2d(new Float32Array(4), 1, 1)).toBe(true);
      expect(presenter.stats).toEqual({ context: '2d', presents: 1, configurations: 0 });
      expect(log.puts).toHaveLength(1);
    });

    it('the plain 2D path is unchanged', () => {
      const { canvas, log } = fakeCanvas();
      const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
      expect(presenter.present2d(new Float32Array(4), 1, 1)).toBe(true);
      expect(presenter.stats).toEqual({ context: '2d', presents: 1, configurations: 0 });
      expect(log.puts).toHaveLength(1);
    });
  });

  it('dispose unconfigures a WebGPU canvas', () => {
    const { canvas, log } = fakeCanvas();
    const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
    presenter.gpuTexture(deviceA, 2, 1);
    presenter.dispose();
    expect(log.unconfigures).toBe(1);
  });
});
