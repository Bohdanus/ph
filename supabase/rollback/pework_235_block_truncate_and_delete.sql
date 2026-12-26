-- Undoes 20261220075548_pework_235_block_truncate_and_delete. Only on the owner's instruction: it lets one
-- statement from a service key or the owner role erase the King log again.
begin;

drop trigger if exists messages_no_truncate on public.messages;
drop trigger if exists work_item_events_no_truncate on public.work_item_events;
drop trigger if exists decisions_no_truncate on public.decisions;

grant truncate, delete on public.messages to service_role;
grant truncate, delete on public.work_item_events to service_role;
grant truncate, delete on public.decisions to service_role;

commit;
