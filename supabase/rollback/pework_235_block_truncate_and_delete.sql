-- Undoes 20261220075548_pework_235_block_truncate_and_delete. Only on the owner's instruction: it lets one
-- statement from a service key or the owner role erase the King log again, and there may be no backup.
-- Prefer a forward fix. The grants below assume service_role held Supabase's default privileges before the
-- migration; the live catalog of that time was not recorded here, so compare before running. Re-running the
-- migration file restores the protection.
-- It refuses to run until the session names the owner's decision:
--   set ph.rollback_authorized_by = 'PEDEC-n';
begin;

do $$
begin
  if coalesce(current_setting('ph.rollback_authorized_by', true), '') = '' then
    raise exception 'PEWORK-235 rollback refused: ph.rollback_authorized_by does not name the owner''s decision';
  end if;
end $$;

drop trigger if exists messages_no_truncate on public.messages;
drop trigger if exists work_item_events_no_truncate on public.work_item_events;
drop trigger if exists decisions_no_truncate on public.decisions;

grant truncate, delete on public.messages to service_role;
grant truncate, delete on public.work_item_events to service_role;
grant truncate, delete on public.decisions to service_role;

commit;
