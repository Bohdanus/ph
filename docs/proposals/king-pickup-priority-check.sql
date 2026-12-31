-- PEWORK-1896 read-only priority and ordering fixture. Every result must be true.
with work_items(code, body, dependencies, evidence) as (
  values
    ('later-key-0', E'Dot-Finding-Key: dot-example\n\nP0 | urgent', '{}'::text[], ''),
    ('p2', 'P2 | lower', '{}', ''),
    ('p1-dependency', 'P1 | follows dependency', '{first}', ''),
    ('legacy-1', 'P1 | existing', '{}', ''),
    ('p1-short', 'P1 short', '{}', ''),
    ('p1-tie-b', 'P1 tie', '{}', 'x'),
    ('p1-tie-a', 'P1 tie', '{}', 'x'),
    ('crlf-3', E' \nDot-Finding-Key: dot-test\r\n\r\nP3: later', '{}', ''),
    ('same-2', E'P2 | declaration\nP2 | same', '{}', ''),
    ('ambiguous', E'Dot-Finding-Key: dot-conflict\nP0 | one\n\nP3 | two', '{}', ''),
    ('ambiguous-space', E'P0 | urgent\nP3 lower', '{}', ''),
    ('ambiguous-bare', E'P0 | urgent\nP3', '{}', ''),
    ('ambiguous-key-space', E'Dot-Finding-Key: dot-example\r\nP0 urgent\r\nP3 lower', '{}', ''),
    ('same-bare', E'P2 | urgent\nP2', '{}', ''),
    ('second-token-invalid', E'P0 | urgent\nP3foo', '{}', ''),
    ('mention-later', E'P0 | urgent\nDetails\nP3 lower', '{}', ''),
    ('mention', E'Explanation\nP0 | not a header', '{}', ''),
    ('double-key', E'Dot-Finding-Key: a\nDot-Finding-Key: b\nP0 | skip', '{}', ''),
    ('false-token', 'P0foo', '{}', ''),
    ('blank-key', E'Dot-Finding-Key:    \nP0 | skip', '{}', ''),
    ('semicolon-1', 'P1; explicit', '{}', '')
), projected as (
  select w.*, substring(w.body from '^\s*(P[0-3])') as previous_priority,
         case when scope_priority.adjacent is null or scope_priority.adjacent = scope_priority.declared then scope_priority.declared end as priority
  from work_items w
  cross join lateral (
    select regexp_replace(w.body, '^\s*Dot-Finding-Key:[ \t]*\S[^\r\n]*\r?\n\s*', '') as header
  ) as scope_header
  cross join lateral (
    select
      substring(scope_header.header from '^\s*(P[0-3])(?=[[:space:]|·:;]|$)') as declared,
      substring(
        scope_header.header
        from '^\s*P[0-3](?=[[:space:]|·:;]|$)[^\r\n]*\r?\n\s*(P[0-3])(?=[[:space:]|·:;]|$)'
      ) as adjacent
  ) as scope_priority
), ordered as (
  select array_agg(code order by cardinality(dependencies) > 0, priority nulls last,
                   length(body) + length(evidence), code) as ranking
  from projected
), expected(code, priority) as (
  values ('later-key-0','P0'), ('p2','P2'), ('p1-dependency','P1'),
         ('legacy-1','P1'), ('p1-short','P1'), ('p1-tie-b','P1'), ('p1-tie-a','P1'),
         ('crlf-3','P3'), ('same-2','P2'), ('ambiguous',null),
         ('ambiguous-space',null), ('ambiguous-bare',null), ('ambiguous-key-space',null),
         ('same-bare','P2'), ('second-token-invalid','P0'), ('mention-later','P0'),
         ('mention',null), ('double-key',null), ('false-token',null), ('blank-key',null), ('semicolon-1','P1')
)
select 'exact expected priorities' as check_name,
       (select count(*)=21 and bool_and(p.priority is not distinct from e.priority)
        from projected p join expected e using (code)) as ok
union all select 'legacy selector missed urgent after key',
       (select previous_priority is null and priority='P0' from projected where code='later-key-0')
union all select 'same dependency tier schedules urgent first', array_position(ranking,'later-key-0') < array_position(ranking,'p2') from ordered
union all select 'dependency tier remains first sort key',
       ranking[cardinality(ranking)]='p1-dependency' from ordered
union all select 'length remains before code',
       array_position(ranking,'p1-short') < array_position(ranking,'legacy-1') from ordered
union all select 'code breaks equal length ties',
       array_position(ranking,'p1-tie-a') < array_position(ranking,'p1-tie-b') from ordered;
