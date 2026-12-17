-- King dispatch admission. Deployment requires a reviewed rollout and rollback.
-- All ordinary work-item/agent writes take this transaction lock before row locks.
-- READ COMMITTED permits the volatile AFTER STATEMENT checks to see commits made while waiting.
begin;

create function public.lock_dispatch_admission() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'dispatch writes require READ COMMITTED' using errcode = '25001';
  end if;
  perform pg_advisory_xact_lock(174832901, 41001);
  return null;
end
$$;

create trigger dispatch_write_serialization
before insert or update or delete or truncate on public.work_items
for each statement execute function public.lock_dispatch_admission();

create trigger dispatch_agent_serialization
before insert or update or delete or truncate on public.agents
for each statement execute function public.lock_dispatch_admission();

-- The existing state guard consults state_rules. Shared connectors must not rewrite its policy.
-- Owner migrations may change it while holding the same admission lock.
revoke insert, update, delete, truncate on public.state_rules from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon','authenticated','service_role'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke insert, update, delete, truncate on public.state_rules from %I', role_name);
    end if;
  end loop;
end
$$;
create trigger dispatch_rules_serialization
before insert or update or delete or truncate on public.state_rules
for each statement execute function public.lock_dispatch_admission();

-- Only the database owner may issue a receipt after reviewing a prior attempt.
-- A receipt binds the exact current inputs and prior attempt. It never clears SHA evidence.
create table public.dispatch_retry_receipts (
  work_item_id bigint not null references public.work_items(id),
  prior_attempt integer not null check (prior_attempt > 0),
  dependencies text[] not null,
  evidence text,
  approved_by uuid not null references public.agents(id),
  reason text not null check (length(btrim(reason)) > 0),
  approved_at timestamptz not null default now(),
  primary key (work_item_id, prior_attempt)
);
alter table public.dispatch_retry_receipts enable row level security;
revoke all on public.dispatch_retry_receipts from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon','authenticated','service_role'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.dispatch_retry_receipts from %I', role_name);
    end if;
  end loop;
end
$$;
create trigger dispatch_receipt_serialization
before insert or update or delete or truncate on public.dispatch_retry_receipts
for each statement execute function public.lock_dispatch_admission();

-- Claim receipts are written only by the admission trigger. Legacy attempts require a separately
-- reviewed owner migration to bootstrap a receipt; the event log is not an authorization source.
create table public.dispatch_claim_admissions (
  work_item_id bigint not null references public.work_items(id),
  attempt integer not null check (attempt >= 0),
  admission_kind text not null default 'verified' check (admission_kind in ('verified', 'legacy-reviewed')),
  review_note text,
  owner_agent_id uuid not null references public.agents(id),
  dependencies text[] not null,
  admitted_at timestamptz not null default now(),
  primary key (work_item_id, attempt),
  check (admission_kind = 'verified' or nullif(btrim(review_note), '') is not null)
);
alter table public.dispatch_claim_admissions enable row level security;
revoke all on public.dispatch_claim_admissions from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon','authenticated','service_role'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.dispatch_claim_admissions from %I', role_name);
    end if;
  end loop;
end
$$;

create function public.has_dispatch_admission(item_id bigint, attempt_no integer, owner_id uuid, deps text[])
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.dispatch_claim_admissions r
    where r.work_item_id = item_id and r.attempt = attempt_no and r.owner_agent_id = owner_id
      and r.dependencies = deps)
$$;
revoke all on function public.has_dispatch_admission(bigint,integer,uuid,text[]) from public;

-- The validator's closed source-only exception, using whole-record matching.
create function public.dispatch_source_only(e text) returns boolean
language plpgsql immutable strict set search_path = public, pg_temp as $$
declare
  link text := $rx$https://github[.]com/(?:Bohdanus/ph|drguz69/lightshopy[.]com)/blob/[0-9a-f]{40}/(?:(?![.]{1,2}(?![A-Za-z0-9_.@+-]))[A-Za-z0-9_.@+-]+/)*(?![.]{1,2}(?![A-Za-z0-9_.@+-]))[A-Za-z0-9_.@+-]+(?:#L[1-9][0-9]{0,6}(?:-L[1-9][0-9]{0,6})?)?$rx$;
  links text;
  normalized text;
