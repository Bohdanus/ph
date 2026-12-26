-- PEWORK-235: block TRUNCATE on the three append-only tables and remove TRUNCATE and DELETE from service_role.
-- Row-level UPDATE/DELETE triggers already exist (messages_append_only, work_item_events_append_only, decisions_guard).
-- Rehearsed on a scratch schema copy first. No sequences are touched.

drop trigger if exists messages_no_truncate on public.messages;
create trigger messages_no_truncate before truncate on public.messages
  for each statement execute function public.forbid_change();

drop trigger if exists work_item_events_no_truncate on public.work_item_events;
create trigger work_item_events_no_truncate before truncate on public.work_item_events
  for each statement execute function public.forbid_change();

drop trigger if exists decisions_no_truncate on public.decisions;
create trigger decisions_no_truncate before truncate on public.decisions
  for each statement execute function public.forbid_change();

revoke truncate, delete on public.messages from service_role;
revoke truncate, delete on public.work_item_events from service_role;
revoke truncate, delete on public.decisions from service_role;

do $$
declare n_trig int; n_priv int; n_ins int;
begin
  select count(*) into n_trig from pg_trigger t join pg_class c on c.oid = t.tgrelid
   where not t.tgisinternal and t.tgenabled = 'O' and (t.tgtype & 32) <> 0
     and c.relnamespace = 'public'::regnamespace
     and c.relname in ('messages','work_item_events','decisions');
  select count(*) into n_priv from (values ('messages'),('work_item_events'),('decisions')) v(t)
   where has_table_privilege('service_role', 'public.'||v.t, 'TRUNCATE')
      or has_table_privilege('service_role', 'public.'||v.t, 'DELETE');
  select count(*) into n_ins from (values ('messages'),('work_item_events'),('decisions')) v(t)
   where has_table_privilege('service_role', 'public.'||v.t, 'INSERT');
  if n_trig <> 3 or n_priv <> 0 or n_ins <> 3 then
    raise exception 'PEWORK-235 verification failed: truncate triggers=%, tables still granting delete/truncate=%, tables with insert=%', n_trig, n_priv, n_ins;
  end if;
end $$;
