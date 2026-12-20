-- Requires dispatch admission and intake decisions. Roll out with the dispatch owners.
begin;
create table public.dispatch_skip_fences (
  work_item_id bigint primary key references public.work_items(id),
  owner_agent_id uuid not null references public.agents(id),
  attempt integer not null check (attempt > 0),
  transaction_id bigint not null
);
alter table public.dispatch_skip_fences enable row level security;
revoke all on public.dispatch_skip_fences from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon','authenticated','service_role'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.dispatch_skip_fences from %I', role_name);
    end if;
  end loop;
end
$$;
create trigger dispatch_skip_serialization
before insert or update or delete or truncate on public.dispatch_skip_fences
for each statement execute function public.lock_dispatch_admission();

create function public.check_dispatch_skip_fence() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if old.state = 'Claimed' and new.state = 'Proposed'
     and old.claimed_until > clock_timestamp()
     and not exists (
       select 1 from public.dispatch_skip_fences f
       where f.work_item_id = old.id and f.owner_agent_id = old.owner_agent_id
         and f.attempt = old.attempt and f.transaction_id = txid_current()
     ) then
    raise exception 'dispatch: current pickup skip fence required for %', old.code using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function public.check_dispatch_skip_fence() from public;
create trigger dispatch_skip_guard before update on public.work_items
for each row execute function public.check_dispatch_skip_fence();

-- A stale caller receives false and cannot release the current owner's claim.
create function public.skip_dispatch_pickup(p_code text, p_agent uuid, p_attempt integer)
returns boolean language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare w public.work_items; changed integer; previous_actor text;
begin
  perform pg_advisory_xact_lock(174832901, 41001);
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'dispatch writes require READ COMMITTED' using errcode = '25001';
  end if;
  select * into w from public.work_items where code = p_code for update;
  if not found or p_agent is null or p_attempt is null or w.state <> 'Claimed'
     or w.owner_agent_id is distinct from p_agent or w.attempt is distinct from p_attempt
     or w.claimed_until is null or w.claimed_until <= clock_timestamp()
     or not exists (select 1 from public.agents where id = p_agent and active) then
    return false;
  end if;
  insert into public.dispatch_skip_fences values (w.id, p_agent, p_attempt, txid_current());
  previous_actor := current_setting('app.actor', true);
  perform set_config('app.actor', p_agent::text, true);
  update public.work_items set state = 'Proposed', owner_agent_id = null, claimed_until = null
    where id = w.id and state = 'Claimed' and owner_agent_id = p_agent and attempt = p_attempt;
  get diagnostics changed = row_count;
  perform set_config('app.actor', coalesce(previous_actor, ''), true);
  delete from public.dispatch_skip_fences where work_item_id = w.id;
  return changed = 1;
end
$$;
revoke all on function public.skip_dispatch_pickup(text,uuid,integer) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.skip_dispatch_pickup(text,uuid,integer) to service_role;
  end if;
end
$$;
commit;
