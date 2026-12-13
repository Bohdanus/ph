-- DRAFT. NOT APPLIED. Never run against the King project by an implementing agent: schema changes are the owner's
-- (or the schema owner's) call. Written against the live definitions read on 2026-12-13 (claim_work_item,
-- transition_work_item, transition_work_item_fenced, renew_lease, release_expired_leases, work_items_before_update,
-- state_rules). It has been executed only against a minimal stand-in schema in PGlite (PostgreSQL 17 in WASM): it
-- applies, and the claim, lane, expiry, fencing, replay, dependency, lock and cap paths behave as described. It has NOT
-- run against the real King schema: first run it on a Supabase branch, then re-read every function against
-- `pg_get_functiondef` before promoting it.
--
-- Three stages, each safe to apply and keep without the next:
--   1. review leases      (columns, claim_review / renew_review / submit_review / release_review)
--   2. automatic locks    (resource_locks, dependency check + lock-taking claim_work_item, lock release trigger)
--   3. backpressure       (board_settings; claim_work_item re-replaced with the Review cap; no-self-close guard)
-- Stage 3 ships in NOTICE mode (board_settings.review_cap_enforce = 0 and done_guard_enforce = 0): it only raises
-- notices until the owner sets the setting to 1. Stage 2 alone never enforces the cap.
-- Unverified assumptions to check on the branch: work_items.code is UNIQUE (claim_work_item looks rows up by it, and
-- resource_locks references it); work_items.id is bigint (seen in information_schema).

begin;

-- ---------------------------------------------------------------- stage 1: review leases
alter table work_items
  add column if not exists reviewer_agent_id    uuid references agents(id),
  add column if not exists review_claimed_until timestamptz,
  add column if not exists review_attempt       integer not null default 0,
  add column if not exists review_entered_at    timestamptz,
  add column if not exists review_verdict       text check (review_verdict in ('approved', 'changes', 'needs-human')),
  add column if not exists review_note          text;

-- Existing Review rows get their entry time from the event log, so aging works from day one.
update work_items w
   set review_entered_at = e.at
  from (select work_item_id, max(at) at from work_item_events where to_state = 'Review' group by 1) e
 where e.work_item_id = w.id and w.state = 'Review' and w.review_entered_at is null;

create index if not exists work_items_review_queue
  on work_items (review_entered_at, id) where state = 'Review';

-- "changes requested" sends the ticket back to the pool instead of to an owner who may no longer exist.
insert into state_rules (from_state, to_state) values ('Review', 'Proposed') on conflict do nothing;

create table if not exists exclusive_lanes (lane text primary key);   -- shared-writer lanes: one reviewer at a time
-- `lane` is free text today (25 distinct values on 2026-12-13), so this list is only a seed and must be kept in sync by hand;
-- stage 2's lock_keys on the ticket is the precise mechanism and should replace it.
insert into exclusive_lanes (lane) values ('PH program / integration/history'), ('history / atomic publication')
on conflict do nothing;

create or replace function release_expired_review_leases() returns integer
language plpgsql as $$
declare n integer;
begin
  perform set_config('app.actor', '', true);
  -- A lease that died on the last allowed attempt parks the ticket for a human; claim_review would never pick it up again.
  update work_items
     set reviewer_agent_id = null, review_claimed_until = null,
         review_verdict = case when review_attempt >= 3 then 'needs-human' else review_verdict end
   where state = 'Review' and reviewer_agent_id is not null and review_claimed_until <= now();
  get diagnostics n = row_count;
  return n;
end $$;

-- Oldest-in-Review first; never the owner's own ticket; one live lease per exclusive lane; SKIP LOCKED so
-- concurrent reviewers never block on, or double-take, the same row. p_limit is clamped to 5.
create or replace function claim_review(p_agent uuid, p_lease interval default interval '20 minutes',
                                        p_limit integer default 1, p_lane text default null)
