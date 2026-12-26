-- PEWORK-1612. Synthetic SELECT-only contract, not executable migration.
-- All rows are fixtures; no King table, RPC, DDL, DML, or claim is accessed.
-- A passing run returns zero mismatches plus all scenario verdicts.
with constants as (
  select '2026-12-26 14:00:00+00'::timestamptz as observed_at,
    '{
      "code":"PEWORK-1598", "state":"Proposed", "owner":null, "attempt":0,
      "source":"native", "title":"Publisher observation",
      "body":"P0 Bounded implementation", "evidence":null,
      "dependencies":[], "dependency_states":[]
    }'::jsonb as item
), fixtures(name, item_patch, receipt_patch, messages, expected_old, expected_reason) as (
  values
    ('no messages, verified', '{}', '{}', '[]', true, 'implementation'),
    ('unclaimed advisory reconciled', '{}', '{"reviewed_advisories":{"PEMSG-6858":"v1"}}',
      '[{"code":"PEMSG-6858","kind":"UPDATE","subject":"P0 remains unclaimed","classification":null,"fingerprint":"v1"}]', false, 'implementation'),
    ('unclassified no candidate', '{}', '{}',
      '[{"code":"M1","kind":"UPDATE","subject":"no candidate exists","classification":null,"fingerprint":"v1"}]', false, 'unresolved-message'),
    ('reviewed no candidate', '{}', '{"reviewed_advisories":{"M1":"v1"}}',
      '[{"code":"M1","kind":"UPDATE","subject":"no candidate exists","classification":null,"fingerprint":"v1"}]', false, 'implementation'),
    ('unclassified no hold', '{}', '{}',
      '[{"code":"M1","kind":"UPDATE","subject":"no hold","classification":null,"fingerprint":"v1"}]', false, 'unresolved-message'),
    ('new verified advisory no hold', '{}', '{}',
      '[{"code":"M1","kind":"UPDATE","subject":"no hold","classification":"advisory"}]', false, 'implementation'),
    ('same advisory wording changed', '{}', '{}',
      '[{"code":"M1","kind":"UPDATE","subject":"ordinary progress","classification":"advisory"}]', true, 'implementation'),
    ('repeated advisory messages', '{}', '{}',
      '[{"code":"M1","kind":"UPDATE","subject":"still unclaimed","classification":"advisory"},
        {"code":"M2","kind":"UPDATE","subject":"no candidate exists","classification":"advisory"}]', false, 'implementation'),
    ('true ambiguous legacy candidate', '{}', '{}',
      '[{"code":"M1","kind":"UPDATE","subject":"candidate ready","classification":null,"fingerprint":"v1"}]', false, 'unresolved-message'),
    ('new custody update even plain subject', '{}', '{"reviewed_advisories":{"M1":"v1"}}',
      '[{"code":"M1","kind":"UPDATE","subject":"progress","classification":"custody"}]', true, 'unresolved-message'),
    ('genuine handoff cannot be relabelled', '{}', '{"reviewed_advisories":{"M1":"v1"}}',
      '[{"code":"M1","kind":"HANDOFF","subject":"deliver","classification":"advisory"}]', false, 'structural-handoff-or-blocker'),
    ('genuine blocker cannot be relabelled', '{}', '{"reviewed_advisories":{"M1":"v1"}}',
      '[{"code":"M1","kind":"BLOCKER","subject":"waiting","classification":"advisory"}]', false, 'structural-handoff-or-blocker'),
    ('delivery route PE1610', '{"code":"PEWORK-1610"}', '{"route":"delivery"}',
      '[{"code":"PEMSG-6896","kind":"HANDOFF","subject":"publish PR94","classification":"custody"}]', false, 'named-delivery-route'),
    ('held delivery receipt', '{}', '{"route":"delivery","disposition":"held"}', '[]', true, 'receipt-not-approved'),
    ('delivery receipt for another item', '{}', '{"route":"delivery","reviewed_code":"PEWORK-9"}', '[]', true, 'receipt-inputs-changed'),
    ('expired delivery receipt', '{}', '{"route":"delivery","valid_until":"2026-12-26T14:00:00Z"}', '[]', true, 'receipt-expired'),
    ('delivery source unverified', '{}', '{"route":"delivery","source_verified":false}', '[]', true, 'receipt-not-approved'),
    ('delivery owner unverified', '{}', '{"route":"delivery","ownership_verified":false}', '[]', true, 'receipt-not-approved'),
    ('infinite expiry', '{}', '{"valid_until":"infinity"}', '[]', true, 'receipt-expired'),
    ('finite expiry exceeds maximum', '{}', '{"valid_until":"2026-12-26T15:00:01Z"}', '[]', true, 'receipt-expired'),
    ('future issuance', '{}', '{"issued_at":"2026-12-26T14:00:01Z"}', '[]', true, 'receipt-expired'),
    ('missing issuance', '{}', '{"issued_at":null}', '[]', true, 'receipt-expired'),
    ('delivery blocker remains blocked', '{}', '{"route":"delivery"}',
      '[{"code":"M1","kind":"BLOCKER","subject":"waiting","classification":"blocker"}]', false, 'structural-handoff-or-blocker'),
    ('unknown route', '{}', '{"route":"mystery"}', '[]', true, 'receipt-not-approved'),
    ('unknown message classification', '{}', '{"reviewed_advisories":{"M1":"v1"}}',
      '[{"code":"M1","kind":"UPDATE","subject":"routine","classification":"mystery"}]', true, 'unresolved-message'),
    ('missing receipt', '{}', 'null', '[]', true, 'receipt-missing'),
    ('explicit held receipt', '{}', '{"disposition":"held"}', '[]', true, 'receipt-not-approved'),
    ('unverified source', '{}', '{"source_verified":false}', '[]', true, 'receipt-not-approved'),
    ('unverified ownership', '{}', '{"ownership_verified":false}', '[]', true, 'receipt-not-approved'),
    ('stale receipt attempt', '{}', '{"prior_attempt":1}', '[]', true, 'receipt-inputs-changed'),
    ('expired receipt', '{}', '{"valid_until":"2026-12-26T13:59:59Z"}', '[]', true, 'receipt-expired'),
    ('missing expiry', '{}', '{"valid_until":null}', '[]', true, 'receipt-expired'),
    ('malformed expiry', '{}', '{"valid_until":"invalid timestamp"}', '[]', true, 'receipt-expired'),
    ('malformed receipt classifications', '{}', '{"reviewed_advisories":["M1"]}', '[]', true, 'receipt-not-approved'),
    ('same legacy code but changed fingerprint', '{}', '{"reviewed_advisories":{"M1":"v1"}}',
      '[{"code":"M1","kind":"UPDATE","subject":"candidate changed","classification":null,"fingerprint":"v2"}]', false, 'unresolved-message'),
    ('already delivered evidence', '{"evidence":"already delivered"}', '{}', '[]', false, 'base-excluded'),
    ('explicit body hold', '{"body":"HOLD until owner responds"}', '{}', '[]', false, 'base-excluded'),
    ('active ownership', '{"owner":"agent-A"}', '{}', '[]', false, 'base-excluded'),
    ('changed state', '{"state":"Claimed"}', '{}', '[]', false, 'base-excluded'),
    ('stale work attempt', '{"attempt":1}', '{}', '[]', false, 'base-excluded'),
    ('unsatisfied dependency', '{"dependencies":["PEWORK-1"],"dependency_states":["Proposed"]}', '{}', '[]', false, 'base-excluded'),
    ('missing dependency', '{"dependencies":["PEWORK-1"],"dependency_states":[null]}', '{}', '[]', false, 'base-excluded'),
    ('changed body', '{"body":"P0 changed scope"}', '{}', '[]', true, 'receipt-inputs-changed'),
    ('changed evidence', '{"evidence":"new scope evidence"}', '{}', '[]', true, 'receipt-inputs-changed'),
    ('changed dependencies', '{"dependencies":["PEWORK-1"],"dependency_states":["Done"]}', '{}', '[]', true, 'receipt-inputs-changed'),
    ('changed title', '{"title":"Different scope"}', '{}', '[]', true, 'receipt-inputs-changed'),
    ('receipt for another item', '{}', '{"reviewed_code":"PEWORK-9"}', '[]', true, 'receipt-inputs-changed'),
    ('legacy advisory receipt does not cover later message', '{}', '{"reviewed_advisories":{"M1":"v1"}}',
      '[{"code":"M1","kind":"UPDATE","subject":"unclaimed","classification":null,"fingerprint":"v1"},
        {"code":"M2","kind":"UPDATE","subject":"candidate found","classification":null,"fingerprint":"v1"}]', false, 'unresolved-message')
), scenario as (
  select f.name, f.expected_old, f.expected_reason, c.observed_at, c.item || f.item_patch::jsonb as w,
    case when f.receipt_patch = 'null' then null else
      jsonb_build_object(
        'disposition','approved','route','implementation','source_verified',true,'ownership_verified',true,
        'reviewed_code',case when f.name = 'delivery route PE1610' then 'PEWORK-1610' else c.item->>'code' end,
        'reviewed_title',c.item->'title','reviewed_body',c.item->'body','prior_attempt',c.item->'attempt',
        'reviewed_dependencies',c.item->'dependencies','reviewed_evidence',c.item->'evidence',
        'issued_at','2026-12-26T14:00:00Z','valid_until','2026-12-26T15:00:00Z','reviewed_advisories','{}'::jsonb
      ) || f.receipt_patch::jsonb end as d,
    f.messages::jsonb as messages
  from fixtures f cross join constants c
), evaluated as (
  select s.*,
    (
      w->>'state' = 'Proposed'
      and w->>'owner' is null
      and (w->>'attempt')::integer = 0
      and w->>'source' = 'native'
      and w->>'code' ~ '^PEWORK-[1-9][0-9]*$'
      and w->>'title' !~* 'AUDIT|DECISION DEFERRED|DECISION REQUEST'
      and w->>'body' !~* 'not a request to start|WAITING on|decision request, not|POINTER ONLY|do not count in the ready reserve|(^|\n)\s*(#+\s*)?(ON )?HOLD(\W|$)'
      and coalesce(w->>'evidence', '') !~* 'already (delivered|landed|integrated|fixed)|landed on (local|wsl)|verification only|not (an )?implementation pickup|preserve existing candidate|STARTED under|reconcile as delivered'
      and length(w->>'body') + length(coalesce(w->>'evidence','')) <= 6000
      and jsonb_array_length(w->'dependencies') = jsonb_array_length(w->'dependency_states')
      and not exists (select 1 from jsonb_array_elements_text(w->'dependency_states') dep
                      where dep is null or dep not in ('Done','Review'))
    ) is true as base_pass,
    exists (select 1 from jsonb_array_elements(messages) m
            where m->>'kind' in ('HANDOFF','BLOCKER')
               or m->>'subject' ~* 'candidate|already|landed|closure|ready for|released|claimed|hold') as old_block,
    exists (select 1 from jsonb_array_elements(messages) m
            where m->>'kind' in ('HANDOFF','BLOCKER')) as structural_block,
    exists (
      select 1 from jsonb_array_elements(messages) m
      where not coalesce(
        (m->>'classification' = 'advisory'
         or (m->>'classification' is null and m->>'fingerprint' is not null
             and d->'reviewed_advisories'->>(m->>'code') = m->>'fingerprint')),
        false)
    ) as unresolved_message,
    exists (select 1 from jsonb_array_elements(messages) m where m->>'kind' = 'BLOCKER') as has_blocker,
    case when pg_input_is_valid(d->>'issued_at','timestamp with time zone')
         then (d->>'issued_at')::timestamptz end as issued_at,
    case when pg_input_is_valid(d->>'valid_until','timestamp with time zone')
         then (d->>'valid_until')::timestamptz end as valid_until
  from scenario s
), verdicts as (
  select name, expected_old, expected_reason, (base_pass and not old_block) as old_offerable,
    case
      when not base_pass then 'base-excluded'
      when d is null then 'receipt-missing'
      when (d->>'disposition' = 'approved' and d->>'route' in ('implementation','delivery')
            and d->'source_verified' = 'true'::jsonb and d->'ownership_verified' = 'true'::jsonb
            and jsonb_typeof(d->'reviewed_advisories') = 'object') is not true
        then 'receipt-not-approved'
      when d->>'reviewed_code' is distinct from w->>'code'
        or d->'reviewed_title' is distinct from w->'title'
        or d->'reviewed_body' is distinct from w->'body'
        or d->'prior_attempt' is distinct from w->'attempt'
        or d->'reviewed_dependencies' is distinct from w->'dependencies'
        or d->'reviewed_evidence' is distinct from w->'evidence' then 'receipt-inputs-changed'
      when (case when isfinite(issued_at) and isfinite(valid_until)
                 then issued_at <= observed_at and valid_until > observed_at
                      and extract(epoch from valid_until) - extract(epoch from issued_at) <= 3600
                 else false end) is not true then 'receipt-expired'
      when has_blocker then 'structural-handoff-or-blocker'
      when d->>'route' = 'delivery' then 'named-delivery-route'
      when structural_block then 'structural-handoff-or-blocker'
      when unresolved_message then 'unresolved-message'
      else 'implementation'
    end as proposed_reason
  from evaluated
)
select count(*) as scenario_count,
       count(*) filter (where old_offerable is distinct from expected_old
                         or proposed_reason is distinct from expected_reason) as mismatches,
       jsonb_agg(jsonb_build_object(
         'scenario',name,'legacy_offerable',old_offerable,
         'proposed_offerable',proposed_reason = 'implementation',
         'reason',proposed_reason,'expected_old',expected_old,'expected_reason',expected_reason,
         'pass',old_offerable is not distinct from expected_old and proposed_reason is not distinct from expected_reason
       ) order by name) as verdicts
from verdicts;
