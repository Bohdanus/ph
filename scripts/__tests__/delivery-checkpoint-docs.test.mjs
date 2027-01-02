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
const hasNonDemandPublisherWait = (text) => {
  const publisherWait = statements(text).find((statement) =>
    /only waits?[^.]*authorized publisher/i.test(statement)
  );
  if (!publisherWait) return false;
  const noDemand =
    /\b(?:are|is) not (?:review )?demand\b|\bdo not count toward (?:review )?demand\b|\bnot counted as (?:review )?demand\b|\bexcluded from (?:review )?demand\b/i.test(publisherWait);
  const positiveDemand =
    /\b(?:is|are|counts? as|counts? toward) (?:review )?demand\b/i.test(publisherWait);
  return noDemand && !positiveDemand;
};
const hasQualifyingExactHeadRun = (statement) =>
  /\b(?:(?:qualifying|qualified|full|required)\s+){1,2}(?:PR\s+)?CI\s+(?:run|trigger)\s+(?:(?:that|which)\s+)?(?:covers?|tests?)\s+(?:that|the exact)\s+head\b|\b(?:(?:qualifying|qualified|full|required)\s+){1,2}(?:PR\s+)?CI\s+(?:run|trigger)\s+(?:(?:that|which)\s+)?is\s+scheduled for\s+(?:that|the exact)\s+head\b|\b(?:that|the exact)\s+head\s+(?:is|was)\s+covered by\s+(?:(?:a|an|the)\s+)?(?:(?:qualifying|qualified|full|required)\s+){1,2}(?:PR\s+)?CI\s+(?:run|trigger)\b/i.test(statement);
const hasNoRunReasonAlternative = (statement) => {
  const reason = /\brecords? why none does\b/i.exec(statement);
  if (!reason) return false;
  const before = statement.slice(0, reason.index);
  return /(?:(?:qualifying|qualified|full|required)\s+){1,2}(?:PR\s+)?CI\s+(?:run|trigger)\s+(?:(?:that|which)\s+)?(?:covers?|tests?)\s+(?:that|the exact)\s+head\s*,?\s*(?:or|otherwise)\s*$/i.test(before) ||
    /(?:that|the exact)\s+head\s+(?:is|was) covered by\s+(?:(?:a|an|the)\s+)?(?:(?:qualifying|qualified|full|required)\s+){1,2}(?:PR\s+)?CI\s+(?:run|trigger)\s*,?\s*(?:or|otherwise)\s*$/i.test(before);
};

const hasCustodyAuthority = (statement) =>
  /\bwhoever holds (?:its|the) custody\b|\bauthori[sz]ed custodian\b|\bcustodian holding (?:its|the) custody\b/i.test(statement);

const hasCompleteReviewedHead = (statement) =>
  /\bexact head is complete and reviewed\b/i.test(statement);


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

    expect(hasNonDemandPublisherWait(checkpoint)).toBe(true);
  });

  it('does not treat a contradicted publisher-only wait as idle demand', () => {
    expect(hasNonDemandPublisherWait('A lane that only waits for an authorized publisher is not demand.')).toBe(true);
    expect(hasNonDemandPublisherWait('A lane that only waits for an authorized publisher is demand.')).toBe(false);
    expect(
      hasNonDemandPublisherWait(
        'A lane that only waits for an authorized publisher is not demand but counts toward demand.'
      )
    ).toBe(false);
  });

  it('binds qualification to the exact CI run or trigger that covers the head', () => {
    expect(hasQualifyingExactHeadRun('a full qualifying CI run covers that head')).toBe(true);
    expect(hasQualifyingExactHeadRun('the exact head was covered by a qualifying PR CI run')).toBe(true);
    expect(hasQualifyingExactHeadRun('a required CI trigger is scheduled for that head')).toBe(true);
    expect(hasQualifyingExactHeadRun('a qualifying CI is generally required; a PR CI run covers that head')).toBe(false);
    expect(hasQualifyingExactHeadRun('the full CI checklist is required; a PR CI run covers that head')).toBe(false);
    expect(hasQualifyingExactHeadRun('a full qualifying CI run is needed and a separate CI run covers that head')).toBe(false);
  });

  it('requires the authorized custody holder to make the ready transition', () => {
    expect(hasCustodyAuthority('whoever holds its custody marks it ready')).toBe(true);
    expect(hasCustodyAuthority('the owner marks the exact head ready')).toBe(false);
  });

  it('requires the exact head to be complete and reviewed before ready', () => {
    expect(
      hasCompleteReviewedHead('Once an exact head is complete and reviewed, its custodian marks it ready.')
    ).toBe(true);
    expect(hasCompleteReviewedHead('Once an exact head is ready, the custodian confirms a CI run.')).toBe(false);
  });

  it('keeps the no-run explanation as an alternative to a qualifying run', () => {
    expect(
      hasNoRunReasonAlternative(
        'The full qualifying CI run covers that head, or records why none does.'
      )
    ).toBe(true);
    expect(
      hasNoRunReasonAlternative(
        'The full qualifying CI run covers that head, but records why none does.'
      )
    ).toBe(false);
    expect(
      hasNoRunReasonAlternative(
        'The full qualifying CI run covers that head and records why none does.'
      )
    ).toBe(false);
  });

  it('ties the ready transition to a qualifying exact-head CI run and records why none was triggered', () => {
    const readyStatement = statements(guide).find(
      (statement) => /exact head/i.test(statement) && /marks? it ready/i.test(statement)
    );
    expect(Boolean(readyStatement)).toBe(true);
    expect(hasCompleteReviewedHead(readyStatement ?? '')).toBe(true);
    expect(hasCustodyAuthority(readyStatement ?? '')).toBe(true);
    expect(/confirm(?:s)?[^.!?]{0,40}\bCI\s+(?:run|trigger)\b/i.test(readyStatement ?? '')).toBe(true);
    expect(/records? why none does/i.test(readyStatement ?? '')).toBe(true);
    expect(/without waiting for (?:the )?result/i.test(readyStatement ?? '')).toBe(true);
    expect(hasQualifyingExactHeadRun(readyStatement ?? '')).toBe(true);
    expect(hasNoRunReasonAlternative(readyStatement ?? '')).toBe(true);
  });

  it('never sends a worker straight from a recorded PR to new implementation', () => {
    for (const text of [agents, guide]) expect(text).not.toMatch(/take the next eligible task/i);
  });
});