returns setof work_items
language plpgsql as $$
begin
  if not exists (select 1 from agents where id = p_agent and active) then
    raise exception 'claim_review: agent % is unknown or inactive', p_agent using errcode = 'insufficient_privilege';
  end if;
  perform release_expired_review_leases();               -- first: it clears app.actor
  perform set_config('app.actor', p_agent::text, true);
  -- One claim_review at a time: SKIP LOCKED gives concurrent callers different rows, and each caller's lane check
  -- runs on its own snapshot, so without this two callers could take two tickets of one exclusive lane.
  perform pg_advisory_xact_lock(hashtext('claim_review'));
  return query
  with picked as (
    select w.id
      from work_items w
     where w.state = 'Review'
       and w.owner_agent_id is distinct from p_agent
       and w.reviewer_agent_id is null
       and w.review_attempt < 3
       and coalesce(w.review_verdict, '') <> 'needs-human'
       and (p_lane is null or w.lane = p_lane)
       and not (w.lane in (select lane from exclusive_lanes)
                and exists (select 1 from work_items o
                             where o.lane = w.lane and o.state = 'Review'
                               and o.reviewer_agent_id is not null and o.review_claimed_until > now()))
     order by w.review_entered_at nulls first, w.id
     limit greatest(1, least(p_limit, 5))
       for update of w skip locked)
  update work_items w
     set reviewer_agent_id = p_agent, review_claimed_until = now() + p_lease, review_attempt = w.review_attempt + 1
    from picked
   where w.id = picked.id
  returning w.*;
end $$;
-- Known limit: with p_limit > 1 two tickets of one exclusive lane can be returned together. Reviewers call with 1.

create or replace function renew_review(p_code text, p_agent uuid, p_attempt integer,
                                        p_lease interval default interval '20 minutes') returns boolean
language plpgsql as $$
declare n integer;
begin
  perform set_config('app.actor', p_agent::text, true);
  update work_items
     set review_claimed_until = now() + p_lease
   where code = p_code and state = 'Review' and reviewer_agent_id = p_agent
     and review_attempt = p_attempt and review_claimed_until > now();
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Fenced and idempotent. approved -> Done (owner kept, as the record of who implemented it); changes -> Proposed with
-- the owner cleared, as transition_work_item does for Proposed. The same verdict from the same attempt is a no-op.
create or replace function submit_review(p_code text, p_agent uuid, p_attempt integer, p_verdict text,
                                         p_note text default null)
returns work_items
language plpgsql as $$
declare r work_items;
begin
  if p_verdict not in ('approved', 'changes') then
    raise exception 'submit_review: verdict must be approved or changes, got %', p_verdict using errcode = 'check_violation';
  end if;
  perform set_config('app.actor', p_agent::text, true);
  select * into r from work_items
   where code = p_code and reviewer_agent_id = p_agent and review_attempt = p_attempt and review_verdict = p_verdict
     and state <> 'Review';
  if r.id is not null then
    return r;                                   -- replay of a verdict already recorded
  end if;
  update work_items
     set state = case p_verdict when 'approved' then 'Done' else 'Proposed' end,
         owner_agent_id = case p_verdict when 'approved' then owner_agent_id else null end,
         claimed_until = null, review_verdict = p_verdict, review_note = p_note,
         review_claimed_until = null
   where code = p_code and state = 'Review' and reviewer_agent_id = p_agent and review_attempt = p_attempt
     and review_claimed_until > now()
  returning * into r;
  if r.id is null then
    raise exception 'fenced: % not held by agent % at attempt % with a live review lease', p_code, p_agent, p_attempt
      using errcode = 'insufficient_privilege';
  end if;
  return r;
end $$;

