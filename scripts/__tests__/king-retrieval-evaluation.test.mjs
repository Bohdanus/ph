import { describe, expect, it } from 'vitest';
import { KING_R1_INTENTS, scoreKingRetrieval } from '../lib/king-retrieval-evaluation.mjs';

describe('King R1 frozen evaluation', () => {
  it('pins twelve independent intents and measures omissions separately from precision', () => {
    expect(KING_R1_INTENTS).toHaveLength(12);
    expect(new Set(KING_R1_INTENTS.map((x) => x.name)).size).toBe(12);
    for (const group of ['exact', 'lexical', 'ambiguous', 'direct/old/negative']) {
      expect(KING_R1_INTENTS.filter((x) => x.group === group)).toHaveLength(3);
    }
    expect(
      scoreKingRetrieval({
        expected: ['messages:1', 'documents:1'],
        critical: ['messages:1'],
        returned: ['documents:1', 'documents:2'],
        complete: true,
        rawBytes: 1000,
        compactBytes: 100,
      })
    ).toMatchObject({ recall: 0.5, precision: 0.5, criticalMisses: ['messages:1'] });
    expect(() => scoreKingRetrieval({ expected: [], returned: ['a', 'a'] })).toThrow();
  });
});
