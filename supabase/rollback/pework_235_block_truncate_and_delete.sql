-- Undoes 20261220075548_pework_235_block_truncate_and_delete. Only on the owner's instruction: it lets one
-- statement from a service key or the owner role erase the King log again, and there may be no backup.
-- Prefer a forward fix. It grants back exactly the two privileges the migration revoked. That service_role held
-- them before is recorded on PEWORK-235 (catalog read of 10 December 2026: TRUNCATE and DELETE on every public
-- table). Re-running the migration file restores the protection.
-- It refuses to run until the session names the owner's decision, and each run uses the name up:
--   set ph.rollback_authorized_by = 'PEDEC-n';
-- It is one statement, so a client that carries on after an error, or rolls back a failed statement by itself,
-- cannot run the rest without the check.
do $$
begin
  if coalesce(current_setting('ph.rollback_authorized_by', true), '') = '' then
    raise exception 'PEWORK-235 rollback refused: ph.rollback_authorized_by does not name the owner''s decision';
  end if;

  drop trigger if exists messages_no_truncate on public.messages;
  drop trigger if exists work_item_events_no_truncate on public.work_item_events;
  drop trigger if exists decisions_no_truncate on public.decisions;

  grant truncate, delete on public.messages to service_role;
  grant truncate, delete on public.work_item_events to service_role;
  grant truncate, delete on public.decisions to service_role;

  perform set_config('ph.rollback_authorized_by', '', false);
end $$;
