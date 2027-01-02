-- PEWORK-2222 / PEDEC-53: a dependent card is claimable only when each prerequisite's required scope is published
-- on both canonical origin/main and mirror/main. Done or Review alone no longer satisfies a dependency.
--
-- One predicate, public.dependency_publication_blockers, serves pickup() selection, every transition into Claimed
-- (pickup, claim_work_item, direct SQL) and read-only reports.
--
-- Deployment needs owner authorization. Apply this file alone, as the database owner: the dispatch-admission files
-- beside it are not deployed, and this preflight refuses to stack on them. Roll back with
-- supabase/rollback/pework_2222_dependency_publication_gate.sql.
--
-- On application every card with a PEWORK dependency is refused until its edges have a declared requirement and its
-- prerequisites have a recorded receipt. Held claims are not touched. Nothing is backfilled here.
begin;
set local lock_timeout = '5s';

do $preflight$
begin
  if pg_catalog.md5(pg_catalog.pg_get_functiondef('public.pickup(text,text,interval)'::regprocedure))
       is distinct from 'c618461d9f213fa68240b53e3d914a97'
     or pg_catalog.md5(pg_catalog.pg_get_functiondef('public.claim_work_item(text,uuid,interval)'::regprocedure))
       is distinct from '6f5fb6a1d2d56366f703ade93a3dc1f0' then
    raise exception 'pickup or claim definition drifted; regenerate against the current reviewed functions';
  end if;
  if pg_catalog.to_regclass('public.dispatch_claim_admissions') is not null then
    raise exception 'dispatch admission profile changed; reconcile pickup and claim policy before applying';
  end if;
  if pg_catalog.to_regprocedure('public.forbid_change()') is null then
    raise exception 'public.forbid_change() is required';
  end if;
end;
$preflight$;

-- The current publication state of one card is its newest row. A revoke row withdraws it; a new published row
-- restores it, and so has to list every path still published. The database cannot read git: a row is the recorder's assertion (scripts/king-publication-receipt.mjs)
-- and only the database owner may insert one.
create table public.publication_receipts (
  id bigint generated always as identity primary key,
  work_item_code text not null check (work_item_code ~ '^PEWORK-[1-9][0-9]*$'),
  attempt integer not null check (attempt >= 0),
  status text not null check (status in ('published', 'revoked')),
  candidate_sha text,
  origin_main_sha text,
  mirror_main_sha text,
  scope_paths text[] not null default '{}',
  recorded_by uuid not null references public.agents(id),
  recorded_at timestamptz not null default now(),
  -- What the recorder read from King before it looked at git: publication_rework_mark(card) and the card's newest
  -- receipt id (0 for none). A published row is refused unless both still hold when it is written.
  rework_event_id bigint,
  replaces_receipt_id bigint,
  note text,
  check (status <> 'published' or (
    coalesce(candidate_sha ~ '^[0-9a-f]{40}$', false)
    and coalesce(origin_main_sha ~ '^[0-9a-f]{40}$', false)
    and coalesce(mirror_main_sha ~ '^[0-9a-f]{40}$', false)
    and cardinality(scope_paths) > 0 and array_position(scope_paths, null) is null
    and rework_event_id is not null and replaces_receipt_id is not null)),
  check (status <> 'revoked' or coalesce(btrim(note) <> '', false))
);
create index publication_receipts_current on public.publication_receipts (work_item_code, id desc);

-- What one dependent needs from one PEWORK prerequisite. An edge without a row is not satisfied.
create table public.dependency_requirements (
  dependent_code text not null check (dependent_code ~ '^PEWORK-[1-9][0-9]*$'),
  dependency_code text not null check (dependency_code ~ '^PEWORK-[1-9][0-9]*$'),
  required_paths text[] not null
    check (cardinality(required_paths) > 0 and array_position(required_paths, null) is null),
  candidate_sha text check (candidate_sha ~ '^[0-9a-f]{40}$'),
  declared_by uuid not null references public.agents(id),
  declared_at timestamptz not null default now(),
  primary key (dependent_code, dependency_code)
);

-- Writers of proof exclude claimers, so a revocation and a claim cannot both succeed on the old proof.
create function public.lock_publication_proof() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(174832901, 2222);
  return null;
end
$$;
create trigger publication_receipts_serialization before insert on public.publication_receipts
  for each statement execute function public.lock_publication_proof();
create trigger dependency_requirements_serialization
  before insert or update or delete or truncate on public.dependency_requirements
  for each statement execute function public.lock_publication_proof();
