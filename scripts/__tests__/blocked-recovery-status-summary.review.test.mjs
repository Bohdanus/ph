// Pure gap tests for the prepared-merge status verdict (PEWORK-1405): no filesystem, subprocess, network or
// environment access.
//
// What each case pins (a change to the production line named here makes the case fail):
//  - the independent unmerged-path probe:      `unmerged.length > 0` in classifyMergeBlock
//  - nothing staged at all (a merge whose result equals HEAD): `conflicts + dirtyTracked + untracked > total`
//  - a total and a count that are equal but not counts:        the `isCount` test of `total` in readStatusSummary
//  - a display exactly one row longer than the total:          `entries.length > total` in readStatusSummary
//  - categories exceeding the total by exactly one:            `conflicts + dirtyTracked + untracked > total`
import { describe, expect, it } from 'vitest';

import { BLOCK_KINDS, classifyMergeBlock, summarizeFullStatus } from '../lib/landing/blocked-recovery.mjs';

const pins = { mainSha: 'a'.repeat(40), incomingSha: 'b'.repeat(40), treeSha: 'c'.repeat(40) };
const facts = { head: pins.mainSha, mergeHeads: [pins.incomingSha], indexMatchesTree: true };
const mergeState = (extra = {}) => ({
  branch: 'main',
  operations: [{ operation: 'merge', marker: 'MERGE_HEAD' }],
  dirty: true,
  statusEntries: ['M  feature.txt', 'A  other.txt'],
  statusEntryCount: 2,
  unmerged: [],
  ...extra,
});
const stagedRows = (count) =>
  Array.from({ length: count }, (_, index) => `A  lane/f${String(index + 1).padStart(3, '0')}.txt`);
/** The state mainGitState builds: the summary comes from the whole list, then the display is capped at 100. */
const cappedState = (rows, extra = {}) =>
  mergeState({
    statusEntries: rows.slice(0, 100),
    statusEntryCount: rows.length,
    statusSummary: summarizeFullStatus(rows),
    ...extra,
  });

describe('prepared merge status verdicts left open by the first PEWORK-1405 suite', () => {
  it.each([0, 1, 100, 137])(
    'refuses on the unmerged-path probe alone when no status row and no summary count shows a conflict (%i staged)',
    (count) => {
      const rows = stagedRows(count);
      const result = classifyMergeBlock(cappedState(rows, { unmerged: ['lane/f001.txt'] }), facts, pins);
      expect(result).toMatchObject({ kind: BLOCK_KINDS.CONFLICTED_MERGE, recoverable: false, signature: null });
      expect(result.detail).toContain('1 unmerged');
    }
  );

  it('recognises a clean prepared merge that stages nothing, through the summary and through the old shape', () => {
    const clean = classifyMergeBlock(cappedState([]), facts, pins);
    expect(clean).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: true });
    expect(clean.signature).toBe(pins.mainSha + ':' + pins.incomingSha + ':' + pins.treeSha);
    const oldShape = mergeState({ statusEntries: [], statusEntryCount: 0 });
    expect(classifyMergeBlock(oldShape, facts, pins)).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD });
  });

  it.each([
    ['a numeric string', '137'],
    ['a fraction', 137.5],
    ['a negative number', -1],
    ['infinity', Number.POSITIVE_INFINITY],
    ['a number beyond the safe integers', 2 ** 53],
  ])('does not trust a summary whose total and the recorded count are the same value, %s', (_name, bad) => {
    const rows = stagedRows(137);
    const state = cappedState(rows, {
      statusEntryCount: bad,
      statusSummary: { ...summarizeFullStatus(rows), total: bad },
    });
    const result = classifyMergeBlock(state, facts, pins);
    expect(result).toMatchObject({ recoverable: false, signature: null });
    expect(result.kind).not.toBe(BLOCK_KINDS.CLEAN_MERGE_HEAD);
  });

  it('refuses a status display that is exactly one row longer than the summary total', () => {
    const state = mergeState({
      statusEntries: stagedRows(41),
      statusEntryCount: 40,
      statusSummary: { complete: true, total: 40, conflicts: 0, dirtyTracked: 0, untracked: 0 },
    });
    expect(classifyMergeBlock(state, facts, pins)).toMatchObject({
      kind: BLOCK_KINDS.OTHER,
      recoverable: false,
      signature: null,
    });
  });

  it('labels a summary whose categories exceed its total by one as unverifiable, not as a dirty merge', () => {
    const rows = stagedRows(137);
    const state = cappedState(rows, {
      statusSummary: { complete: true, total: 137, conflicts: 0, dirtyTracked: 0, untracked: 138 },
    });
    const result = classifyMergeBlock(state, facts, pins);
    expect(result).toMatchObject({ kind: BLOCK_KINDS.OTHER, recoverable: false, signature: null });
    expect(result.detail).toContain('exceed');
  });
});
