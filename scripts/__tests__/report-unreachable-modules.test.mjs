import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

// Each test spawns node, which reads and scans every tracked file under src (about a second on the
// machine this was written on); the guard in suite-budgets.test.mjs wants a floor well above Vitest's
// 5 s default for a suite that is bounded by spawn cost.
vi.setConfig({ testTimeout: 15_000 });

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'report-unreachable-modules.mjs');
const run = (...args) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/**
 * The command against this repository's own tree. It is a report: it exits 0, and the output names
 * modules this repository is known to hold unwired (PEWORK-174), so a regression in the walk shows
 * as those modules vanishing from it. The assertions are on shape and on a few stable members, not
 * on the whole list, which changes as modules get wired.
 */
describe('report-unreachable-modules', () => {
  it('prints a summary and exits 0 by default', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /^\d+ production modules under src, entry src\/main\.tsx: \d+ unreachable, \d+ unexplained; \d+ more supply only types\.$/m
    );
  });

  it('emits JSON with the entry, the rows and the type-only modules', () => {
    const result = run('--json');
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.entry).toBe('src/main.tsx');
    expect(report.scanned).toBeGreaterThan(100);
    expect(Array.isArray(report.unreachable)).toBe(true);
    for (const row of report.unreachable) {
      expect(['orphan', 'deadParent']).toContain(row.kind);
      expect(typeof row.file).toBe('string');
      expect(row).toHaveProperty('parked');
    }
    // The entry and a module the app plainly uses are never listed.
    const files = report.unreachable.map((row) => row.file);
    expect(files).not.toContain('src/main.tsx');
    expect(files).not.toContain('src/filters/gaussian.ts');
  });

  it('fails with --fail-on-unexplained while an unwired module is not parked', () => {
    const report = JSON.parse(run('--json').stdout);
    const unexplained = report.unreachable.filter((row) => !row.parked);
    expect(run('--fail-on-unexplained').status).toBe(unexplained.length > 0 ? 1 : 0);
  });

  it('refuses an entry that is not a tracked source file', () => {
    expect(run('--entry', 'src/does-not-exist.tsx').status).not.toBe(0);
  });

  it('refuses an option without its value', () => {
    expect(run('--entry').status).not.toBe(0);
  });
});
