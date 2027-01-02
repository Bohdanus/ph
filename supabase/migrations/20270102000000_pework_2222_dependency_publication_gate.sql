-- PEWORK-2222 / PEDEC-53: a dependent card is claimable only when each prerequisite's required scope is published
-- on both canonical origin/main and mirror/main. Done or Review alone no longer satisfies a dependency.
--
-- One predicate, public.dependency_publication_blockers, serves pickup() selection, every start of work (into Claimed,
-- and Blocked, Review or Ready for publication back to In progress) and read-only reports. Work already Claimed or
-- In progress is not judged again.
--
-- Lock order, the same for pickup(), a named claim, a resume and the recorders: a session may wait for its own card,
-- then for the proof lock, and never for another card while it holds either. Where it would have to, it is refused
-- with 55P03 and has changed nothing. One case remains, as without this gate: see Limits in
-- docs/KING-DISPATCH-VALIDATOR.md.
--
-- Deployment needs owner authorization. Apply this file alone, as the database owner: the dispatch-admission files
-- beside it are not deployed, and this preflight refuses to stack on them. Roll back with
-- supabase/rollback/pework_2222_dependency_publication_gate.sql.
--
-- On application every card with a PEWORK dependency is refused until its edges have a declared requirement and its
-- prerequisites have a recorded accepted scope and receipt. Held claims are not touched. Nothing is backfilled here.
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

-- What was accepted for one card: the exact commit, its tree, and the git entry of every path in scope. The newest row
-- is the card's current scope and its id is the scope generation, to be cited in the handoff. Any newer row, also one
-- written while the card stays settled, leaves the receipts of the earlier scope without effect.
-- The database cannot read git: scopes and receipts are the recorder's assertions (scripts/king-publication-receipt.mjs)
-- and only the database owner may insert them.
create table public.accepted_scopes (
  id bigint generated always as identity primary key,
  work_item_code text not null check (work_item_code ~ '^PEWORK-[1-9][0-9]*$'),
  attempt integer not null,
  -- publication_rework_mark(card) and the card's newest scope id (0 for none), as read before looking at git.
  rework_event_id bigint not null,
  replaces_scope_id bigint not null,
  candidate_sha text not null check (candidate_sha ~ '^[0-9a-f]{40}$'),
  tree_sha text not null check (tree_sha ~ '^[0-9a-f]{40}$'),
  -- {"path": "<mode> <type> <object id>"}, as git ls-tree reports it at the candidate.
  manifest jsonb not null check (jsonb_typeof(manifest) = 'object' and manifest <> '{}'),
  recorded_by uuid not null references public.agents(id),
  recorded_at timestamptz not null default now()
);
create index accepted_scopes_current on public.accepted_scopes (work_item_code, id desc);

-- The current publication state of one card is its newest row. A revoke row withdraws it; a new published row
-- restores it.
create table public.publication_receipts (
  id bigint generated always as identity primary key,
  work_item_code text not null check (work_item_code ~ '^PEWORK-[1-9][0-9]*$'),
  attempt integer not null check (attempt >= 0),
  status text not null check (status in ('published', 'revoked')),
  -- What "published" meant when this was recorded: both canonical origin/main and mirror/main. Another publication
  -- policy is another value, which the predicate must be taught; it never re-reads these rows under a new meaning.
  policy text check (policy in ('paired-main/1')),
  accepted_scope_id bigint references public.accepted_scopes(id),
  candidate_sha text,
  manifest jsonb,
  origin_main_sha text,
  mirror_main_sha text,
  recorded_by uuid not null references public.agents(id),
  recorded_at timestamptz not null default now(),
  -- The card's newest receipt id (0 for none), as read before looking at git.
  replaces_receipt_id bigint,
  note text,
  check (status <> 'published' or (
    policy is not null and accepted_scope_id is not null and candidate_sha is not null and manifest is not null
    and coalesce(origin_main_sha ~ '^[0-9a-f]{40}$', false)
    and coalesce(mirror_main_sha ~ '^[0-9a-f]{40}$', false)
    and replaces_receipt_id is not null)),
  check (status <> 'revoked' or coalesce(btrim(note) <> '', false))
);
create index publication_receipts_current on public.publication_receipts (work_item_code, id desc);

