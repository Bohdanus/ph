import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';

const CODE = /^PEWORK-[1-9][0-9]{0,15}$/;

/** Project the audited selector and the retired documentation query from the same read-only snapshot. */
export function pickupParitySql(code) {
  if (code !== undefined && (typeof code !== 'string' || !CODE.test(code)))
    throw new TypeError('Expected a work item code.');
  const audit = readFileSync(new NodeURL('../king-pickup-disposition-audit.sql', import.meta.url), 'utf8')
    .trimEnd()
    .replace(/;$/, '');
  const focus = code === undefined ? 'null::text' : `'${code}'::text`;
  return String.raw`with audit as (
${audit}
), historical_docs as (
  select w.code
  from public.work_items w
  where w.state = 'Proposed'
    and w.owner_agent_id is null
    and coalesce(w.lane, '') not ilike 'Kilo prescreen%'
    and w.title not like '[CANDIDATE%'
    and w.body !~* '(\mHOLD\M|not eligible|ineligible|withdrawn)'
    and coalesce(w.evidence, '') !~* '(\mHOLD\M|not eligible|ineligible|withdrawn)'
    and not exists (
      select 1 from unnest(w.dependencies) d
      join public.work_items x on x.code = d
      where x.state <> 'Done')
), fresh_screen as (
  select r.* from audit
  cross join lateral jsonb_to_recordset(audit.rows) as r(
    code text, legacy_selector_match boolean, message_exclusions jsonb)
), membership as (
  select w.code,
         w.state,
         w.attempt,
         case when a.catalog_match then coalesce(f.legacy_selector_match, false) end as rpc_match,
         d.code is not null as historical_docs_match,
         case
           when not a.catalog_match then 'catalog-drift'
           when f.legacy_selector_match then 'rpc-match'
           when w.state <> 'Proposed' or w.owner_agent_id is not null then 'state-or-owner'
           when w.attempt > 0 then 'prior-attempt'
           when f.code is not null then 'message-exclusion'
           else 'screened-out'
         end as rpc_reason,
         f.message_exclusions,
         array(
           select dep.code from unnest(w.dependencies) dep(code)
           join public.work_items x on x.code = dep.code and x.state = 'Review'
           order by dep.code
         ) as review_dependencies
  from public.work_items w
  cross join audit a
  left join fresh_screen f on f.code = w.code
  left join historical_docs d on d.code = w.code
), samples as (
  (select 'rpc_only' as side, m.* from membership m
   where rpc_match and not historical_docs_match order by code limit 10)
  union all
  (select 'historical_docs_only' as side, m.* from membership m
   where not rpc_match and historical_docs_match order by code limit 10)
)
select a.observed_fingerprint,
       a.catalog_match,
       a.legacy_selector_count as rpc_candidates,
       (select count(*) from historical_docs) as historical_docs_candidates,
       case when a.catalog_match then (select count(*) from membership where rpc_match and historical_docs_match) end as overlap_count,
       case when a.catalog_match then (select count(*) from membership where rpc_match and not historical_docs_match) end as rpc_only,
       case when a.catalog_match then (select count(*) from membership where not rpc_match and historical_docs_match) end as historical_docs_only,
       case when a.catalog_match then (select coalesce(jsonb_agg(to_jsonb(s) order by s.side, s.code), '[]'::jsonb) from samples s) end as mismatch_samples,
       (select to_jsonb(m) from membership m where m.code = ${focus}) as named_card
from audit a;
`;
}