-- The card's newest return from a settled state to work, or 0. Other card events do not change it.
create function public.publication_rework_mark(p_code text) returns bigint
language sql stable security invoker set search_path = public, pg_temp as $$
  select coalesce(max(e.id), 0)
  from public.work_item_events e join public.work_items w on w.id = e.work_item_id
  where w.code = p_code
    and e.from_state in ('Review', 'Ready for publication', 'Done')
    and e.to_state not in ('Review', 'Ready for publication', 'Done')
$$;

-- A receipt is recorded only while its card is settled and only against the card as the recorder read it; a
-- withdrawal at any time. Rework after that stops the receipt counting, with nothing to revoke.
create function public.stamp_publication_receipt() returns trigger
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  previous public.publication_receipts;
  card_state text;
begin
  if new.status = 'published' then
    if current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'publication receipt: requires READ COMMITTED' using errcode = '25001';
    end if;
    -- FOR SHARE keeps the card settled until this row commits. NOWAIT because this transaction already holds the
    -- proof lock, and a claim that holds the card waits for that lock: waiting here would deadlock the two.
    select w.state into card_state from public.work_items w where w.code = new.work_item_code for share nowait;
    if card_state is null or card_state not in ('Review', 'Ready for publication', 'Done') then
      raise exception 'publication receipt: % is not in Review, Ready for publication or Done', new.work_item_code
        using errcode = 'check_violation';
    end if;
    select * into previous from public.publication_receipts
      where work_item_code = new.work_item_code order by id desc limit 1;
    if new.rework_event_id is distinct from public.publication_rework_mark(new.work_item_code)
       or new.replaces_receipt_id is distinct from coalesce(previous.id, 0) then
      raise exception 'publication receipt: % changed since it was read; read it again and reprint', new.work_item_code
        using errcode = 'check_violation';
    end if;
    if previous.status = 'published' and not new.scope_paths @> previous.scope_paths then
      raise exception 'publication receipt: % must keep the published paths %; revoke first to drop one',
        new.work_item_code, previous.scope_paths using errcode = 'check_violation';
    end if;
  end if;
  return new;
end
$$;
create trigger publication_receipts_stamp before insert on public.publication_receipts
  for each row execute function public.stamp_publication_receipt();
create trigger publication_receipts_append_only before update or delete on public.publication_receipts
  for each row execute function public.forbid_change();
create trigger publication_receipts_no_truncate before truncate on public.publication_receipts
  for each statement execute function public.forbid_change();

alter table public.publication_receipts enable row level security;
alter table public.dependency_requirements enable row level security;

-- Empty means every edge is proven. A PEDEC edge is proven by the approved, unsuperseded decision itself. Every
-- other edge needs a PEWORK prerequisite in a settled state, a declared requirement, and a current receipt for the
-- prerequisite's current attempt that covers the required paths.
create function public.dependency_publication_blockers(p_code text, p_dependencies text[]) returns text[]
language sql stable security invoker set search_path = public, pg_temp as $$
  select case when p_dependencies is null then array['dependencies-unavailable'] else coalesce((
    select array_agg(distinct verdict.reason order by verdict.reason)
    from (
      select case
        when edge.code is null or edge.code = '' then 'malformed-dependency'
        when edge.code ~ '^PEDEC-[1-9][0-9]*$' then
          case when not exists (select 1 from public.decisions d
                 where d.code = edge.code and d.state = 'Approved' and d.superseded_by is null)
               then 'decision-not-approved:' || edge.code end
        when prerequisite.code is null then 'unknown-dependency:' || edge.code
        when prerequisite.state not in ('Review', 'Ready for publication', 'Done')
          then 'prerequisite-unresolved:' || edge.code
        when requirement.dependency_code is null then 'publication-requirement-missing:' || edge.code
        when receipt.id is null then 'publication-receipt-missing:' || edge.code
        when receipt.status <> 'published' then 'publication-receipt-revoked:' || edge.code
        when receipt.attempt <> prerequisite.attempt then 'publication-receipt-wrong-attempt:' || edge.code
        when public.publication_rework_mark(edge.code) > receipt.rework_event_id
          then 'publication-receipt-before-rework:' || edge.code
        when requirement.candidate_sha <> receipt.candidate_sha
          then 'publication-receipt-wrong-candidate:' || edge.code
        when not receipt.scope_paths @> requirement.required_paths
          then 'publication-receipt-missing-path:' || edge.code
      end as reason
      from unnest(p_dependencies) as edge(code)
      left join public.work_items prerequisite on prerequisite.code = edge.code
      left join public.dependency_requirements requirement
        on requirement.dependent_code = p_code and requirement.dependency_code = edge.code
      left join lateral (
        select r.* from public.publication_receipts r
        where r.work_item_code = edge.code order by r.id desc limit 1
      ) receipt on true
    ) as verdict
    where verdict.reason is not null
  ), '{}') end
