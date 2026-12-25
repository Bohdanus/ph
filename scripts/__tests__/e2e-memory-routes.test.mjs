import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { guardPlaywrightExecution } from '../lib/e2e-memory-config-guard.mjs';
import { verifyE2eMemoryCap } from '../lib/e2e-memory-cap.mjs';

vi.mock('../lib/e2e-memory-cap.mjs', () => ({ verifyE2eMemoryCap: vi.fn() }));

const normalizeWorkflowText = (text) => text.replace(/\r\n/g, '\n');

describe('E2E memory boundary integration', () => {
  it('checks test execution before config startup and permits inventory and inspection', () => {
    vi.mocked(verifyE2eMemoryCap).mockClear();
    guardPlaywrightExecution(['node', 'cli', 'test', '--list']);
    guardPlaywrightExecution(['node', 'pin-config', 'verify']);
    expect(verifyE2eMemoryCap).not.toHaveBeenCalled();
    guardPlaywrightExecution(['node', 'cli', 'test', '--workers=1']);
    expect(verifyE2eMemoryCap).toHaveBeenCalledOnce();
    guardPlaywrightExecution(['node', 'cli', 'test', '--list', '--ui']);
    expect(verifyE2eMemoryCap).toHaveBeenCalledTimes(2);
  });

  it('skips the cap only for a real Playwright --list flag', () => {
    const skipped = [
      ['test', '--list'],
      ['test', '--grep', 'foo', '--list'],
      ['test', '--grep=foo', '--list'],
      ['test', 'e2e/a.spec.ts', '--list'],
      ['test', '--workers', '1', '--list'],
      ['test', '--list', '--', 'e2e/a.spec.ts'],
    ];
    const checked = [
      ['test', '--grep-invert', '--list'],
      ['test', '-G', '--list'],
      ['test', '-xg', '--list'],
      ['test', '--output', '--list'],
      ['test', '--', '--list'],
      ['test', '--grep', '--list'],
      ['test', '-g', '--list'],
      ['test', '--project', '--list'],
      ['test', '-j', '--list'],
      ['test', '--grep', 'foo', '--list', '--ui'],
    ];
    for (const argv of skipped) {
      vi.mocked(verifyE2eMemoryCap).mockClear();
      guardPlaywrightExecution(['node', 'cli', ...argv]);
      expect(verifyE2eMemoryCap, argv.join(' ')).not.toHaveBeenCalled();
    }
    for (const argv of checked) {
      vi.mocked(verifyE2eMemoryCap).mockClear();
      guardPlaywrightExecution(['node', 'cli', ...argv]);
      expect(verifyE2eMemoryCap, argv.join(' ')).toHaveBeenCalledOnce();
    }
  });

  it('reads Windows CRLF workflow fixtures without weakening routing assertions', () => {
    const fixture = 'e2e-memory-receipt.json\r\nMemorySwapMax=0\r\n';
    expect(normalizeWorkflowText(fixture)).toContain('e2e-memory-receipt.json\n');
    expect(normalizeWorkflowText(fixture)).toContain('MemorySwapMax=0\n');
  });

  it('routes local, raw, benchmark and hosted runs through the supervisor', () => {
    const read = (file) => normalizeWorkflowText(readFileSync(new URL('../../' + file, import.meta.url), 'utf8'));
    expect(read('scripts/e2e-run.mjs')).toContain('./e2e-memory-cap.mjs');
    expect(read('scripts/e2e-run.mjs')).toContain('./e2e-run/cli.mjs');
    expect(read('scripts/e2e-run/index.mjs')).not.toContain('e2e-memory-cap.mjs');
    const scripts = JSON.parse(read('package.json')).scripts;
    expect(scripts['test:e2e:raw']).toContain('e2e-memory-cap.mjs');
    expect(scripts['test:e2e:raw']).toContain('e2e-playwright.mjs');
    expect(scripts['stress:filters']).toContain('e2e-playwright.mjs');
    expect(read('scripts/e2e-playwright.mjs')).toContain('resolvePlaywrightCli()');
    expect(scripts['stress:filters']).toContain('e2e-memory-cap.mjs');
    for (const file of ['playwright.config.ts', 'e2e/bench/playwright.bench.config.ts']) {
      expect(read(file)).toContain('guardPlaywrightExecution();');
    }
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/focused-e2e.yml']) {
      const workflow = read(file);
      expect(workflow).toContain('scripts/e2e-memory-cap.mjs');
      expect(workflow).toContain('scripts/lib/e2e-memory-cap.mjs');
      expect(workflow).toContain('e2e-cap/e2e-memory-cap.mjs" --receipt e2e-memory-receipt.json --');
      expect(workflow).toContain('e2e-memory-receipt.json\n');
      expect(workflow).toContain('MemorySwapMax=0');
    }
  });
});