-- What one dependent needs from one PEWORK prerequisite. An edge without a row is not satisfied.
-- implementation: the named paths, exactly as in the pinned accepted scope, must be published.
-- read-only-recovery, test-only: the declarer states that the dependent's work changes no product code and does not need
-- the prerequisite published. The note says why. The prerequisite must still be settled.
-- Every row is about the dependent as it was written then: declared_for is its card_declaration_mark. Once the
-- dependent's title, body, lane or dependencies change, the row stops counting until it is declared again.
create table public.dependency_requirements (
  dependent_code text not null check (dependent_code ~ '^PEWORK-[1-9][0-9]*$'),
  dependency_code text not null check (dependency_code ~ '^PEWORK-[1-9][0-9]*$'),
  work_scope text not null check (work_scope in ('implementation', 'read-only-recovery', 'test-only')),
  accepted_scope_id bigint references public.accepted_scopes(id),
  required_paths text[],
  note text,
  declared_for text not null,
  declared_by uuid not null references public.agents(id),
  declared_at timestamptz not null default now(),
  primary key (dependent_code, dependency_code),
  check (case when work_scope = 'implementation'
    then accepted_scope_id is not null and coalesce(cardinality(required_paths), 0) > 0
      and array_position(required_paths, null) is null
    else accepted_scope_id is null and required_paths is null and coalesce(btrim(note) <> '', false) end)
);

-- Writers of proof exclude claimers, so a revocation or a new scope and a claim cannot both succeed on the old proof.
create function public.lock_publication_proof() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(174832901, 2222);
  return null;
end
$$;
create trigger accepted_scopes_serialization before insert on public.accepted_scopes
  for each statement execute function public.lock_publication_proof();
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

-- The attempt of a settled card, kept settled until this transaction ends. NOWAIT because the caller holds the proof
-- lock, and a claim or resume that holds the card waits for that lock: waiting here would deadlock the two.
create function public.hold_settled_card(p_code text) returns integer
language plpgsql volatile set search_path = public, pg_temp as $$
declare card public.work_items;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'publication proof: requires READ COMMITTED' using errcode = '25001';
  end if;
  select * into card from public.work_items w where w.code = p_code for share nowait;
  if card.id is null or card.state not in ('Review', 'Ready for publication', 'Done') then
    raise exception 'publication proof: % is not in Review, Ready for publication or Done', p_code
      using errcode = 'check_violation';
  end if;
  return card.attempt;
end
$$;

