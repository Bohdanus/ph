import { describe, expect, it } from 'vitest';
import { TOOL_ACTION } from '../../util/constants.ts';
import { replaceFilterHistoryTail, type FilterHistoryTail } from '../filter-history-tail.ts';
import { createHistoryItem } from '../history-utils.ts';

const filter = (id: string, radius: number, layerId = 'layer') =>
  createHistoryItem(
    {
      actionName: TOOL_ACTION,
      layerId,
      args: { toolName: 'filter', stack: { radius } },
    },
    id
  );

const original = { entries: [filter('a', 1), filter('b', 2)], cursor: 1, branchRevision: 4 };
const tail: FilterHistoryTail = { entryId: 'b', layerId: 'layer', cursor: 1, branchRevision: 4 };

describe('replaceFilterHistoryTail', () => {
  it('replaces the owned entry without adding a step and advances the revision', () => {
    const next = replaceFilterHistoryTail(original, tail, filter('b', 3));
    expect(next?.cursor).toBe(1);
    expect(next?.branchRevision).toBe(5);
    expect(next?.entries.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(next?.entries[1]?.args).toEqual({ toolName: 'filter', stack: { radius: 3 } });
    expect(original.entries[1]?.args).toEqual({ toolName: 'filter', stack: { radius: 2 } });
  });

  it.each([
    { ...tail, entryId: 'other' },
    { ...tail, layerId: 'other' },
    { ...tail, cursor: 0 },
    { ...tail, branchRevision: 3 },
  ])('refuses a stale ownership token %o', (token) => {
    expect(replaceFilterHistoryTail(original, token, filter('b', 3))).toBeNull();
  });

  it('refuses redo branches, disabled entries and a different replacement identity', () => {
    expect(
      replaceFilterHistoryTail({ ...original, cursor: 0 }, { ...tail, cursor: 0, entryId: 'a' }, filter('a', 3))
    ).toBeNull();
    expect(
      replaceFilterHistoryTail(
        { ...original, entries: [original.entries[0]!, { ...original.entries[1]!, disabled: true }] },
        tail,
        filter('b', 3)
      )
    ).toBeNull();
    expect(replaceFilterHistoryTail(original, tail, filter('c', 3))).toBeNull();
  });
});