begin
  if length(e) > 2000 then return false; end if;
  normalized := btrim(regexp_replace(e, '[[:space:]]+', ' ', 'g'));
  links := link || '(?: ; ' || link || ')*';
  return normalized ~ ('^(?:' || links || '|Exact source ' || links ||
    ' ; static source reasoning(?: and executed arithmetic counterexample)?; (?:no test execution in this planning pass|actual focused source tests required)[.]?)$');
end
$$;

create function public.assert_dispatch_dependencies(w public.work_items, admission boolean default true) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  dep text;
  dep_state text;
  dep_count bigint;
  evidence_without_uuids text;
begin
  if not exists (select 1 from public.agents where id = w.owner_agent_id and active) then
    raise exception 'dispatch: active agent required' using errcode = 'check_violation';
  end if;
  if w.dependencies is null then
    raise exception 'dispatch: dependencies unavailable' using errcode = 'check_violation';
  end if;
  foreach dep in array w.dependencies loop
    if dep is null or dep = '' then
      raise exception 'dispatch: malformed dependency' using errcode = 'check_violation';
    end if;
    select count(*), min(state) into dep_count, dep_state from public.work_items where code = dep;
    if dep_count <> 1 or dep_state <> 'Done' then
      raise exception 'dispatch: dependency % is missing, ambiguous or not Done', dep using errcode = 'check_violation';
    end if;
  end loop;
  if admission and w.attempt > 1 and not exists (
    select 1 from public.dispatch_retry_receipts r join public.agents a on a.id = r.approved_by and a.active
    where r.work_item_id = w.id and r.prior_attempt = w.attempt - 1
      and r.dependencies = w.dependencies and r.evidence is not distinct from w.evidence
  ) then
    raise exception 'dispatch: prior attempt requires owner disposition for %', w.code using errcode = 'check_violation';
  end if;
  if not admission then return; end if;
  -- Stored edges are hard until classifications and partial receipts have an authoritative representation.
  evidence_without_uuids := regexp_replace(coalesce(w.evidence, ''),
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '', 'gi');
  if not (length(coalesce(w.evidence, '')) <= 1000
          and coalesce(public.dispatch_source_only(coalesce(w.evidence, '')), false))
     and evidence_without_uuids ~* $rx$\m[0-9a-f]{9,40}\M$rx$ then
    raise exception 'dispatch: evidence requires reconciliation for %', w.code using errcode = 'check_violation';
  end if;
end
$$;

