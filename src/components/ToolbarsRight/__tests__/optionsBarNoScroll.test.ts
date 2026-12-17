import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// UI-POLISH rule R1: an options-bar panel never scrolls on its own. Overflow is the bar's job
// (`ToolbarHorizontal`: a More panel for a mouse, sideways scroll for touch), so a panel row must not
// carry `overflow-x-auto`. Dropdown and popover lists may scroll; they are listed here by file.
const ROOT = join(__dirname, '..');
const POPOVER_FILES = new Set(['Text/FontSelect.tsx', 'Lasso/FeatherMagneticLasso.tsx']);

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return /\.tsx$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });

describe('options bar panels', () => {
  it('have no horizontal scroll container of their own', () => {
    const offenders = sources(ROOT)
      .filter((file) => !POPOVER_FILES.has(relative(ROOT, file)))
      .filter((file) => /overflow-x-(auto|scroll)/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });

  it('the scan sees the panels (not vacuous)', () => {
    expect(sources(ROOT).length).toBeGreaterThan(30);
  });
});
