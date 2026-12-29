-- PEWORK-73 allocator-only migration (derived from the reviewed candidate sql/20, sha256 c4040aca526b21d814d3f6284cefc9896593768837ed6b2015a8c406b5b8e94d).
-- Display codes (PEMSG-n, PEWORK-n, PEDEC-n) are issued by the server only.
--
-- Cause. Each code column defaults to prefix || nextval(seq), but a writer may supply its own code.
-- A supplied code does not advance the sequence, so a later default-only insert draws a number
-- that is already taken and fails on the unique constraint (observed at PEMSG-549/550/552/616 and,
-- on 13 Dec 2026, three times on work_items_code_key).
--
-- Fix:
--   (a) Ordinary writes: the code column has no default. A BEFORE INSERT trigger assigns the next
--       free number from the sequence when no code is supplied, skipping any number already taken
--       (so even a lowered sequence or a stray explicit code cannot cause the collision outage
--       again), and refuses a new code a writer chose (KN422). post_message keeps working unchanged.
--   (b) Legacy import: an explicit new code is accepted only from the owner role, inside a
--       transaction that opted in with set_config('king.legacy_import', 'on', true), for a row with
--       legacy_notion_id (and source = 'notion_archive' where the table has that column), and only
--       at or below the ceiling fixed by this migration while the tables were locked. Every number
--       the sequences issue from now on is above that ceiling, so an import can never take a number
--       an ordinary send is about to use.
--   (c) Upserts that send back an existing row's own code (INSERT ... ON CONFLICT (code)) still work:
--       a supplied code that already exists creates no new number.
--   Codes cannot change on UPDATE (KN403). messages is already append-only.
--   (d) seed_sequence(regclass, bigint), if present, is made owner-only: its caller could no longer
--       setval after the sequence-update revoke, so leaving it executable by service_role would only
--       hide a failure.
--
-- Deliberately NOT in this file: king_send_message and message_send_keys (idempotent send). They are
-- SECURITY DEFINER, take a caller-supplied producer, and duplicate post_message_once; they belong
-- with the PEWORK-77 sender-authentication work.
--
-- It renumbers nothing. High-water marks only rise: setval to greatest(current, max existing).
-- service_role loses UPDATE on the three sequences (nextval needs only USAGE), so it can no longer
-- setval them down. The owner role keeps that power; agents currently connect as the owner, which
-- is the bypass PEWORK-77's rollout step 5 removes. Gaps are expected.
--
-- Apply while writers are quiet. It takes ACCESS EXCLUSIVE on the three tables and gives up after
-- lock_timeout; on 55P03, nothing has changed: retry. Roll back with rollback-73-allocator.sql.

begin;
set local lock_timeout = '5s';
lock table messages, work_items, decisions in access exclusive mode;

create function pg_temp.raise_high_water(p_seq regclass, p_table regclass, p_prefix text) returns bigint
language plpgsql as $$
declare
  existing bigint;
  issued bigint;
  called boolean;
  target bigint;
begin
  execute format('select max(substring(code from %L)::bigint) from %s', '^' || p_prefix || '(\d+)$', p_table)
    into existing;
  execute format('select last_value, is_called from %s', p_seq) into issued, called;
  if not called then
    issued := issued - 1;
  end if;
  target := greatest(issued, coalesce(existing, 0));
  if target > 0 then
    perform setval(p_seq, target, true);
  end if;
  return target;
end $$;

-- Assigns, or admits, the code. tg_argv: prefix, sequence, legacy ceiling (fixed at migration time).
create function king_assign_code() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  prefix text := tg_argv[0];
  seq regclass := tg_argv[1]::regclass;
  ceiling bigint := tg_argv[2]::bigint;
  n bigint;
  taken boolean;
  tries integer := 0;