create or replace function release_review(p_code text, p_agent uuid, p_attempt integer, p_reason text default null)
returns boolean
language plpgsql as $$
declare n integer;
begin
  perform set_config('app.actor', p_agent::text, true);
  update work_items
     set reviewer_agent_id = null, review_claimed_until = null, review_note = p_reason,
         review_verdict = case when review_attempt >= 3 then 'needs-human' else review_verdict end
   where code = p_code and state = 'Review' and reviewer_agent_id = p_agent and review_attempt = p_attempt;
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- work_items_before_update additions (merge into the live body; keep its existing statements):
--   if new.state = 'Review' and old.state is distinct from 'Review' then
--     new.review_entered_at := now(); new.reviewer_agent_id := null; new.review_claimed_until := null;
--     new.review_attempt := 0; new.review_verdict := null;
--   end if;
--   if new.reviewer_agent_id is distinct from old.reviewer_agent_id then
--     insert into work_item_events (work_item_id, event, from_state, to_state, from_owner, to_owner, actor_agent_id)
--     values (old.id, case when new.reviewer_agent_id is null then 'review_release' else 'review_claim' end,
--             old.state, new.state, old.owner_agent_id, new.owner_agent_id, actor);
--   end if;

-- ---------------------------------------------------------------- stage 2: automatic locks
-- A lock is held by a ticket, not by a person: it is taken when the ticket is claimed, extended whenever the
-- ticket's lease is renewed, and dropped when the ticket leaves Claimed/In progress or its lease expires.
create table if not exists resource_locks (
  key        text primary key,                    -- e.g. 'file:.github/workflows/ci.yml', 'lane:history'
  work_item  text not null references work_items(code) on delete cascade,
  agent_id   uuid not null references agents(id),
  held_until timestamptz not null
);
alter table work_items add column if not exists lock_keys text[] not null default '{}';

-- All-or-nothing, in key order (so two claimers can never deadlock). Expired locks are swept first.
create or replace function take_locks(p_code text, p_agent uuid, p_keys text[], p_until timestamptz) returns void
language plpgsql as $$
declare k text;
begin
  delete from resource_locks where held_until <= now();
  foreach k in array (select coalesce(array_agg(x order by x), '{}') from unnest(p_keys) x) loop
    insert into resource_locks (key, work_item, agent_id, held_until) values (k, p_code, p_agent, p_until)
    on conflict (key) do update set held_until = excluded.held_until
      where resource_locks.work_item = p_code;      -- re-taking our own lock extends it; someone else's does not move
    if not found then
      raise exception 'lock % is held by another ticket', k using errcode = 'lock_not_available';
    end if;
  end loop;
end $$;

-- claim_work_item, replaced (stage 2): (a) a PROPOSED ticket's dependencies must not be unfinished: each dependency
-- that exists must be Done or Review (a code that is not on the board is ignored, as it is today; the live function
-- checks nothing, so this IS a behaviour change and is listed in the decisions); (b) lock_keys are taken in the same
-- transaction as the claim, so a failed lock leaves the ticket Proposed. Non-Proposed tickets still return NULL.
create or replace function claim_work_item(p_code text, p_agent uuid, p_lease interval) returns work_items
language plpgsql as $$
declare r work_items; blocked text;
begin
  perform release_expired_leases();
  delete from resource_locks where held_until <= now();
  perform set_config('app.actor', p_agent::text, true);

  select d into blocked
    from work_items w, unnest(w.dependencies) d
   where w.code = p_code and w.state = 'Proposed'
     and exists (select 1 from work_items x where x.code = d and x.state not in ('Done', 'Review'))
   limit 1;
  if blocked is not null then
    raise exception 'dependency % of % is not Done or Review', blocked, p_code using errcode = 'check_violation';
  end if;

  update work_items w
     set state = 'Claimed', owner_agent_id = p_agent, claimed_until = now() + p_lease,
         attempt = w.attempt + 1, last_owner_response = now()
   where w.code = p_code and w.state = 'Proposed'
  returning w.* into r;
  if r.id is not null and cardinality(r.lock_keys) > 0 then
    perform take_locks(r.code, p_agent, r.lock_keys, r.claimed_until);   -- raises, rolling the claim back
  end if;
  return r;
end $$;

-- Locks follow the ticket: dropped the moment it leaves Claimed/In progress (done, blocked, released or expired),
-- extended whenever its lease is renewed.
create or replace function work_items_sync_locks() returns trigger
language plpgsql as $$
begin
  if new.state not in ('Claimed', 'In progress') then
    delete from resource_locks where work_item = new.code;
  elsif new.claimed_until is distinct from old.claimed_until and new.claimed_until is not null then
    update resource_locks set held_until = new.claimed_until where work_item = new.code;
  end if;
  return null;
