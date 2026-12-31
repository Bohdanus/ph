/** Offline characterization of captured King functions. Never connects to King. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const snapshot = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../integration/pickup-live-function-snapshot.json'),
    'utf8'
  )
);
let db;

beforeAll(async () => {
  db = new PGlite();
  // Only the columns needed by the captured functions. The event trigger is a local observer, not the live trigger.
  await db.exec(`
    create table public.agents (
      id uuid primary key default gen_random_uuid(), handle text unique not null, kind text not null,
      name text, role text, state text, heartbeat timestamptz, active boolean not null default true
    );
    create table public.work_items (
      id bigint generated always as identity primary key, code text unique not null,
      title text not null, body text not null, state text not null default 'Proposed',
      owner_agent_id uuid, attempt integer not null default 0, claimed_until timestamptz,
      last_owner_response timestamptz, source text not null default 'native', evidence text,
      dependencies text[] not null default '{}', lane text
    );
    create table public.messages (work_item_code text, kind text, subject text);
    create table public.observed_events (
      id bigint generated always as identity primary key, code text, from_state text, to_state text,
      actor text, attempt integer
    );
    create function public.observe_work_item_update() returns trigger language plpgsql as $body$
    begin
      if old.state is distinct from new.state then
        insert into public.observed_events(code, from_state, to_state, actor, attempt)
        values(new.code, old.state, new.state, current_setting('app.actor', true), new.attempt);
      end if;
      return new;
    end $body$;
    create trigger observe_work_item_update after update on public.work_items
      for each row execute function public.observe_work_item_update();
  `);
  for (const { definition, digest } of snapshot.functions) {
    expect(createHash('md5').update(definition, 'utf8').digest('hex')).toBe(digest);
    await db.exec(definition);
  }
}, 30_000);

afterAll(async () => db?.close());
beforeEach(async () => {
  await db.exec(`
    truncate public.observed_events, public.messages, public.work_items, public.agents restart identity cascade;
    insert into public.work_items(code, title, body) values
      ('PEWORK-1', 'first', 'P0 | first fixture'), ('PEWORK-2', 'second', 'P0 | second fixture');
  `);
});

const pickup = async () =>
  (await db.query("select public.pickup('offline-agent', 'Offline', interval '3 hours') as result")).rows[0].result;
const claims = async () =>
  (await db.query('select code, state, owner_agent_id, attempt from public.work_items order by code')).rows;
const events = async () =>
  (await db.query('select code, from_state, to_state, actor, attempt from public.observed_events order by id')).rows;

describe('captured legacy pickup after a lost response', () => {
  it('can claim a second item when the caller blindly repeats an already committed request', async () => {
    await pickup(); // The first result is discarded as if the response were lost after commit.
    const afterFirst = await claims();
    expect(afterFirst.map(({ state }) => state)).toEqual(['In progress', 'Proposed']);
    const second = await pickup();
    const afterRetry = await claims();
    expect(second).toMatchObject({ status: 'claimed', code: 'PEWORK-2', attempt: 1 });
    expect(afterRetry.map(({ state, attempt }) => [state, attempt])).toEqual([
      ['In progress', 1],
      ['In progress', 1],
    ]);
    expect(afterRetry[0].owner_agent_id).toBe(afterRetry[1].owner_agent_id);
    expect((await events()).map(({ code, from_state, to_state }) => [code, from_state, to_state])).toEqual([
      ['PEWORK-1', 'Proposed', 'Claimed'],
      ['PEWORK-1', 'Claimed', 'In progress'],
      ['PEWORK-2', 'Proposed', 'Claimed'],
      ['PEWORK-2', 'Claimed', 'In progress'],
    ]);
    expect(
      (await events()).every(({ actor, attempt }) => actor === afterRetry[0].owner_agent_id && attempt === 1)
    ).toBe(true);
  });

  it('also allows two intentional independent requests by the same handle', async () => {
    const first = await pickup();
    const second = await pickup();
    expect([first.code, second.code]).toEqual(['PEWORK-1', 'PEWORK-2']);
    expect(first.agent_id).toBe(second.agent_id);
    expect(first.attempt).toBe(1);
    expect(second.attempt).toBe(1);
  });

  it('rolls back a pickup in a transaction that never commits, allowing a later request to claim once', async () => {
    await db.exec('begin');
    await pickup();
    await db.exec('rollback');
    expect((await claims()).map(({ state, attempt }) => [state, attempt])).toEqual([
      ['Proposed', 0],
      ['Proposed', 0],
    ]);
    expect(await events()).toEqual([]);
    expect(await pickup()).toMatchObject({ status: 'claimed', code: 'PEWORK-1', attempt: 1 });
  });

  it('returns an explicit empty response without taking another claim', async () => {
    await pickup();
    await pickup();
    const before = await claims();
    expect(await pickup()).toMatchObject({ status: 'empty' });
    expect(await claims()).toEqual(before);
    expect(await events()).toHaveLength(4);
  });

  it('rejects invalid input before changing claims or recording claim events', async () => {
    const before = await claims();
    await expect(db.query("select public.pickup('offline-agent', 'Offline', interval '1 minute')")).rejects.toThrow();
    expect(await claims()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it('exposes zero, one and several plausible active rows without inferring which call caused them', async () => {
    const inspect = async () =>
      (
        await db.query(`
      select w.code, w.attempt, w.state from public.work_items w
      join public.agents a on a.id = w.owner_agent_id
      where a.handle = 'offline-agent' and w.state in ('Claimed', 'In progress')
      order by w.code
    `)
      ).rows;
    expect(await inspect()).toEqual([]);
    await pickup();
    expect(await inspect()).toEqual([{ code: 'PEWORK-1', attempt: 1, state: 'In progress' }]);
    await pickup();
    const before = await claims();
    expect(await inspect()).toEqual([
      { code: 'PEWORK-1', attempt: 1, state: 'In progress' },
      { code: 'PEWORK-2', attempt: 1, state: 'In progress' },
    ]);
    expect(await claims()).toEqual(before);
  });
});