begin
  if tg_op = 'UPDATE' then
    if new.code is distinct from old.code then
      raise exception '% codes are permanent (% -> %)', tg_table_name, old.code, new.code using errcode = 'KN403';
    end if;
    return new;
  end if;

  if new.code is null then
    loop
      new.code := prefix || nextval(seq);
      execute format('select exists (select 1 from %I.%I where code = $1)', tg_table_schema, tg_table_name)
        into taken using new.code;
      exit when not taken;
      tries := tries + 1;
      if tries >= 1000 then
        raise exception 'no free % code after 1000 draws from %', prefix, seq using errcode = 'KN500';
      end if;
    end loop;
    return new;
  end if;

  -- An existing row's own code (an upsert of that row) creates no number: the unique constraint or
  -- ON CONFLICT decides what happens next. The row is key-share locked so a concurrent delete cannot
  -- retire the code between this check and the insert. (Today none of the three tables allows a
  -- delete in practice: messages and decisions refuse it, and every work item is referenced by its
  -- work_item_events row.)
  execute format('select 1 from %I.%I where code = $1 for key share', tg_table_schema, tg_table_name)
    using new.code;
  get diagnostics tries = row_count;
  if tries > 0 then
    return new;
  end if;

  if new.legacy_notion_id is null or current_setting('king.legacy_import', true) is distinct from 'on'
     or current_user <> 'postgres'
     or coalesce(to_jsonb(new) ->> 'source', 'notion_archive') <> 'notion_archive' then
    raise exception 'code % refused: % codes are assigned by the server; omit the column', new.code, tg_table_name
      using errcode = 'KN422';
  end if;
  n := substring(new.code from '^' || prefix || '(\d+)$')::bigint;
  if n is null or n <= 0 then
    raise exception 'legacy code % is not of the form %<n>', new.code, prefix using errcode = 'KN422';
  end if;
  if n > ceiling then
    raise exception 'legacy code % is above the import ceiling %; import it without a code', new.code, ceiling
      using errcode = 'KN422';
  end if;
  return new;
end $$;

-- Runs after every other BEFORE trigger (they run in name order): no later trigger may change the code.
create function king_check_code_unchanged() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and new.code is not distinct from old.code then
    -- Unchanged codes are not re-validated: live King holds two nonconforming codes (RACE-W1, PEWORK-R7).
    return new;
  end if;
  if new.code is null or new.code !~ ('^' || tg_argv[0] || '\d+$') then
    raise exception '% code % is malformed', tg_table_name, new.code using errcode = 'KN422';
  end if;
  if tg_op = 'UPDATE' then
    raise exception '% codes are permanent (% -> %)', tg_table_name, old.code, new.code using errcode = 'KN403';
  end if;
  return new;
end $$;

alter table messages alter column code drop default;
alter table work_items alter column code drop default;
alter table decisions alter column code drop default;

do $$
declare
  t record;
  ceiling bigint;
begin
  for t in select * from (values ('messages', 'PEMSG-', 'pemsg_seq'), ('work_items', 'PEWORK-', 'pework_seq'),
                                 ('decisions', 'PEDEC-', 'pedec_seq')) v(tab, prefix, seq) loop
    ceiling := pg_temp.raise_high_water(t.seq::regclass, t.tab::regclass, t.prefix);
    execute format('create trigger aa_assign_code before insert or update on %I for each row '
                   'execute function king_assign_code(%L, %L, %L)', t.tab, t.prefix, t.seq, ceiling);
    execute format('create trigger zz_check_code before insert or update on %I for each row '
                   'execute function king_check_code_unchanged(%L)', t.tab, t.prefix);
  end loop;
end $$;

-- nextval needs USAGE only; without UPDATE, service_role cannot setval a sequence down.
revoke update on sequence pemsg_seq, pework_seq, pedec_seq from service_role;
revoke all on sequence pemsg_seq, pework_seq, pedec_seq from public, anon, authenticated;

-- seed_sequence (if it exists) can no longer work for service_role; make that explicit.
do $$
begin
  if to_regprocedure('public.seed_sequence(regclass,bigint)') is not null then
    revoke all on function public.seed_sequence(regclass, bigint) from public, anon, authenticated, service_role;
  end if;
end $$;

revoke all on function king_assign_code(), king_check_code_unchanged()
  from public, anon, authenticated, service_role;