end $$;
drop trigger if exists work_items_sync_locks on work_items;
create trigger work_items_sync_locks after update of state, claimed_until on work_items
  for each row execute function work_items_sync_locks();
-- release_expired_leases must also `delete from resource_locks where held_until <= now();` (claim_* already do).
-- heartbeat(p_agent, p_state): also renew every lease the agent holds (renew_lease semantics), so a long
-- implementation does not need a hand-written renew_lease call per ticket; the trigger above carries the locks along.

-- ---------------------------------------------------------------- stage 3: backpressure and no self-close
create table if not exists board_settings (key text primary key, value integer not null);
insert into board_settings (key, value) values
  ('review_cap_per_owner', 10), ('review_cap_total', 60), ('review_cap_enforce', 0),
  ('done_guard_enforce', 0)
on conflict do nothing;

-- claim_work_item, re-replaced: stage 2's body plus the Review cap. With review_cap_enforce = 0 it only raises a
-- NOTICE, so applying this stage changes no behaviour until the owner flips the setting.
create or replace function claim_work_item(p_code text, p_agent uuid, p_lease interval) returns work_items
language plpgsql as $$
declare r work_items; blocked text; owned_review integer; total_review integer;
        cap_owner integer; cap_total integer; enforce integer;
begin
  perform release_expired_leases();
  delete from resource_locks where held_until <= now();
  perform set_config('app.actor', p_agent::text, true);

  select d into blocked
    from work_items w, unnest(w.dependencies) d
   where w.code = p_code and w.state = 'Proposed'
     and exists (select 1 from work_items x where x.code = d and x.state not in ('Done', 'Review'))
   limit 1;
  if blocked is not null then
    raise exception 'dependency % of % is not Done or Review', blocked, p_code using errcode = 'check_violation';
  end if;

  select value into cap_owner from board_settings where key = 'review_cap_per_owner';
  select value into cap_total from board_settings where key = 'review_cap_total';
  select value into enforce   from board_settings where key = 'review_cap_enforce';
  select count(*) filter (where owner_agent_id = p_agent), count(*) into owned_review, total_review
    from work_items where state = 'Review';
  if owned_review >= coalesce(cap_owner, 10) or total_review >= coalesce(cap_total, 60) then
    if coalesce(enforce, 0) = 1 then
      raise exception 'review_backlog: % of your tickets and % overall are waiting for review; review before claiming',
        owned_review, total_review using errcode = 'P0001';
    end if;
    raise notice 'review_backlog (not enforced): % of % own, % overall in Review', owned_review, cap_owner, total_review;
  end if;

  update work_items w
     set state = 'Claimed', owner_agent_id = p_agent, claimed_until = now() + p_lease,
         attempt = w.attempt + 1, last_owner_response = now()
   where w.code = p_code and w.state = 'Proposed'
  returning w.* into r;
  if r.id is not null and cardinality(r.lock_keys) > 0 then
    perform take_locks(r.code, p_agent, r.lock_keys, r.claimed_until);
  end if;
  return r;
end $$;

-- No self-close. Review -> Done is accepted when a DIFFERENT agent recorded an approving review, or when the actor is in
-- done_authority (Dot, per PEDEC-31). With done_guard_enforce = 0 a violation is only a notice. Merge into the
-- state-change branch of work_items_before_update:
--   if old.state = 'Review' and new.state = 'Done'
--      and not (new.review_verdict = 'approved' and new.reviewer_agent_id is distinct from old.owner_agent_id)
--      and not exists (select 1 from done_authority where agent_id = actor) then
--     if coalesce((select value from board_settings where key = 'done_guard_enforce'), 0) = 1 then
--       raise exception 'Review -> Done on % needs an approving review by another agent (or done_authority)', old.code
--         using errcode = 'check_violation';
--     end if;
--     raise notice 'Review -> Done on % without an independent approving review (not enforced)', old.code;
--   end if;
create table if not exists done_authority (agent_id uuid primary key references agents(id));

commit;
