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
const statements = (text) => text.split(/(?<=[.!?])\s+/);
const hasStatement = (text, patterns) =>
  statements(text).some((statement) => patterns.every((pattern) => pattern.test(statement)));
const hasQualifyingExactHeadRun = (statement) =>
  /(?:\\b(?:qualifying|qualified|full|required)\\b[^.!?]{0,20}\\b(?:PR\\s+)?CI\\s+(?:run|trigger)\\b[^.!?]{0,45}\\b(?:covers?|tests?|is scheduled for)\\b[^.!?]{0,25}\\b(?:that|the exact)\\s+head\\b|\\b(?:that|the exact)\\s+head\\b[^.!?]{0,45}\\b(?:is|was) covered by\\b[^.!?]{0,20}\\b(?:qualifying|qualified|full|required)\\b[^.!?]{0,20}\\b(?:PR\\s+)?CI\\s+(?:run|trigger)\\b)/i.test(statement);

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
    expect(
      hasStatement(checkpoint, [
        /unfinished[^.]*draft/i,
        /blocked item/i,
        /only waits for CI/i,
        /not demand/i,
      ])
    ).toBe(true);
  });

  it('counts a handed-off finished draft and a publication handoff, without publishing a draft', () => {
    expect(checkpoint).toContain('A finished draft explicitly handed off for review is');
    expect(checkpoint).toContain('never published while a draft');
    expect(checkpoint).toContain('Preparing a publication handoff is delivery work too');
  });

  it('grants no new publishing or claim rights', () => {
    expect(checkpoint).toContain('Use the guarded route only if this session is already authorized for it');
    expect(checkpoint).toContain('A merge on GitHub is not delivery');
    expect(checkpoint).toContain('take over another claim');
  });

  it('separates actionable handoff preparation from publisher-only waiting', () => {
    expect(
      hasStatement(checkpoint, [/handoff/i, /prepar(?:e|ing|ation)/i, /delivery work/i])
    ).toBe(true);

    const publisherWait = statements(checkpoint).find((statement) =>
      /only waits?[^.]*authorized publisher/i.test(statement)
    );
    expect(Boolean(publisherWait)).toBe(true);
    expect(
      /\\b(?:are|is) not (?:review )?demand\\b|\\bdo not count toward (?:review )?demand\\b|\\bnot counted as (?:review )?demand\\b|\\bexcluded from (?:review )?demand\\b/i.test(
        publisherWait ?? ''
      )
    ).toBe(true);
    expect(/\\b(?:is|are|counts? as|counts? toward) (?:review )?demand\\b/i.test(publisherWait ?? '')).toBe(false);
  });

  it('ties the ready transition to a qualifying exact-head CI run and records why none was triggered', () => {
    const readyStatement = statements(guide).find(
      (statement) => /exact head/i.test(statement) && /marks? it ready/i.test(statement)
    );
    expect(Boolean(readyStatement)).toBe(true);
    expect(/confirm(?:s)?[^.!?]{0,40}\\bCI\\s+(?:run|trigger)\\b/i.test(readyStatement ?? '')).toBe(true);
    expect(/records? why none does/i.test(readyStatement ?? '')).toBe(true);
    expect(/without waiting for (?:the )?result/i.test(readyStatement ?? '')).toBe(true);
    expect(hasQualifyingExactHeadRun(readyStatement ?? '')).toBe(true);
  });

  it('never sends a worker straight from a recorded PR to new implementation', () => {
    for (const text of [agents, guide]) expect(text).not.toMatch(/take the next eligible task/i);
  });
});