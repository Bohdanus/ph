-- Disposable stand-in for the King tables the append-only guards protect, as they were before PEWORK-235.
-- Not a production schema dump. The two functions are copied from the live catalog.
create role king_owner nosuperuser;
create role service_role nosuperuser bypassrls;
-- A role that only inherits service_role, so effective privileges can be checked through membership.
create role service_member nosuperuser in role service_role;
grant usage, create on schema public to king_owner;
grant usage on schema public to service_role;
set role king_owner;

create sequence pework_seq;
create sequence pemsg_seq;
create sequence pedec_seq;
create table work_items(id bigint generated always as identity primary key,
  code text unique not null default ('PEWORK-' || nextval('pework_seq')));
create table messages(id bigint generated always as identity primary key,
  code text unique not null default ('PEMSG-' || nextval('pemsg_seq')), body text not null,
  created_at timestamptz not null default now());
create table work_item_events(id bigint generated always as identity primary key,
  work_item_id bigint not null references work_items(id), event text not null,
  created_at timestamptz not null default now());
create table decisions(id bigint generated always as identity primary key,
  code text unique not null default ('PEDEC-' || nextval('pedec_seq')),
  title text not null, body text not null, state text not null, authority text, approved_at timestamptz,
  updated_at timestamptz not null default now());
create table message_receipts(message_id bigint references messages(id), agent_id text,
  primary key(message_id, agent_id));
create table pool_claims(message_id bigint references messages(id), agent_id text,
  primary key(message_id, agent_id));

create function forbid_change() returns trigger language plpgsql set search_path to 'public' as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'insufficient_privilege';
end $$;
create function decisions_guard() returns trigger language plpgsql set search_path to 'public' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'decisions are never deleted; supersede them' using errcode = 'insufficient_privilege';
  end if;
  if old.state = 'Approved' then
    if new.state not in ('Approved', 'Superseded') then
      raise exception 'approved decision % cannot move to %', old.code, new.state
        using errcode = 'check_violation';
    end if;
    if new.title is distinct from old.title
       or new.body is distinct from old.body
       or new.authority is distinct from old.authority
       or new.approved_at is distinct from old.approved_at then
      raise exception 'approved decision % is immutable; supersede it instead', old.code
        using errcode = 'insufficient_privilege';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger messages_append_only before delete or update on messages
  for each row execute function forbid_change();
create trigger work_item_events_append_only before delete or update on work_item_events
  for each row execute function forbid_change();
create trigger decisions_guard before delete or update on decisions
  for each row execute function decisions_guard();

alter table messages enable row level security;
alter table work_item_events enable row level security;
alter table decisions enable row level security;
grant all on work_items, messages, work_item_events, decisions, message_receipts, pool_claims to service_role;
grant usage, select on all sequences in schema public to service_role;
reset role;
