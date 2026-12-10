import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const NOT_INSTALLED_IN_KILO = new Set(['codex-chat-history']);
const canonicalSkills = readdirSync(resolve(REPO_ROOT, '.skills'), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
  .map((entry) => entry.name.slice(0, -'.md'.length))
  .filter((name) => !NOT_INSTALLED_IN_KILO.has(name))
  .sort();

describe('tracked Kilo skill copies', () => {
  it.each(canonicalSkills)('%s matches its Kilo runtime copy byte-for-byte', (name) => {
    expect(readFileSync(resolve(REPO_ROOT, `.kilo/skills/${name}/SKILL.md`))).toEqual(
      readFileSync(resolve(REPO_ROOT, `.skills/${name}.md`))
    );
  });

  it('keeps the Codex-only history skill out of Kilo', () => {
    expect(existsSync(resolve(REPO_ROOT, '.kilo/skills/codex-chat-history'))).toBe(false);
  });

  it('keeps the Kilo loose-end scanner aligned with its canonical implementation', () => {
    expect(readFileSync(resolve(REPO_ROOT, '.kilo/skills/chat-loose-end-scan/scan.py'))).toEqual(
      readFileSync(resolve(REPO_ROOT, '.skills/chat-loose-end-scan/scan.py'))
    );
  });
});