-- Check the actual transition and prohibit changing admission inputs in the claiming statement.
create function public.guard_dispatch_transition() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.state <> 'Proposed' or new.owner_agent_id is not null or new.claimed_until is not null or new.attempt <> 0 then
      raise exception 'dispatch: insert must create unowned Proposed work' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.id is distinct from old.id or new.code is distinct from old.code then
    raise exception 'dispatch: work identity is immutable' using errcode = 'check_violation';
  end if;
  if new.state = 'Claimed' and old.state <> 'Claimed' then
    if old.state <> 'Proposed' or old.owner_agent_id is not null or old.claimed_until is not null
      or new.dependencies is distinct from old.dependencies or new.evidence is distinct from old.evidence then
      raise exception 'dispatch: claim requires unchanged, unowned Proposed work' using errcode = 'check_violation';
    end if;
    if new.owner_agent_id is null or not exists
      (select 1 from public.agents where id = new.owner_agent_id and active) then
      raise exception 'dispatch: active agent required' using errcode = 'check_violation';
    end if;
    if old.attempt < 0 or new.claimed_until is null or new.claimed_until <= clock_timestamp()
      or new.attempt is distinct from old.attempt + 1 then
      raise exception 'dispatch: invalid lease or attempt' using errcode = 'check_violation';
    end if;
  else
    if new.attempt is distinct from old.attempt then
      raise exception 'dispatch: attempt changes only on claim' using errcode = 'check_violation';
    end if;
    if old.state in ('Claimed', 'In progress') and new.state in ('Claimed', 'In progress') then
      if new.owner_agent_id is distinct from old.owner_agent_id
        or new.dependencies is distinct from old.dependencies then
        raise exception 'dispatch: held claim identity and inputs are immutable' using errcode = 'check_violation';
      end if;
    end if;
    if old.state in ('Claimed', 'In progress') and new.state = old.state
      and new.claimed_until is distinct from old.claimed_until
      and (old.claimed_until is null or old.claimed_until <= clock_timestamp()
        or new.claimed_until is null or new.claimed_until <= clock_timestamp()) then
      raise exception 'dispatch: expired lease cannot be renewed' using errcode = 'check_violation';
    end if;
    if new.state = 'In progress' and old.state <> 'In progress' then
      if old.state not in ('Claimed', 'Blocked', 'Review') or new.owner_agent_id is distinct from old.owner_agent_id
        or not exists (select 1 from public.agents where id = new.owner_agent_id and active)
        or new.claimed_until is null or new.claimed_until <= clock_timestamp() or new.attempt < 0
        or not public.has_dispatch_admission(old.id, old.attempt, new.owner_agent_id, new.dependencies) then
        raise exception 'dispatch: resumption requires a recorded current claim and live lease' using errcode = 'check_violation';
      end if;
      if old.state = 'Claimed' and (old.claimed_until is null or old.claimed_until <= clock_timestamp()) then
        raise exception 'dispatch: claim lease expired' using errcode = 'check_violation';
      end if;
    end if;
  end if;
  return new;
end
$$;

create trigger dispatch_transition_guard before insert or update on public.work_items
for each row execute function public.guard_dispatch_transition();

-- Check the final statement state, including sibling rows changed by a bulk update.
-- Eligibility is required at admission. Later dependency changes are allowed and do not revoke a lease.
create function public.check_dispatch_update() returns trigger
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare w public.work_items;
begin
  for w in select n.* from new_rows n join old_rows o using (id)
           where n.state = 'Claimed' and o.state <> 'Claimed' loop
    perform public.assert_dispatch_dependencies(w);
    insert into public.dispatch_claim_admissions(work_item_id, attempt, owner_agent_id, dependencies)
      values (w.id, w.attempt, w.owner_agent_id, w.dependencies);
  end loop;
  for w in select n.* from new_rows n join old_rows o using (id)
           where n.state = 'In progress' and o.state <> 'In progress' loop
    perform public.assert_dispatch_dependencies(w, false);
  end loop;
  return null;
end
$$;

create trigger dispatch_check_update after update on public.work_items
referencing old table as old_rows new table as new_rows
for each statement execute function public.check_dispatch_update();

-- TRUNCATE bypasses row/transition checks, so disallow it on these coordination tables.
create function public.refuse_dispatch_truncate() returns trigger
language plpgsql as $$
begin
  raise exception 'dispatch: truncate requires an explicit maintenance migration' using errcode = 'check_violation';
end
$$;
create trigger dispatch_no_truncate before truncate on public.work_items
for each statement execute function public.refuse_dispatch_truncate();
create trigger dispatch_no_agent_truncate before truncate on public.agents
for each statement execute function public.refuse_dispatch_truncate();

do $$
declare role_name text;
begin
  foreach role_name in array array['anon','authenticated','service_role'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on function public.has_dispatch_admission(bigint,integer,uuid,text[]) from %I', role_name);
      execute format('revoke all on function public.assert_dispatch_dependencies(public.work_items,boolean) from %I', role_name);
      execute format('revoke all on function public.guard_dispatch_transition() from %I', role_name);
      execute format('revoke all on function public.check_dispatch_update() from %I', role_name);
    end if;
  end loop;
end
$$;
revoke all on function public.assert_dispatch_dependencies(public.work_items,boolean) from public;
revoke all on function public.guard_dispatch_transition() from public;
revoke all on function public.check_dispatch_update() from public;
commit;
