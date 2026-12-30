-- Read-only PostgreSQL envelope rehearsal for king-pickup-full-scope.draft.sql.
-- Run on the disposable schema before exercising synthetic claims. Every row must return ok=true.
with inputs(label, body, evidence, complete) as (
  values
    ('body below preview', repeat('a',1999), null::text, true),
    ('body at preview', repeat('a',2000), ''::text, true),
    ('body just above preview', repeat('a',2001), null::text, true),
    ('body at 5999', repeat('a',5983) || 'LAST REQUIREMENT', null::text, true),
    ('body at 6000', repeat('a',5984) || 'LAST REQUIREMENT', '', true),
    ('evidence below preview', 'body', repeat('e',799), true),
    ('evidence at preview', 'body', repeat('e',800), true),
    ('evidence just above preview', 'body', 'start' || repeat('e',796), true),
    ('combined exactly 6000', repeat('a',4096), repeat('e',1904), true),
    ('Unicode exactly 6000', repeat(chr(128512),5999), 'e', true),
    ('combined above 6000', repeat('a',4000), repeat('e',2001), false),
    ('body above 6000', repeat('a',6001), null::text, false),
    ('unexpected null body', null::text, 'evidence', false)
), actual as (
  select r.*, jsonb_build_object(
    'body', left(r.body, 2000),
    'body_truncated', length(r.body) > 2000,
    'evidence_tail', right(coalesce(r.evidence, ''), 800),
    'scope', case
    when length(r.body) + length(coalesce(r.evidence, '')) <= 6000
    then jsonb_build_object(
      'body', r.body,
      'evidence', r.evidence,
      'state', r.state,
      'dependencies', to_jsonb(r.dependencies)
    )
    else null
  end
  ) as payload
  from (
    select inputs.*, 'In progress'::text as state, array['PEWORK-40', 'PEWORK-50'] as dependencies
    from inputs
  ) r
)
select label, length(body) + length(coalesce(evidence, '')) as combined_chars,
       payload->'scope' is distinct from 'null'::jsonb as actual_complete,
       (payload->'scope') is not distinct from
         case when complete then jsonb_build_object(
           'body', body, 'evidence', evidence,
           'state', 'In progress', 'dependencies', '["PEWORK-40", "PEWORK-50"]'::jsonb
         ) else 'null'::jsonb end
         and (payload->>'body') is not distinct from left(body,2000)
         and (payload->'body_truncated') is not distinct from
           coalesce(to_jsonb(length(body) > 2000), 'null'::jsonb)
         and payload->>'evidence_tail' = right(coalesce(evidence,''),800) as ok
from actual
order by label;
