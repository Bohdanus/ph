-- DRAFT ONLY. The King schema owner promotes this after disposable-schema and client rehearsal.
-- PEWORK-1933 and PEWORK-1896. Extend the claimed-card envelope while preserving preview fields and pickup policy.
-- Catalog preimage observed on 2026-12-30. Apply on a coordinated schema rollout only.

begin;

do $preflight$
begin
  if pg_catalog.md5(pg_catalog.pg_get_functiondef(
    'public.pickup(text,text,interval)'::regprocedure
  )) is distinct from 'c618461d9f213fa68240b53e3d914a97' then
    raise exception 'pickup definition drifted; regenerate against the current reviewed function';
  end if;
  -- This proposal preserves legacy Review dependency handling. A dispatch rollout
  -- can change admission without changing the pickup function's fingerprint.
  if pg_catalog.to_regclass('public.dispatch_claim_admissions') is not null
     or pg_catalog.to_regclass('public.dispatch_retry_receipts') is not null
     or exists (
       select 1 from pg_catalog.pg_trigger
       where tgrelid = 'public.work_items'::regclass
         and tgname in ('dispatch_transition_guard', 'dispatch_check_update', 'dispatch_write_serialization')
     ) then
    raise exception 'dispatch admission profile changed; reconcile pickup and claim policy before applying';
  end if;
end;
$preflight$;

CREATE OR REPLACE FUNCTION public.pickup(p_handle text, p_name text DEFAULT NULL::text, p_lease interval DEFAULT '03:00:00'::interval)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_agent uuid;
  v_active boolean;
  v_code text;
  v_review text[];
  v_scope jsonb;
  r public.work_items;
begin
  if p_handle is null or p_handle !~ '^[a-z0-9][a-z0-9-]{1,39}$' then
    raise exception 'pickup: handle must look like claude-topic-20261216 (lowercase letters, digits, dashes)' using errcode = '22023';
  end if;
  if p_lease is null or p_lease < interval '15 minutes' or p_lease > interval '8 hours' then
    raise exception 'pickup: lease must be between 15 minutes and 8 hours' using errcode = '22023';
  end if;

  insert into public.agents (handle, kind, name, role, state, heartbeat)
  values (p_handle, 'agent', coalesce(nullif(btrim(regexp_replace(left(p_name, 200), '[[:cntrl:]\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u2028\u2029\u061C\ufeff\U000E0000-\U000E007F]+', ' ', 'g')), ''), p_handle), 'Self-registered by pickup()', 'Working', now())
  on conflict (handle) do update set state = 'Working', heartbeat = now() where agents.kind = 'agent'
  returning id, active into v_agent, v_active;
  if v_agent is null then
    raise exception 'pickup: handle % belongs to an orchestrator, human or pool worker; choose your own handle', p_handle using errcode = '42501';
  end if;
  if not v_active then
    raise exception 'pickup: agent % is inactive', p_handle using errcode = '42501';
  end if;

  select w.code into v_code
  from public.work_items w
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
  where w.state = 'Proposed'
    and w.owner_agent_id is null
    and w.attempt = 0
    and w.source = 'native'
    and w.code ~ '^PEWORK-[1-9][0-9]*$'
    and w.title !~* 'AUDIT|DECISION DEFERRED|DECISION REQUEST'
    and w.body !~* 'not a request to start|WAITING on|decision request, not|POINTER ONLY|do not count in the ready reserve|(^|\n)\s*(#+\s*)?(ON )?HOLD(\W|$)'
    and coalesce(w.evidence, '') !~* 'already (delivered|landed|integrated|fixed)|landed on (local|wsl)|verification only|not (an )?implementation pickup|preserve existing candidate|STARTED under|reconcile as delivered|not eligible for pickup'
    and length(w.body) + length(coalesce(w.evidence, '')) <= 6000
    and not exists (
      select 1 from unnest(w.dependencies) as dependency(code)
      left join public.work_items as settled_item on settled_item.code = dependency.code and settled_item.state in ('Done', 'Review')
      where settled_item.code is null)
    and not exists (
      select 1 from public.messages as message
      where message.work_item_code = w.code
        and (message.kind in ('HANDOFF', 'BLOCKER') or message.subject ~* 'candidate|already|landed|closure|ready for|released|claimed|hold'))
  order by
    coalesce(cardinality(w.dependencies), 0) > 0,
    case
      when scope_priority.adjacent is null or scope_priority.adjacent = scope_priority.declared
      then scope_priority.declared
    end nulls last,
    length(w.body) + length(coalesce(w.evidence, '')),
    w.code
  limit 1
  for update of w skip locked;

  if v_code is null then
    return jsonb_build_object('status', 'empty', 'message', 'No small ticket is ready. Tell the owner the ready reserve is empty.');
  end if;

  select * into r from public.claim_work_item(v_code, v_agent, p_lease);
  if r.id is null then
    raise exception 'pickup: could not claim % (it changed state); call pickup again', v_code using errcode = '40001';
  end if;
  select * into r from public.transition_work_item_fenced(v_code, v_agent, 'In progress', r.attempt, p_lease);

  select coalesce(array_agg(dependency.code order by dependency.code), '{}') into v_review
    from unnest(r.dependencies) as dependency(code)
    join public.work_items as dependency_item on dependency_item.code = dependency.code and dependency_item.state = 'Review';

  -- Use the row returned by the fenced transition. Recheck the cap on that exact row.
  v_scope := case
    when length(r.body) + length(coalesce(r.evidence, '')) <= 6000
    then jsonb_build_object(
      'body', r.body,
      'evidence', r.evidence,
      'state', r.state,
      'dependencies', to_jsonb(r.dependencies)
    )
    else null
  end;

  return jsonb_build_object(
    'status', 'claimed',
    'code', r.code,
    'agent_id', v_agent,
    'attempt', r.attempt,
    'lease_until', r.claimed_until,
    'lane', r.lane,
    'title', r.title,
    'body', left(r.body, 2000),
    'body_truncated', length(r.body) > 2000,
    'evidence_tail', right(coalesce(r.evidence, ''), 800),
    'scope', v_scope,
    'review_dependencies', to_jsonb(v_review),
    'next', 'Run: npm run king:landed -- ' || r.code || '. Follow the Next line it prints; if it says Stop (already delivered), call pickup_skip(handle, code, reason). Otherwise follow AGENTS.md. ' ||
      case when v_scope is null then
        'Before editing, fetch the exact current owned card by code and verify owner, state and attempt. Stop if unavailable. '
      else
        'Read the complete scope and check the claim fence. Refresh the owned row if the claim or scope changes. '
      end ||
      'The lease ends at lease_until and King then releases the ticket; for longer work run: select public.renew_lease(''' || r.code || ''', ''' || v_agent || '''::uuid, interval ''2 hours'');'
  );
end
$function$;

commit;
