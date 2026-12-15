-- Minimal disposable King stand-in, including the relevant live state rules and constraints.
create table agents(id uuid primary key, active boolean not null);
create table state_rules(from_state text, to_state text, primary key(from_state,to_state));
insert into state_rules values ('Proposed','Claimed'),('Claimed','In progress'),('Claimed','Proposed'),
  ('In progress','Blocked'),('In progress','Proposed'),('In progress','Review'),
  ('Blocked','In progress'),('Review','In progress'),('Review','Done');
create table work_items(
  id bigint generated always as identity primary key,
  code text unique not null, title text not null default 'fixture', state text not null default 'Proposed'
    check(state in ('Proposed','Claimed','In progress','Blocked','Review','Done')),
  owner_agent_id uuid references agents(id), claimed_until timestamptz, attempt integer not null default 0,
  dependencies text[] not null default '{}', evidence text, last_owner_response timestamptz,
  check ((state='Proposed') = (owner_agent_id is null)),
  check ((state in ('Claimed','In progress')) = (claimed_until is not null))
);
create table work_item_events(id bigint generated always as identity primary key, work_item_id bigint not null,
  from_state text, to_state text, from_owner uuid, to_owner uuid);
create function work_items_before_update() returns trigger language plpgsql as $$
begin
  if new.state is distinct from old.state then
    if not exists(select 1 from state_rules where from_state=old.state and to_state=new.state) then
      raise exception 'illegal transition' using errcode='check_violation';
    end if;
    insert into work_item_events(work_item_id,from_state,to_state,from_owner,to_owner)
      values(old.id,old.state,new.state,old.owner_agent_id,new.owner_agent_id);
  end if;
  return new;
end $$;
create trigger work_items_guard before update on work_items for each row execute function work_items_before_update();
create function release_expired_leases() returns integer language plpgsql as $$
declare n integer;
begin
  update work_items set state='Proposed',owner_agent_id=null,claimed_until=null
  where state in ('Claimed','In progress') and claimed_until < now();
  get diagnostics n = row_count;
  return n;
end $$;
create function claim_work_item(p_code text,p_agent uuid,p_lease interval default interval '30 minutes')
returns work_items language plpgsql set search_path=public as $$
declare r work_items;
begin
  perform release_expired_leases();
  perform set_config('app.actor',p_agent::text,true);
  update work_items w set state='Claimed',owner_agent_id=p_agent,claimed_until=now()+p_lease,
    attempt=w.attempt+1,last_owner_response=now()
  where w.code=p_code and w.state='Proposed' returning w.* into r;
  return r;
end $$;
-- Simulate the shared trusted connector without granting it ownership of protected receipts.
create role service_role bypassrls;
grant usage on schema public to service_role;
grant select,insert,update,delete on agents, work_items, work_item_events to service_role;
grant select,insert,update,delete,truncate on state_rules to service_role;
grant usage,select on all sequences in schema public to service_role;
