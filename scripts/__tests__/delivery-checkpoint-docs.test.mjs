import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const read = (path) => readFileSync(resolve(import.meta.dirname, '../..', path), 'utf8').replace(/\s+/g, ' ');
const agents = read('AGENTS.md');
const guide = read('docs/ORCHESTRATION.md');
const checkpoint = guide.slice(
  guide.indexOf('### Delivery checkpoint'),
  guide.indexOf('## Choosing the delivery route')
);

describe('delivery checkpoint instructions', () => {
  it('sends the repository rules to the checkpoint', () => {
    expect(agents).toContain('(docs/ORCHESTRATION.md#delivery-checkpoint)');
  });

  it.each(['eligible implementation', 'independent review', 'same-PR repair', 'qualified publication'])(
    'has the worker weigh %s',
    (lane) => {
      expect(checkpoint).toContain(lane);
    }
  );

  it('does not count waiting or blocked work as demand', () => {
    expect(checkpoint).toMatch(
      /An unfinished, root-held or stacked-parent-pending draft, a blocked item, one that only waits for CI[^.]*are not demand\./
    );
  });

  it('counts a handed-off finished draft and a publication handoff, without publishing a draft', () => {
    expect(checkpoint).toContain('A finished draft explicitly handed off for review is');
    expect(checkpoint).toContain('never published while a draft');
    expect(checkpoint).toContain('Preparing a publication handoff is delivery work too');
    expect(checkpoint).toContain('only waits for CI or for the authorized publisher');
    expect(guide).toMatch(
      /confirms that a CI run covers that head and that it is the full qualifying run, or records\s+why none does/
    );
  });

  it('grants no new publishing or claim rights', () => {
    expect(checkpoint).toContain('Use the guarded route only if this session is already authorized for it');
    expect(checkpoint).toContain('A merge on GitHub is not delivery');
    expect(checkpoint).toContain('take over another claim');
  });

  it('never sends a worker straight from a recorded PR to new implementation', () => {
    for (const text of [agents, guide]) expect(text).not.toMatch(/take the next eligible task/i);
  });
});