$$;

-- Admission only: a later revocation does not take a held lease away.
create function public.guard_dependency_publication() returns trigger
language plpgsql volatile set search_path = public, pg_temp as $$
declare blockers text[];
begin
  if new.state <> 'Claimed' then return new; end if;
  if tg_op = 'UPDATE' then
    if old.state = 'Claimed' then return new; end if;
    if new.dependencies is distinct from old.dependencies then
      raise exception 'dependency publication: a claim cannot change the dependencies of %', new.code
        using errcode = 'check_violation';
    end if;
  end if;
  if cardinality(new.dependencies) = 0 then return new; end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'dependency publication: claims require READ COMMITTED' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock_shared(174832901, 2222);
  perform 1 from public.work_items where code = any (new.dependencies) order by code for share;
  blockers := public.dependency_publication_blockers(new.code, new.dependencies);
  if cardinality(blockers) > 0 then
    raise exception 'dependency publication: % is not claimable: %', new.code, array_to_string(blockers, ', ')
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger dependency_publication_guard before update on public.work_items
  for each row execute function public.guard_dependency_publication();
-- AFTER, so that an upsert which hits an existing card is not judged as a new claim. DO UPDATE is still guarded above.
create trigger dependency_publication_guard_insert after insert on public.work_items
  for each row execute function public.guard_dependency_publication();

do $grants$
declare role_name text;
begin
  revoke all on public.publication_receipts, public.dependency_requirements from public;
  revoke all on sequence public.publication_receipts_id_seq from public;
  revoke all on function public.lock_publication_proof() from public;
  revoke all on function public.guard_dependency_publication() from public;
  revoke all on function public.stamp_publication_receipt() from public;
  revoke all on function public.dependency_publication_blockers(text, text[]) from public;
  revoke all on function public.publication_rework_mark(text) from public;
  foreach role_name in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.publication_receipts, public.dependency_requirements from %I', role_name);
      execute format('revoke all on sequence public.publication_receipts_id_seq from %I', role_name);
      execute format('revoke all on function public.lock_publication_proof() from %I', role_name);
      execute format('revoke all on function public.guard_dependency_publication() from %I', role_name);
      execute format('revoke all on function public.stamp_publication_receipt() from %I', role_name);
      execute format('revoke all on function public.dependency_publication_blockers(text, text[]) from %I', role_name);
      execute format('revoke all on function public.publication_rework_mark(text) from %I', role_name);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select on public.publication_receipts, public.dependency_requirements to service_role;
    grant execute on function public.dependency_publication_blockers(text, text[]) to service_role;
    grant execute on function public.publication_rework_mark(text) to service_role;
  end if;
end
$grants$;

-- The deployed pickup() with one clause changed: the Done-or-Review dependency test became the shared predicate.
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
  where w.state = 'Proposed'
    and w.owner_agent_id is null
    and w.attempt = 0
    and w.source = 'native'
    and w.code ~ '^PEWORK-[1-9][0-9]*$'
    and w.title !~* 'AUDIT|DECISION DEFERRED|DECISION REQUEST'
    and w.body !~* 'not a request to start|WAITING on|decision request, not|POINTER ONLY|do not count in the ready reserve|(^|\n)\s*(#+\s*)?(ON )?HOLD(\W|$)'
    and coalesce(w.evidence, '') !~* 'already (delivered|landed|integrated|fixed)|landed on (local|wsl)|verification only|not (an )?implementation pickup|preserve existing candidate|STARTED under|reconcile as delivered|not eligible for pickup'
    and length(w.body) + length(coalesce(w.evidence, '')) <= 6000
    and cardinality(public.dependency_publication_blockers(w.code, w.dependencies)) = 0
    and not exists (
      select 1 from public.messages as message
      where message.work_item_code = w.code
        and (message.kind in ('HANDOFF', 'BLOCKER') or message.subject ~* 'candidate|already|landed|closure|ready for|released|claimed|hold'))
  order by coalesce(cardinality(w.dependencies), 0) > 0, substring(w.body from '^\s*(P[0-3])') nulls last, length(w.body) + length(coalesce(w.evidence, '')), w.code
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
    'review_dependencies', to_jsonb(v_review),
    'next', 'Run: npm run king:landed -- ' || r.code || '. Follow the Next line it prints; if it says Stop (already delivered), call pickup_skip(handle, code, reason). Otherwise work from the repository (AGENTS.md). The lease ends at lease_until and King then releases the ticket; for longer work run: select public.renew_lease(''' || r.code || ''', ''' || v_agent || '''::uuid, interval ''2 hours'');'
  );
end
$function$;

commit;
