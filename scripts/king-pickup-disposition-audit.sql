-- PEWORK-1612. Read-only diagnostic of deployed public.pickup as observed on 2026-12-26.
-- Catalog fingerprint must match. A changed/missing function yields an unknown report,
-- not an empty reserve. Review the actual function and update the audited predicate first.
-- Separate fresh matches from previous attempts passing the other non-message gates.
-- Neither prior attempts nor historical message exclusions grant pickup. The proposed
-- decision table is not assumed to be installed; no new offerability is asserted.
with catalog as (
  select md5(pg_get_functiondef(to_regprocedure('public.pickup(text,text,interval)'))) as fingerprint
), screened as (
  select w.code, w.title, w.owner_agent_id, w.state, w.attempt, w.dependencies
  from public.work_items w
  where w.state = 'Proposed'
    and w.owner_agent_id is null
    and w.attempt >= 0
    and w.source = 'native'
    and w.code ~ '^PEWORK-[1-9][0-9]*$'
    and w.title !~* 'AUDIT|DECISION DEFERRED|DECISION REQUEST'
    and w.body !~* 'not a request to start|WAITING on|decision request, not|POINTER ONLY|do not count in the ready reserve|(^|\n)\s*(#+\s*)?(ON )?HOLD(\W|$)'
    and coalesce(w.evidence, '') !~* 'already (delivered|landed|integrated|fixed)|landed on (local|wsl)|verification only|not (an )?implementation pickup|preserve existing candidate|STARTED under|reconcile as delivered'
    and length(w.body) + length(coalesce(w.evidence, '')) <= 6000
    and not exists (
      select 1 from unnest(w.dependencies) as dependency(code)
      left join public.work_items as settled_item on settled_item.code = dependency.code and settled_item.state in ('Done', 'Review')
      where settled_item.code is null)
    and (select fingerprint = '19caa875364d2e51d9144948047b1bbc' from catalog) is true
), exclusions as (
  select o.code,
         count(m.code) filter (where m.kind in ('HANDOFF', 'BLOCKER')) as structural_count,
         coalesce(jsonb_agg(
           jsonb_build_object(
             'message_code', m.code,
             'kind', m.kind,
             'reason', case
               when m.kind in ('HANDOFF', 'BLOCKER') then 'structural-handoff-or-blocker'
               else 'legacy-subject-match'
             end,
             'matched_subject_tokens', (
               select coalesce(jsonb_agg(token order by token), '[]'::jsonb)
               from unnest(array['candidate','already','landed','closure','ready for','released','claimed','hold']) token
               where m.subject ~* token
             )
           ) order by m.code
         ) filter (where m.code is not null), '[]'::jsonb) as message_exclusions
  from screened o
  left join public.messages m on m.work_item_code = o.code
    and (m.kind in ('HANDOFF', 'BLOCKER') or m.subject ~* 'candidate|already|landed|closure|ready for|released|claimed|hold')
  group by o.code
), report as (
select o.code, o.title, o.state, o.owner_agent_id, o.attempt, o.dependencies,
       e.message_exclusions,
       jsonb_array_length(e.message_exclusions) = 0 as legacy_selector_match,
       null::boolean as proposed_selector_match,
       case
         when e.structural_count > 0 then 'Existing custody/blocker: reconcile named message; review/publisher route only if verified'
         when jsonb_array_length(e.message_exclusions) > 0 then 'Owner must reconcile each legacy message and verify current readiness'
         else 'Legacy selector match only; overlap and authorization checks still required'
       end as next_action
from screened o join exclusions e using (code)
where o.attempt = 0
), prior_attempts as (
  select o.code, o.title, o.state, o.owner_agent_id, o.attempt, o.dependencies,
         e.message_exclusions, false as legacy_selector_match,
         null::boolean as proposed_selector_match,
         case when e.structural_count > 0 then 'prior-attempt-and-handoff-or-blocker'
              when jsonb_array_length(e.message_exclusions) > 0 then 'prior-attempt-and-subject'
              else 'prior-attempt-only'
         end as exclusion,
         'Verify previous owner, candidate and publication before recovery or retry; never reset attempt' as next_action
  from screened o join exclusions e using (code)
  where o.attempt > 0
)
select c.fingerprint as observed_fingerprint,
       (c.fingerprint = '19caa875364d2e51d9144948047b1bbc') is true as catalog_match,
       case when c.fingerprint = '19caa875364d2e51d9144948047b1bbc' then (select count(*) from report) end as otherwise_offerable_count,
       case when c.fingerprint = '19caa875364d2e51d9144948047b1bbc' then (select count(*) from report where legacy_selector_match) end as legacy_selector_count,
       null::bigint as proposed_selector_count,
       case when c.fingerprint = '19caa875364d2e51d9144948047b1bbc' then (select count(*) from prior_attempts) end as prior_attempt_count,
       case when c.fingerprint = '19caa875364d2e51d9144948047b1bbc' then (select coalesce(jsonb_agg(to_jsonb(p) order by p.code), '[]'::jsonb) from prior_attempts p) end as prior_attempt_rows,
       case when c.fingerprint = '19caa875364d2e51d9144948047b1bbc' then (select coalesce(jsonb_agg(to_jsonb(r) order by r.code), '[]'::jsonb) from report r) end as rows
from catalog c;