create function public.check_accepted_scope() returns trigger
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  if new.attempt is distinct from public.hold_settled_card(new.work_item_code)
     or new.rework_event_id is distinct from public.publication_rework_mark(new.work_item_code)
     or new.replaces_scope_id is distinct from
        (select coalesce(max(s.id), 0) from public.accepted_scopes s where s.work_item_code = new.work_item_code) then
    raise exception 'accepted scope: % changed since it was read; read it again and reprint', new.work_item_code
      using errcode = 'check_violation';
  end if;
  if exists (select 1 from jsonb_each(new.manifest) entry
             where entry.key = '' or jsonb_typeof(entry.value) <> 'string'
               or entry.value #>> '{}' !~ '^[0-7]{6} (blob|tree|commit) [0-9a-f]{40}$') then
    raise exception 'accepted scope: every path needs its git mode, type and object id' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger accepted_scopes_check before insert on public.accepted_scopes
  for each row execute function public.check_accepted_scope();

-- A receipt is recorded only for the card's current attempt and current accepted scope, as the recorder read them, and
-- only for exactly that commit and manifest. A withdrawal is accepted at any time.
create function public.check_publication_receipt() returns trigger
language plpgsql volatile set search_path = public, pg_temp as $$
declare
  scope public.accepted_scopes;
  card_attempt integer;
begin
  if new.status <> 'published' then return new; end if;
  card_attempt := public.hold_settled_card(new.work_item_code);
  select * into scope from public.accepted_scopes s where s.work_item_code = new.work_item_code order by s.id desc limit 1;
  if new.attempt is distinct from card_attempt
     or new.accepted_scope_id is distinct from scope.id
     or scope.attempt is distinct from card_attempt
     or scope.rework_event_id is distinct from public.publication_rework_mark(new.work_item_code)
     or new.replaces_receipt_id is distinct from
        (select coalesce(max(r.id), 0) from public.publication_receipts r where r.work_item_code = new.work_item_code) then
    raise exception 'publication receipt: % changed since it was read; read it again and reprint', new.work_item_code
      using errcode = 'check_violation';
  end if;
  if new.candidate_sha is distinct from scope.candidate_sha or new.manifest is distinct from scope.manifest then
    raise exception 'publication receipt: not the commit and paths of accepted scope % of %', scope.id, new.work_item_code
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger publication_receipts_check before insert on public.publication_receipts
  for each row execute function public.check_publication_receipt();

-- What a card asks for. Claims, attempts, leases, state and evidence do not change it.
create function public.card_declaration_mark(p_code text) returns text
language sql stable security invoker set search_path = public, pg_temp as $$
  select encode(sha256(convert_to(jsonb_build_array(w.title, w.body, w.lane, to_jsonb(w.dependencies))::text, 'UTF8')), 'hex')
  from public.work_items w where w.code = p_code
$$;

create function public.check_dependency_requirement() returns trigger
language plpgsql volatile set search_path = public, pg_temp as $$
begin
  if new.declared_for is distinct from public.card_declaration_mark(new.dependent_code) then
    raise exception 'dependency requirement: % changed since it was read; read it again', new.dependent_code
      using errcode = 'check_violation';
  end if;
  if new.accepted_scope_id is not null and not exists (
       select 1 from public.accepted_scopes s
       where s.id = new.accepted_scope_id and s.work_item_code = new.dependency_code
         and s.manifest ?& new.required_paths) then
    raise exception 'dependency requirement: accepted scope % is not one of % with every required path',
      new.accepted_scope_id, new.dependency_code using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger dependency_requirements_check before insert or update on public.dependency_requirements
  for each row execute function public.check_dependency_requirement();

create trigger accepted_scopes_append_only before update or delete on public.accepted_scopes
  for each row execute function public.forbid_change();
create trigger accepted_scopes_no_truncate before truncate on public.accepted_scopes
  for each statement execute function public.forbid_change();
create trigger publication_receipts_append_only before update or delete on public.publication_receipts
  for each row execute function public.forbid_change();
create trigger publication_receipts_no_truncate before truncate on public.publication_receipts
  for each statement execute function public.forbid_change();

alter table public.accepted_scopes enable row level security;
alter table public.publication_receipts enable row level security;
alter table public.dependency_requirements enable row level security;

-- Empty means every edge is proven. A PEDEC edge is proven by the approved, unsuperseded decision itself. Every
-- other edge needs a PEWORK prerequisite in a settled state and a requirement declared for the dependent as it is. For implementation work that
-- means a paired receipt of the prerequisite's current accepted scope, in which every required path is still the object
-- the requirement pinned. That comparison is the only equivalence: a later scope that kept those objects also counts.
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
        when requirement.declared_for is distinct from public.card_declaration_mark(p_code)
          then 'publication-requirement-outdated:' || edge.code
        when requirement.work_scope <> 'implementation' then null
        when scope.id is null then 'accepted-scope-missing:' || edge.code
        when scope.attempt <> prerequisite.attempt then 'accepted-scope-wrong-attempt:' || edge.code
        when scope.rework_event_id <> public.publication_rework_mark(edge.code)
          then 'accepted-scope-before-rework:' || edge.code
        when receipt.id is null then 'publication-receipt-missing:' || edge.code
        when receipt.status <> 'published' then 'publication-receipt-revoked:' || edge.code
        when receipt.policy is distinct from 'paired-main/1' then 'publication-receipt-other-policy:' || edge.code
        when receipt.attempt <> prerequisite.attempt or receipt.accepted_scope_id <> scope.id
          then 'publication-receipt-other-scope:' || edge.code
        when exists (select 1 from unnest(requirement.required_paths) as needed(path)
               where scope.manifest -> needed.path is distinct from pinned.manifest -> needed.path)
          then 'required-scope-changed:' || edge.code
      end as reason
      from unnest(p_dependencies) as edge(code)
      left join public.work_items prerequisite on prerequisite.code = edge.code
      left join public.dependency_requirements requirement
        on requirement.dependent_code = p_code and requirement.dependency_code = edge.code
      left join public.accepted_scopes pinned on pinned.id = requirement.accepted_scope_id
      left join lateral (
        select a.* from public.accepted_scopes a
        where a.work_item_code = edge.code order by a.id desc limit 1
      ) scope on true
      left join lateral (
        select r.* from public.publication_receipts r
        where r.work_item_code = edge.code order by r.id desc limit 1
      ) receipt on true
    ) as verdict
    where verdict.reason is not null
  ), '{}') end
