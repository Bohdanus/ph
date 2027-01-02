import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { scanAllocationSource, scanAllocationTree } from './allocation-scanner.ts';

describe('report-only allocation inventory', () => {
  it('finds supported calls, constructors, aliases, and backing dimension writes', () => {
    const sites = scanAllocationSource(
      'src\\fixture.ts',
      `
      function allocate(ctx: CanvasRenderingContext2D) {
        const canvas = new globalThis['OffscreenCanvas'](192, 96);
        document['createElement']('CANVAS');
        canvas['width'] = actualSourceWidth;
        canvas.height += 2;
        ++canvas.height;
        globalThis.createImageBitmap(canvas);
        canvas.transferToImageBitmap();
        ctx['createImageData'](20, 20);
        ctx.getImageData(0, 0, canvas.width, canvas.height);
        new self.ImageDecoder(options);
        new ImageData(2, 2);
        new Uint8ClampedArray(canvas.width * canvas.height * 4);
        gl.texImage2D(...args);
        new Worker(url);
        const bitmapFactory = window['createImageBitmap'];
        const Offscreen = globalThis.OffscreenCanvas;
        return bitmapFactory;
      }
    `
    );
    expect(sites.map(({ primitive }) => primitive)).toEqual([
      'canvas-constructor',
      'canvas-element',
      'dimension-write-candidate',
      'dimension-write-candidate',
      'dimension-write-candidate',
      'bitmap',
      'bitmap',
      'image-data',
      'image-readback',
      'native-decoder',
      'image-data',
      'typed-storage',
      'gpu-storage-candidate',
      'worker',
      'allocation-alias',
      'allocation-alias',
    ]);
    expect(sites.every(({ file, symbol }) => file === 'src/fixture.ts' && symbol === 'allocate')).toBe(true);
    expect(sites[0]).toMatchObject({ line: 3, column: 24 });
  });

  it('separates static codec imports from type-only imports and ignores unsupported dynamic access', () => {
    const sites = scanAllocationSource(
      'src/fixture.tsx',
      `
      import type { Psd } from 'ag-psd';
      export type { Other } from 'ag-psd';
      type Existing = OffscreenCanvas;
      const text = "ctx.getImageData(), new Image(), canvas.width = 3";
      // new OffscreenCanvas(2, 2)
      const marker = <canvas width={96} height={48} />;
      const geometry = { width: 10, height: 12 };
      const width = geometry.width;
      const equal = canvas.width === 96;
      const even = canvas[dimension];
      ctx[dynamicName](0, 0);
      import { readPsd } from 'ag-psd';
      import('ag-psd');
    `
    );
    expect(sites).toMatchObject([
      { primitive: 'codec-import', symbol: '<module>', line: 13 },
      { primitive: 'codec-import', symbol: '<module>', line: 14 },
    ]);
  });

  it('exposes renamed and relocated candidate sites despite identical aggregate counts', () => {
    const source = 'function stage(canvas: OffscreenCanvas) { canvas.width = 3; }';
    const initial = scanAllocationSource('src/photo.ts', source);
    expect(initial).toHaveLength(1);
    expect(scanAllocationSource('src/photo.ts', source.replace('stage', 'grow'))).not.toEqual(initial);
    expect(scanAllocationSource('src/photo.ts', '\n' + source)).not.toEqual(initial);
  });

  it('keeps fixed and source-sized allocations visible without treating display size as a backing bound', () => {
    const sites = scanAllocationSource(
      'src/preview.tsx',
      `
      const fixedPreview = () => new OffscreenCanvas(2, 1);
      function sourcePreview(width: number, height: number) {
        const backing = new OffscreenCanvas(width, height);
        return <canvas className="w-24 h-12" />;
      }
      `
    );
    expect(sites.map(({ symbol, primitive }) => [symbol, primitive])).toEqual([
      ['fixedPreview', 'canvas-constructor'],
      ['sourcePreview', 'canvas-constructor'],
    ]);
  });

  it('scans only production TS and TSX in sorted path order regardless of file creation order', () => {
    const root = mkdtempSync(join(tmpdir(), 'allocation-scan-'));
    try {
      mkdirSync(join(root, 'src', '__tests__'), { recursive: true });
      const names = ['z.ts', 'skip.test.ts', 'skip.d.ts', 'skip.js', '__tests__/skip.ts', 'a.tsx'];
      for (const name of names) writeFileSync(join(root, 'src', name), 'new OffscreenCanvas(4, 3)');
      expect(scanAllocationTree(root).map(({ file }) => file)).toEqual(['src/a.tsx', 'src/z.ts']);
      for (const name of names) rmSync(join(root, 'src', name));
      for (const name of names.reverse()) writeFileSync(join(root, 'src', name), 'new OffscreenCanvas(4, 3)');
      expect(scanAllocationTree(root).map(({ file }) => file)).toEqual(['src/a.tsx', 'src/z.ts']);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
