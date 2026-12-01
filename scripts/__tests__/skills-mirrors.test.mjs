import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const skillMirrors = [
  ['.skills/adr-tracking.md', '.kilo/skills/adr-tracking/SKILL.md'],
  ['.skills/main-branch-sync.md', '.kilo/skills/main-branch-sync/SKILL.md'],
  ['.skills/pipeline-health.md', '.kilo/skills/pipeline-health/SKILL.md'],
];

describe('tracked Kilo skill copies', () => {
  it.each(skillMirrors)('%s matches its Kilo runtime copy', (canonicalPath, runtimePath) => {
    expect(readFileSync(resolve(REPO_ROOT, runtimePath), 'utf8')).toBe(
      readFileSync(resolve(REPO_ROOT, canonicalPath), 'utf8')
    );
  });
});