$$;

-- Admission only: work already Claimed or In progress goes on, and a later revocation does not take its lease away.
create function public.guard_dependency_publication() returns trigger
language plpgsql volatile set search_path = public, pg_temp as $$
declare blockers text[];
begin
  if new.state not in ('Claimed', 'In progress') then return new; end if;
  if tg_op = 'UPDATE' then
    if old.state in ('Claimed', 'In progress') then return new; end if;
    -- The predicate reads the card as it was before this update.
    -- A card with no dependencies before or after has nothing declared, so its text is free to change.
    if cardinality(old.dependencies) + cardinality(new.dependencies) > 0
       and (new.title, new.body, new.lane, new.dependencies) is distinct from (old.title, old.body, old.lane, old.dependencies) then
      raise exception 'dependency publication: a claim or resume cannot change the title, body, lane or dependencies of %', new.code
        using errcode = 'check_violation';
    end if;
  end if;
  if cardinality(new.dependencies) = 0 then return new; end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'dependency publication: claims and resumes require READ COMMITTED' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock_shared(174832901, 2222);
  -- NOWAIT: this session holds its own card, and the holder of a prerequisite may be waiting for that one.
  perform 1 from public.work_items where code = any (new.dependencies) order by code for share nowait;
  blockers := public.dependency_publication_blockers(new.code, new.dependencies);
  if cardinality(blockers) > 0 then
    raise exception 'dependency publication: % may not start: %', new.code, array_to_string(blockers, ', ')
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
  foreach role_name in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if role_name = 'public' or exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.accepted_scopes, public.publication_receipts, public.dependency_requirements from %s', role_name);
      execute format('revoke all on sequence public.accepted_scopes_id_seq, public.publication_receipts_id_seq from %s', role_name);
      execute format('revoke all on function public.lock_publication_proof(), public.hold_settled_card(text), public.check_accepted_scope(), public.check_publication_receipt(), public.check_dependency_requirement(), public.guard_dependency_publication(), public.dependency_publication_blockers(text, text[]), public.publication_rework_mark(text), public.card_declaration_mark(text) from %s', role_name);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select on public.accepted_scopes, public.publication_receipts, public.dependency_requirements to service_role;
    grant execute on function public.dependency_publication_blockers(text, text[]) to service_role;
    grant execute on function public.publication_rework_mark(text) to service_role;
    grant execute on function public.card_declaration_mark(text) to service_role;
  end if;
end
$grants$;

-- The deployed pickup() with three changes. The Done-or-Review dependency test became the shared predicate. Expired
-- leases are released before a card is locked, as in claim_work_item, so the two cannot wait for each other. The answer
-- names the edges that were classified as not being implementation work.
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

  perform public.release_expired_leases();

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
    'non_implementation_dependencies', (select coalesce(jsonb_object_agg(q.dependency_code, q.work_scope || ': ' || q.note), '{}')
      from public.dependency_requirements q
      where q.dependent_code = r.code and q.dependency_code = any (r.dependencies) and q.work_scope <> 'implementation'),
    'next', 'Run: npm run king:landed -- ' || r.code || '. Follow the Next line it prints; if it says Stop (already delivered), call pickup_skip(handle, code, reason). Otherwise work from the repository (AGENTS.md). The lease ends at lease_until and King then releases the ticket; for longer work run: select public.renew_lease(''' || r.code || ''', ''' || v_agent || '''::uuid, interval ''2 hours'');'
  );
end
$function$;

commit;
