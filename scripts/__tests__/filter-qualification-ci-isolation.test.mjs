import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * PEWORK-1029: GitHub CI is CPU-only (its WebGL2 is SwiftShader), so GPU qualification and the stress ladder
 * are ON-DEMAND LOCAL runs. Whether CI ever runs them, and on what machine, is an owner decision (ADR 0011),
 * not something a workflow edit should slip in. This pins that no file under .github/ (workflows, composite
 * and reusable actions, anything a workflow can call) names any of them, and that no package.json script
 * other than the three owner commands does (so a CI-run script cannot reach them through `npm run`).
 */
const ROOT = resolve(import.meta.dirname, '../..');
const GITHUB = join(ROOT, '.github');

/** The three owner commands, the only scripts allowed to name the qualification and stress entry points. */
const OWNER_SCRIPTS = Object.freeze(['qualify:filters:local', 'qualify:filters:check', 'stress:filters']);

const LOCAL_ONLY_NAMES = Object.freeze([
  'filter-stress',
  'PH_STRESS',
  'stress:filters',
  'qualify:filters',
  'qualify-filters',
  'PH_FILTER_QUALIFY',
  'playwright.filters-gpu.config',
  'playwright.bench.config',
  'e2e/bench',
  'filters-gpu',
]);

/** The names from `names` that `text` mentions. */
function localOnlyMentions(text, names = LOCAL_ONLY_NAMES) {
  return names.filter((name) => text.includes(name));
}

/** Every file below `dir`, repo-relative. */
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [relative(ROOT, full).split('\\').join('/')];
  });

describe('nothing under .github runs filter qualification or stress', () => {
  const files = walk(GITHUB);

  it('finds the workflows and the other files to check', () => {
    expect(files).toContain('.github/workflows/ci.yml');
    expect(files.some((file) => !file.startsWith('.github/workflows/'))).toBe(true);
  });

  for (const file of files) {
    it(`${file} mentions none of the local-only names`, () => {
      expect(localOnlyMentions(readFileSync(join(ROOT, file), 'utf8'))).toEqual([]);
    });
  }

  it('the matcher sees each name (a planted mention is caught)', () => {
    for (const name of LOCAL_ONLY_NAMES) expect(localOnlyMentions(`run: npm run x ${name} y`)).toContain(name);
    expect(localOnlyMentions('run: npm run test:e2e')).toEqual([]);
  });
});

describe('no package.json script but the owner commands names the qualification or the stress run', () => {
  // `playwright.bench.config` and `e2e/bench` are the existing bench's own; only the new names are pinned here.
  const NEW_NAMES = LOCAL_ONLY_NAMES.filter((name) => name !== 'playwright.bench.config' && name !== 'e2e/bench');
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;

  it('has the three owner commands', () => {
    for (const name of OWNER_SCRIPTS) expect(scripts[name]).toEqual(expect.any(String));
  });

  it('no other script mentions them', () => {
    const offenders = Object.entries(scripts)
      .filter(([name]) => !OWNER_SCRIPTS.includes(name))
      .filter(([name, command]) => localOnlyMentions(`${name} ${command}`, NEW_NAMES).length > 0)
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });

  it('a planted script is caught (control)', () => {
    expect(localOnlyMentions('npm run stress:filters', NEW_NAMES)).toEqual(['stress:filters']);
    expect(localOnlyMentions('node scripts/qualify-filters.mjs check', NEW_NAMES)).toEqual(['qualify-filters']);
  });
});
