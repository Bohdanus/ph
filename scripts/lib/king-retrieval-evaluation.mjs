// Fixed synthetic evaluation cases. IDs and expected results are fixture data,
// never inferred from the retrieval implementation.
export const KING_R1_INTENTS = Object.freeze([
  {
    name: 'exact work',
    group: 'exact',
    query: '',
    exact: { source: 'work_items', kind: 'code', value: 'PEWORK-1' },
    relevant: ['work_items:1'],
    critical: ['work_items:1'],
  },
  {
    name: 'exact archive document',
    group: 'exact',
    query: '',
    exact: { source: 'documents', kind: 'id', value: '1' },
    relevant: ['documents:1'],
    critical: ['documents:1'],
  },
  {
    name: 'exact direct message',
    group: 'exact',
    query: '',
    exact: { source: 'messages', kind: 'code', value: 'PEMSG-1' },
    relevant: ['messages:1'],
    critical: ['messages:1'],
  },
  { name: 'lexical crop', group: 'lexical', query: 'crop', relevant: ['documents:2', 'work_items:1'] },
  { name: 'lexical history', group: 'lexical', query: 'history', relevant: ['decisions:1', 'work_items:1'] },
  { name: 'lexical export', group: 'lexical', query: 'export', relevant: ['documents:3'] },
  { name: 'ambiguous frame', group: 'ambiguous', query: 'frame', relevant: ['documents:2'] },
  { name: 'ambiguous recovery', group: 'ambiguous', query: 'recovery', relevant: ['decisions:1'] },
  { name: 'ambiguous tool', group: 'ambiguous', query: 'tool', relevant: ['documents:3', 'work_items:1'] },
  {
    name: 'direct alert',
    group: 'direct/old/negative',
    query: '',
    exact: { source: 'messages', kind: 'id', value: '1' },
    relevant: ['messages:1'],
    critical: ['messages:1'],
  },
  {
    name: 'old broadcast',
    group: 'direct/old/negative',
    query: 'oldalert',
    relevant: ['messages:4'],
    critical: ['messages:4'],
  },
  {
    name: 'excluded exact',
    group: 'direct/old/negative',
    query: '',
    exact: { source: 'documents', kind: 'id', value: '4' },
    relevant: [],
    critical: [],
  },
]);

export function scoreKingRetrieval({ expected, critical = [], returned, complete, rawBytes, compactBytes }) {
  const relevant = new Set(expected);
  const hits = new Set(returned);
  if (hits.size !== returned.length) throw new Error('Duplicate result');
  const matched = [...hits].filter((id) => relevant.has(id)).length;
  return {
    complete,
    recall: relevant.size ? matched / relevant.size : null,
    precision: hits.size ? matched / hits.size : null,
    criticalMisses: critical.filter((id) => !hits.has(id)),
    rawBytes,
    compactBytes,
  };
}
