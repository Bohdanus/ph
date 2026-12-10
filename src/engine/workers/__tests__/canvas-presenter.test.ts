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

  it('dispose unconfigures a WebGPU canvas', () => {
    const { canvas, log } = fakeCanvas();
    const presenter = new CanvasPresenter(canvas, 'bgra8unorm');
    presenter.gpuTexture(deviceA, 2, 1);
    presenter.dispose();
    expect(log.unconfigures).toBe(1);
  });
});
