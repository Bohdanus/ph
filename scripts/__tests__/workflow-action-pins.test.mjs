import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKFLOWS = join(import.meta.dirname, '..', '..', '.github', 'workflows');

describe('workflow action pins (PEWORK-521)', () => {
  it('pins every external action to a full commit SHA, never a movable tag', () => {
    const loose = [];
    for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))) {
      readFileSync(join(WORKFLOWS, file), 'utf8')
        .split('\n')
        .forEach((line, index) => {
          const match = /^\s*-?\s*uses:\s*([^\s#]+)/.exec(line);
          if (!match || match[1].startsWith('./') || match[1].startsWith('docker://')) return;
          if (!/@[0-9a-f]{40}$/.test(match[1])) loose.push(`${file}:${index + 1} ${match[1]}`);
        });
    }
    expect(loose).toEqual([]);
  });
});