drop function pg_temp.raise_high_water(regclass, regclass, text);

-- PostgREST must forget the dropped defaults.
notify pgrst, 'reload schema';

-- ===== Verification inside the same transaction (not part of the file digest). Any failure aborts
-- ===== the whole migration. Test rows are created in sub-transactions that are always rolled back.
do $$
declare
  a uuid := (select id from agents where handle = 'claude-chat-adr-review');
  c text;
  n int;
begin
  select count(*) into n from pg_trigger where tgname = 'aa_assign_code' and tgrelid in ('messages'::regclass, 'work_items'::regclass, 'decisions'::regclass);
  if n <> 3 then raise exception 'VERIFY FAILED: aa_assign_code on % tables', n; end if;
  select count(*) into n from pg_trigger where tgname = 'zz_check_code' and tgrelid in ('messages'::regclass, 'work_items'::regclass, 'decisions'::regclass);
  if n <> 3 then raise exception 'VERIFY FAILED: zz_check_code on % tables', n; end if;
  select count(*) into n from information_schema.columns where table_schema = 'public' and table_name in ('messages','work_items','decisions') and column_name = 'code' and column_default is not null;
  if n <> 0 then raise exception 'VERIFY FAILED: % code defaults remain', n; end if;
  if has_function_privilege('service_role', 'public.seed_sequence(regclass,bigint)', 'execute') then raise exception 'VERIFY FAILED: seed_sequence still executable by service_role'; end if;
  if has_sequence_privilege('service_role', 'pework_seq', 'update') then raise exception 'VERIFY FAILED: service_role can still setval'; end if;
  if not has_sequence_privilege('service_role', 'pework_seq', 'usage') then raise exception 'VERIFY FAILED: service_role lost nextval'; end if;

  -- default-only insert draws a conforming code (rolled back)
  begin
    insert into work_items (title, created_by) values ('verify-73', a) returning code into c;
    if c !~ '^PEWORK-\d+$' then raise exception 'VERIFY FAILED: work_items default code %', c; end if;
    raise exception using errcode = 'KN999', message = 'ok';
  exception when sqlstate 'KN999' then null; end;
  begin
    insert into messages (from_agent_id, to_kind, kind, subject) values (a, 'broadcast', 'UPDATE', 'verify-73') returning code into c;
    if c !~ '^PEMSG-\d+$' then raise exception 'VERIFY FAILED: messages default code %', c; end if;
    raise exception using errcode = 'KN999', message = 'ok';
  exception when sqlstate 'KN999' then null; end;
  begin
    insert into decisions (title, proposed_by) values ('verify-73', a) returning code into c;
    if c !~ '^PEDEC-\d+$' then raise exception 'VERIFY FAILED: decisions default code %', c; end if;
    raise exception using errcode = 'KN999', message = 'ok';
  exception when sqlstate 'KN999' then null; end;

  -- an explicit new code is refused (KN422) on all three tables
  begin
    insert into work_items (code, title, created_by) values ('PEWORK-99999', 'verify-73', a);
    raise exception using errcode = 'KN998', message = 'explicit code accepted';
  exception when sqlstate 'KN422' then null; when sqlstate 'KN998' then raise exception 'VERIFY FAILED: work_items accepted an explicit code'; end;
  begin
    insert into messages (code, from_agent_id, to_kind, kind, subject) values ('PEMSG-99999', a, 'broadcast', 'UPDATE', 'verify-73');
    raise exception using errcode = 'KN998', message = 'explicit code accepted';
  exception when sqlstate 'KN422' then null; when sqlstate 'KN998' then raise exception 'VERIFY FAILED: messages accepted an explicit code'; end;
  begin
    insert into decisions (code, title, proposed_by) values ('PEDEC-99999', 'verify-73', a);
    raise exception using errcode = 'KN998', message = 'explicit code accepted';
  exception when sqlstate 'KN422' then null; when sqlstate 'KN998' then raise exception 'VERIFY FAILED: decisions accepted an explicit code'; end;
end $$;

commit;