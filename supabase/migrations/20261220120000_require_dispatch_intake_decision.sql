-- Requires the reviewed dispatch-admission migration. Deployment requires owner approval.
begin;

-- Only the database owner may record a reviewed intake decision. Missing decisions deny pickup.
create table public.dispatch_intake_decisions (
  work_item_id bigint primary key references public.work_items(id),
  reviewed_title text not null,
  prior_attempt integer not null check (prior_attempt >= 0),
  dependencies text[] not null,
  evidence text,
  disposition text not null check (disposition in ('approved', 'held')),
  source_verified boolean not null default false,
  reason text not null check (length(btrim(reason)) > 0),
  decided_at timestamptz not null default now(),
  check (disposition <> 'approved' or source_verified)
);
alter table public.dispatch_intake_decisions enable row level security;
revoke all on public.dispatch_intake_decisions from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon','authenticated','service_role'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.dispatch_intake_decisions from %I', role_name);
    end if;
  end loop;
end
$$;
create trigger dispatch_intake_serialization
before insert or update or delete or truncate on public.dispatch_intake_decisions
for each statement execute function public.lock_dispatch_admission();

-- Check the old inputs so a claim cannot change the approved evidence or dependencies.
create function public.check_dispatch_intake_decision() returns trigger
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare w record;
begin
  for w in select o.id, o.code, o.title, o.attempt, o.dependencies, o.evidence,
                  n.title as new_title, n.dependencies as new_dependencies, n.evidence as new_evidence
           from new_rows n join old_rows o using (id)
           where n.state = 'Claimed' and o.state <> 'Claimed' loop
    if w.new_title is distinct from w.title
       or w.new_dependencies is distinct from w.dependencies
       or w.new_evidence is distinct from w.evidence
       or not exists (
         select 1 from public.dispatch_intake_decisions d
         where d.work_item_id = w.id and d.prior_attempt = w.attempt
           and d.reviewed_title = w.title and d.dependencies = w.dependencies and d.evidence is not distinct from w.evidence
           and d.disposition = 'approved' and d.source_verified
       ) then
      raise exception 'dispatch: reviewed intake approval required for %', w.code using errcode = 'check_violation';
    end if;
  end loop;
  return null;
end
$$;
revoke all on function public.check_dispatch_intake_decision() from public;
create trigger dispatch_intake_check after update on public.work_items
referencing old table as old_rows new table as new_rows
for each statement execute function public.check_dispatch_intake_decision();
commit;
