// Fixed PostgreSQL query shapes. The caller must supply a verified actor and
// policy-derived ID allowlists through a trusted transport. No query accepts SQL.
export const KING_SOURCES = Object.freeze(['messages', 'work_items', 'decisions', 'documents']);
const fields = Object.freeze({
  messages: {
    title: 'subject',
    code: 'code',
    detail: [
      'id',
      'code',
      'from_agent_id',
      'to_kind',
      'to_agent_id',
      'to_pool',
      'kind',
      'subject',
      'body',
      'source',
      'legacy_notion_id',
      'legacy_url',
      'reply_to_code',
      'work_item_code',
      'pickup',
      'created_at',
    ],
  },
  work_items: {
    title: 'title',
    code: 'code',
    detail: [
      'id',
      'code',
      'title',
      'body',
      'state',
      'owner_agent_id',
      'claimed_until',
      'created_by',
      'source',
      'legacy_notion_id',
      'legacy_url',
      'created_at',
      'updated_at',
      'lane',
      'attempt',
      'dependencies',
      'evidence',
      'last_owner_response',
      'status_requested_at',
    ],
  },
  decisions: {
    title: 'title',
    code: 'code',
    detail: [
      'id',
      'code',
      'title',
      'body',
      'state',
      'authority',
      'approved_at',
      'superseded_by',
      'proposed_by',
      'created_at',
      'updated_at',
      'source_message_code',
      'legacy_notion_id',
      'legacy_url',
      'evidence',
    ],
  },
  documents: {
    title: 'title',
    code: null,
    detail: ['id', 'title', 'kind', 'body', 'legacy_notion_id', 'legacy_url', 'created_at', 'updated_at'],
  },
});
const hash = (expression) =>
  `pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((${expression})::text, 'UTF8')), 'hex')`;
const content = (source) =>
  `pg_catalog.jsonb_build_object(${fields[source].detail.map((field) => `'${field}', t.${field}`).join(', ')})`;
const audience = (source, param) =>
  `t.id = ANY(${param}::bigint[])` +
  (source === 'messages'
    ? " AND ((t.to_kind = 'agent' AND t.to_agent_id = $1::uuid) OR (t.to_kind = 'broadcast' AND t.from_agent_id <> $1::uuid))"
    : '');
const branches = KING_SOURCES.map((source, i) => {
  const f = fields[source];
  const allowed = audience(source, '$' + (i + 2));
  const exact = f.code
    ? `($8::text = 'id' AND t.id = $10::bigint OR $8::text = 'code' AND t.${f.code} = $9::text)`
    : "($8::text = 'id' AND t.id = $10::bigint)";
  return `SELECT '${source}'::text AS source, t.id, true AS exact, 0::real AS rank
    FROM public.${source} t WHERE $7::text = '${source}' AND ${allowed} AND ${exact}
    UNION ALL
    SELECT '${source}'::text AS source, t.id, false AS exact, pg_catalog.ts_rank(t.search, q.tsq) AS rank
    FROM public.${source} t CROSS JOIN q WHERE ${allowed} AND t.search @@ q.tsq`;
});
export const KING_R1_SEARCH_SQL = `WITH q AS (
  SELECT pg_catalog.websearch_to_tsquery('simple'::pg_catalog.regconfig, $6::text) AS tsq
), hits AS (
  ${branches.map((branch) => '(' + branch + ')').join('\n  UNION ALL\n  ')}
), dedup AS (
  SELECT DISTINCT ON (source, id) source, id, exact, rank FROM hits
  ORDER BY source, id, exact DESC, rank DESC
), ranked AS (
  SELECT *, count(*) OVER () AS total FROM dedup
  ORDER BY exact DESC, rank DESC, source COLLATE "C", id
  LIMIT 1000
), projected AS (
  ${KING_SOURCES.map(
    (source) => `SELECT r.source, r.id::text AS id, r.exact, r.rank, r.total,
    ${fields[source].code ? 'CASE WHEN pg_catalog.char_length(t.code) <= 64 THEN t.code END' : 'NULL::text'} AS code,
    ${source === 'work_items' ? 't.state' : 'NULL::text'} AS state,
    ${source === 'work_items' ? 't.owner_agent_id::text' : 'NULL::text'} AS owner,
    ${source === 'work_items' ? 't.attempt' : 'NULL::integer'} AS attempt,
    ${source === 'work_items' ? 'pg_catalog.left(t.lane, 180)' : 'NULL::text'} AS lane,
    pg_catalog.left(coalesce(t.${fields[source].title}, ''), 180) AS title,
    (pg_catalog.char_length(coalesce(t.${fields[source].title}, '')) > 180) AS title_truncated,
    pg_catalog.left(coalesce(t.body, ''), 512) AS excerpt,
    (pg_catalog.char_length(coalesce(t.body, '')) > 512) AS excerpt_truncated,
    ${hash(content(source))} AS revision
    FROM ranked r JOIN public.${source} t ON r.source = '${source}' AND r.id = t.id
    WHERE ${audience(source, '$' + (KING_SOURCES.indexOf(source) + 2))}`
  ).join('\n  UNION ALL\n  ')}
)
SELECT * FROM projected ORDER BY exact DESC, rank DESC, source COLLATE "C", id::bigint`;

// Each detail shape rechecks the audience and exact ID. Return a bounded
// Unicode-character slice and a digest of the complete authoritative record.
export const KING_R1_DETAIL_SQL = Object.freeze(
  Object.fromEntries(
    KING_SOURCES.map((source) => [
      source,
      `WITH selected AS (
    SELECT ${content(source)} AS content FROM public.${source} t
    WHERE $1::uuid IS NOT NULL AND t.id = $2::bigint AND ${audience(source, '$3')}
  ) SELECT pg_catalog.substr(content::text, $4::integer + 1, 1800) AS text,
    pg_catalog.char_length(content::text) AS length,
    ${hash('content')} AS revision FROM selected`,
    ])
  )
);
