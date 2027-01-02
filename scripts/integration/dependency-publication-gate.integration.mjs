// PEWORK-2222. Disposable PostgreSQL rehearsal of the publication dependency gate against the live function preimages
// in pickup-live-function-snapshot.json. Run with PG_BIN naming a PostgreSQL 17 bin directory:
//   PG_BIN=... node --test scripts/integration/dependency-publication-gate.integration.mjs
// It starts its own cluster on a Unix socket in a temporary directory and never connects anywhere else.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';

const bin = process.env.PG_BIN;
if (!bin) throw new Error('PG_BIN must name a PostgreSQL 17 bin directory');
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const migration = read('../../supabase/migrations/20270102000000_pework_2222_dependency_publication_gate.sql');
const rollback = read('../../supabase/rollback/pework_2222_dependency_publication_gate.sql');
const live = Object.fromEntries(
  JSON.parse(read('./pickup-live-function-snapshot.json')).functions.map((f) => [f.proname, f])
);

const root = mkdtempSync(join(tmpdir(), 'ph-depgate-'));
const data = join(root, 'data');
const port = 55441;
const run = (name, args) => execFileSync(join(bin, name), args, { stdio: 'pipe', timeout: 60000 });
const clients = [];
async function connect(role) {
  const client = new pg.Client({ host: root, port, user: 'postgres', database: 'postgres' });
  await client.connect();
  clients.push(client);
  await client.query("set statement_timeout = '10s'");
  if (role) await client.query(`set role ${role}`);
  return client;
}

const ACTOR = '11111111-1111-4111-8111-111111111111';
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
let db;
let service;

const SIGNATURE = 'public.pickup(text,text,interval)';
const definition = async () =>
  (await db.query('select pg_get_functiondef($1::regprocedure) as def', [SIGNATURE])).rows[0].def;
const md5 = async (signature) =>
  (await db.query('select md5(pg_get_functiondef($1::regprocedure)) as hash', [signature])).rows[0].hash;

before(async () => {
  run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
  run('pg_ctl', ['-D', data, '-l', join(root, 'server.log'), '-o', `-h '' -k ${root} -p ${port}`, '-w', 'start']);
  db = await connect();
  await db.query(read('./dispatch-fixture.sql'));
  await db.query(`
    alter table agents add column handle text unique, add column kind text, add column name text,
      add column role text, add column state text, add column heartbeat timestamptz;
    alter table agents alter column id set default gen_random_uuid(), alter column active set default true;
    alter table work_items add column body text not null default '', add column lane text,
      add column source text not null default 'native';
    alter table work_items drop constraint work_items_state_check;
    alter table work_items add check (state in
      ('Proposed','Claimed','In progress','Blocked','Review','Ready for publication','Done'));
    create table messages(work_item_code text, kind text, subject text);
    create table decisions(code text unique not null, state text not null, superseded_by bigint);
    grant select on messages, decisions to service_role;
    create function forbid_change() returns trigger language plpgsql as $$
    begin
      raise exception '% is append-only', tg_table_name using errcode = 'insufficient_privilege';
    end $$;
  `);
  for (const name of ['release_expired_leases', 'claim_work_item', 'transition_work_item_fenced', 'pickup']) {
    await db.query(live[name].definition);
  }
  await db.query(`revoke execute on function ${SIGNATURE} from public;
    grant execute on function ${SIGNATURE} to service_role`);
  assert.equal(await md5(SIGNATURE), live.pickup.digest, 'fixture pickup is the deployed one');
  assert.equal(await md5('public.claim_work_item(text,uuid,interval)'), live.claim_work_item.digest);
  await db.query('insert into agents(id,active) values ($1,true)', [ACTOR]);
  // A live move between two settled states that the shared fixture does not list.
  await db.query("insert into state_rules values ('Review','Ready for publication')");
  // Supabase can grant new objects to these roles by default; the migration has to take that back.
  await db.query(`
    create role anon;
    create role authenticated;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  `);
  await db.query(migration);
  service = await connect('service_role');
});

after(async () => {
  try {
    await Promise.allSettled(clients.map((client) => client.end()));
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(root, { recursive: true, force: true });
  }
});

// The proof tables are append-only by trigger; the rehearsal owner disables it only to empty them between cases.
beforeEach(async () => {
  // A failed case must not leave its locks behind for the rest.
  await Promise.all(clients.map((client) => client.query('rollback')));
  await db.query(`
    alter table publication_receipts disable trigger publication_receipts_no_truncate;
    truncate publication_receipts, dependency_requirements, work_item_events, work_items, messages, decisions
      restart identity;
    alter table publication_receipts enable trigger publication_receipts_no_truncate;
  `);
});

async function item(code, state = 'Proposed', dependencies = [], extra = {}) {
  const leased = state === 'Claimed' || state === 'In progress';
  await db.query(
    `insert into work_items(code,state,dependencies,attempt,evidence,body,owner_agent_id,claimed_until)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      code,
      state,
      dependencies,
      extra.attempt ?? (state === 'Proposed' ? 0 : 1),
      extra.evidence ?? null,
      extra.body ?? 'P1 | fixture',
      state === 'Proposed' ? null : ACTOR,
      leased ? new Date(Date.now() + 3_600_000) : null,
    ]
  );
}
const NOT_SETTLED = { code: '23514', message: /is not in Review, Ready for publication or Done/ };
const require_ = (dependent, dependency, paths = ['src/a.ts'], candidate = null) =>
  db.query(
    `insert into dependency_requirements(dependent_code,dependency_code,required_paths,candidate_sha,declared_by)
     values ($1,$2,$3,$4,$5)`,
    [dependent, dependency, paths, candidate, ACTOR]
  );
// What a publisher reads from King before it looks at git.
const basis = async (code) =>
  (
    await db.query(
      `select publication_rework_mark($1)::text as rework,
         coalesce((select max(id) from publication_receipts where work_item_code = $1), 0)::text as replaces`,
      [code]
    )
  ).rows[0];
const publish = async (code, { attempt = 1, candidate = SHA, paths = ['src/a.ts'], client = db, read } = {}) => {
  const { rework, replaces } = read ?? (await basis(code));
  return client.query(
    `insert into publication_receipts(work_item_code,attempt,status,candidate_sha,origin_main_sha,mirror_main_sha,
       scope_paths,recorded_by,rework_event_id,replaces_receipt_id)
     values ($1,$2,'published',$3,$4,$4,$5,$6,$7,$8)`,
    [code, attempt, candidate, TIP, paths, ACTOR, rework, replaces]
  );
};
const STALE = { code: '23514', message: /changed since it was read/ };
const revoke = (code, client = db) =>
  client.query(
    `insert into publication_receipts(work_item_code,attempt,status,recorded_by,note)
     values ($1,1,'revoked',$2,'reverted on main')`,
    [code, ACTOR]
  );
const blockers = async (code) =>
  (
    await db.query('select dependency_publication_blockers(code,dependencies) as b from work_items where code=$1', [
      code,
    ])
  ).rows[0].b;
const claim = (code, client = service) => client.query('select * from claim_work_item($1,$2)', [code, ACTOR]);
const row = async (code) => (await db.query('select * from work_items where code=$1', [code])).rows[0];
const events = async () => (await db.query('select count(*)::int as n from work_item_events')).rows[0].n;
let handles = 0;
const pickup = async () => (await service.query('select pickup($1) as r', [`fixture-${(handles += 1)}`])).rows[0].r;

async function assertRefused(code, pattern) {
  const beforeRow = await row(code);
  const beforeEvents = await events();
  await assert.rejects(claim(code), pattern);
  const afterRow = await row(code);
  assert.deepEqual(
    [afterRow.state, afterRow.attempt, afterRow.owner_agent_id],
    [beforeRow.state, beforeRow.attempt, beforeRow.owner_agent_id]
  );
  assert.equal(await events(), beforeEvents);
}

test('the installed pickup differs from the deployed one only by the dependency clause', async () => {
  const deployed = live.pickup.definition;
  const start = deployed.indexOf('    and not exists (\n      select 1 from unnest(w.dependencies)');
  const end = deployed.indexOf('    and not exists (\n      select 1 from public.messages');
  assert.ok(start > 0 && end > start);
  // The hash to compare after deployment; the rollback refuses to restore over any other definition.
  assert.equal(await md5(SIGNATURE), '53a9cece34038c8fa2e4faab4be3ad65');
  assert.equal(
    await definition(),
    deployed.slice(0, start) +
      '    and cardinality(public.dependency_publication_blockers(w.code, w.dependencies)) = 0\n' +
      deployed.slice(end)
  );
});

test('a card without dependencies is claimed as before', async () => {
  await item('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-1'), []);
  assert.equal((await pickup()).code, 'PEWORK-1');
});

test('no prerequisite state satisfies a dependency without a receipt', async () => {
  const states = ['Proposed', 'Claimed', 'In progress', 'Blocked', 'Review', 'Ready for publication', 'Done'];
  for (const [index, state] of states.entries()) {
    const dependency = `PEWORK-${100 + index}`;
    const dependent = `PEWORK-${200 + index}`;
    await item(dependency, state, [], {
      attempt: 1,
      evidence: 'landed on origin and mirror, published, CI green',
      body: 'HOLD',
    });
    await item(dependent, 'Proposed', [dependency]);
    await require_(dependent, dependency);
    await assertRefused(dependent, /not claimable: (prerequisite-unresolved|publication-receipt-missing)/);
  }
  assert.equal((await pickup()).status, 'empty');
});

test('a current receipt releases a settled prerequisite and no unsettled one', async () => {
  for (const [index, state] of ['Review', 'Ready for publication', 'Done'].entries()) {
    const [dependency, dependent] = [`PEWORK-${10 + index}`, `PEWORK-${20 + index}`];
    await item(dependency, state);
    await item(dependent, 'Proposed', [dependency]);
    await require_(dependent, dependency);
    await publish(dependency);
    assert.deepEqual(await blockers(dependent), [], state);
    assert.equal((await claim(dependent)).rows[0].state, 'Claimed');
  }
  for (const [index, state] of ['Proposed', 'Claimed', 'In progress', 'Blocked'].entries()) {
    const [dependency, dependent] = [`PEWORK-${30 + index}`, `PEWORK-${40 + index}`];
    await item(dependency, state, [], { attempt: 1 });
    await item(dependent, 'Proposed', [dependency]);
    await require_(dependent, dependency);
    await assert.rejects(publish(dependency), NOT_SETTLED, state);
    assert.deepEqual(await blockers(dependent), [`prerequisite-unresolved:${dependency}`], state);
  }
});

test('pickup offers a dependent only after publication, through the same predicate', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  assert.equal((await pickup()).status, 'empty');
  await require_('PEWORK-2', 'PEWORK-1');
  assert.equal((await pickup()).status, 'empty');
  await publish('PEWORK-1');
  const offered = await pickup();
  assert.deepEqual([offered.status, offered.code, offered.attempt], ['claimed', 'PEWORK-2', 1]);
});

test('each defective proof is refused with its own reason', async () => {
  await item('PEWORK-1', 'Done', [], { attempt: 2 });
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  const expect = async (reason) => assert.deepEqual(await blockers('PEWORK-2'), [`${reason}:PEWORK-1`]);
  await publish('PEWORK-1', { attempt: 2 });
  await expect('publication-requirement-missing');
  await require_('PEWORK-2', 'PEWORK-1', ['src/a.ts', 'src/b.ts'], SHA);
  await expect('publication-receipt-missing-path');
  await publish('PEWORK-1', { attempt: 1, paths: ['src/a.ts', 'src/b.ts'] });
  await expect('publication-receipt-wrong-attempt');
  await publish('PEWORK-1', { attempt: 2, candidate: OTHER, paths: ['src/a.ts', 'src/b.ts'] });
  await expect('publication-receipt-wrong-candidate');
  await publish('PEWORK-1', { attempt: 2, paths: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  assert.deepEqual(await blockers('PEWORK-2'), []);
  await revoke('PEWORK-1');
  await expect('publication-receipt-revoked');
  await assertRefused('PEWORK-2', /publication-receipt-revoked/);
  // A receipt for another card proves nothing here.
  await item('PEWORK-9', 'Done', [], { attempt: 2 });
  await publish('PEWORK-9', { attempt: 2, paths: ['src/a.ts', 'src/b.ts'] });
  await expect('publication-receipt-revoked');
});

test('one missing edge, an unknown token or an unapproved decision refuses the whole card', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Done');
  await item('PEWORK-3', 'Proposed', ['PEWORK-1', 'PEWORK-2']);
  await item('PEWORK-4', 'Proposed', ['PEWORK-99', '92', 'PEMSG-5', 'DOC-A']);
  await item('PEWORK-5', 'Proposed', ['PEDEC-1']);
  await item('PEWORK-6', 'Proposed', ['PEDEC-2', 'PEDEC-3', 'PEDEC-4']);
  await require_('PEWORK-3', 'PEWORK-1');
  await require_('PEWORK-3', 'PEWORK-2');
  await publish('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-3'), ['publication-receipt-missing:PEWORK-2']);
  assert.deepEqual(await blockers('PEWORK-4'), [
    'unknown-dependency:92',
    'unknown-dependency:DOC-A',
    'unknown-dependency:PEMSG-5',
    'unknown-dependency:PEWORK-99',
  ]);
  await db.query(
    "insert into decisions values ('PEDEC-1','Approved',null),('PEDEC-2','Proposed',null),('PEDEC-3','Approved',7)"
  );
  assert.deepEqual(await blockers('PEWORK-6'), [
    'decision-not-approved:PEDEC-2',
    'decision-not-approved:PEDEC-3',
    'decision-not-approved:PEDEC-4',
  ]);
  assert.equal((await claim('PEWORK-5')).rows[0].state, 'Claimed');
});

test('direct SQL cannot claim past the gate or drop the edges while claiming', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  const raw = (extra = '') =>
    service.query(
      `update work_items set state='Claimed', owner_agent_id=$1, claimed_until=now()+interval '1 hour',
         attempt=attempt+1 ${extra} where code='PEWORK-2'`,
      [ACTOR]
    );
  await assert.rejects(raw(), /not claimable/);
  await assert.rejects(raw(", dependencies='{}'"), /cannot change the dependencies/);
  await assert.rejects(
    service.query(
      `insert into work_items(code,state,dependencies,owner_agent_id,claimed_until)
       values ('PEWORK-3','Claimed','{PEWORK-1}',$1,now()+interval '1 hour')`,
      [ACTOR]
    ),
    /not claimable/
  );
  assert.equal((await row('PEWORK-2')).state, 'Proposed');
});

test('receipts are owner-written, paired and append-only', async () => {
  await item('PEWORK-1', 'Done');
  await assert.rejects(publish('PEWORK-404'), NOT_SETTLED);
  await assert.rejects(publish('PEWORK-1', { client: service }), { code: '42501' });
  await assert.rejects(
    service.query("insert into dependency_requirements values ('PEWORK-2','PEWORK-1','{a}',null,$1)", [ACTOR]),
    { code: '42501' }
  );
  for (const [origin, mirror] of [
    [null, TIP],
    [TIP, null],
  ]) {
    await assert.rejects(
      db.query(
        `insert into publication_receipts(work_item_code,attempt,status,candidate_sha,origin_main_sha,
           mirror_main_sha,scope_paths,recorded_by,rework_event_id,replaces_receipt_id)
         values ('PEWORK-1',1,'published',$1,$2,$3,'{a}',$4,0,0)`,
        [SHA, origin, mirror, ACTOR]
      ),
      { code: '23514' }
    );
  }
  await assert.rejects(publish('PEWORK-1', { paths: [] }), { code: '23514' });
  for (const read of [
    { rework: null, replaces: 0 },
    { rework: 0, replaces: null },
  ]) {
    await assert.rejects(publish('PEWORK-1', { read }), STALE);
  }
  await publish('PEWORK-1');
  await assert.rejects(db.query("update publication_receipts set status='published'"), /append-only/);
  await assert.rejects(db.query('delete from publication_receipts'), /append-only/);
  assert.equal((await service.query('select count(*)::int as n from publication_receipts')).rows[0].n, 1);
});

test('no role can execute or write what it was not granted, whatever the default privileges', async () => {
  const { rows } = await db.query(`
    select p.proname || ':' || r.rolname as grant
    from pg_proc p, pg_roles r
    where p.proname in ('dependency_publication_blockers','guard_dependency_publication','lock_publication_proof',
        'stamp_publication_receipt','publication_rework_mark')
      and r.rolname in ('anon','authenticated','service_role') and has_function_privilege(r.rolname, p.oid, 'execute')
    union all
    select c.relname || ':' || r.rolname || ':write'
    from pg_class c, pg_roles r
    where c.relname in ('publication_receipts','dependency_requirements')
      and r.rolname in ('anon','authenticated','service_role')
      and has_table_privilege(r.rolname, c.oid, 'insert,update,delete,truncate')`);
  assert.deepEqual(rows.map((found) => found.grant).sort(), [
    'dependency_publication_blockers:service_role',
    'publication_rework_mark:service_role',
  ]);
});

const setState = (code, state, client = service) =>
  client.query(
    `update work_items set state=$2, claimed_until=case when $2 = 'In progress' then now()+interval '1 hour' end
     where code=$1`,
    [code, state]
  );

test('rework in the same attempt stops a receipt releasing until a new one is recorded', async () => {
  await item('PEWORK-1', 'Review');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1');
  await publish('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-2'), []);
  await setState('PEWORK-1', 'In progress');
  await setState('PEWORK-1', 'Review');
  assert.equal((await row('PEWORK-1')).attempt, 1);
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-before-rework:PEWORK-1']);
  await assertRefused('PEWORK-2', /before-rework/);
  await publish('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-2'), []);
});

test('a receipt run after rework committed is refused, and the earlier one stays spent', async () => {
  await item('PEWORK-1', 'Review');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1');
  await publish('PEWORK-1');
  await setState('PEWORK-1', 'In progress');
  await assert.rejects(publish('PEWORK-1'), NOT_SETTLED);
  assert.deepEqual(await blockers('PEWORK-2'), ['prerequisite-unresolved:PEWORK-1']);
  await setState('PEWORK-1', 'Review');
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-before-rework:PEWORK-1']);
  await assertRefused('PEWORK-2', /before-rework/);
  // A withdrawal is accepted whatever the card is doing.
  await setState('PEWORK-1', 'In progress');
  await revoke('PEWORK-1');
});

test('a receipt is refused at once while rework is uncommitted', async () => {
  await item('PEWORK-1', 'Review');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1');
  const author = await connect();
  const publisher = await connect();
  await author.query('begin');
  await setState('PEWORK-1', 'In progress', author);
  await assert.rejects(publish('PEWORK-1', { client: publisher }), { code: '55P03' });
  await author.query('commit');
  await assert.rejects(publish('PEWORK-1', { client: publisher }), NOT_SETTLED);
  await setState('PEWORK-1', 'Review');
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-missing:PEWORK-1']);
});

test('a statement read before a rework is refused after the card settles again', async () => {
  await item('PEWORK-1', 'Review');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1', ['src/a.ts'], SHA);
  const read = await basis('PEWORK-1');
  await setState('PEWORK-1', 'In progress');
  await setState('PEWORK-1', 'Review');
  await assert.rejects(publish('PEWORK-1', { read }), STALE);
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-missing:PEWORK-1']);
  await assertRefused('PEWORK-2', /receipt-missing/);
});

test('a replayed statement cannot restore a revoked receipt or displace a newer one', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1');
  const first = await basis('PEWORK-1');
  await publish('PEWORK-1', { read: first });
  await assert.rejects(publish('PEWORK-1', { read: first }), STALE);
  await revoke('PEWORK-1');
  await assert.rejects(publish('PEWORK-1', { read: first }), STALE);
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-revoked:PEWORK-1']);

  const second = await basis('PEWORK-1');
  await publish('PEWORK-1', { read: second });
  await publish('PEWORK-1', { candidate: OTHER });
  await assert.rejects(publish('PEWORK-1', { read: second }), STALE);
  const newest = await db.query('select candidate_sha from publication_receipts order by id desc limit 1');
  assert.equal(newest.rows[0].candidate_sha, OTHER);
});

test('a card change that is not rework leaves a read basis usable', async () => {
  await item('PEWORK-1', 'Review');
  const read = await basis('PEWORK-1');
  await service.query("update work_items set evidence='reviewed' where code='PEWORK-1'");
  await setState('PEWORK-1', 'Ready for publication');
  await publish('PEWORK-1', { read });
});

test('a receipt needs READ COMMITTED, where it sees a revocation committed while it waited', async () => {
  await item('PEWORK-1', 'Done');
  const publisher = await connect();
  await publisher.query('begin isolation level repeatable read');
  await assert.rejects(publish('PEWORK-1', { client: publisher }), { code: '25001' });
  await publisher.query('rollback');
});

test('a later receipt cannot silently drop a published path', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1', ['a']);
  await publish('PEWORK-1', { paths: ['a'] });
  await assert.rejects(publish('PEWORK-1', { paths: ['b'] }), { code: '23514', message: /must keep the published/ });
  assert.deepEqual(await blockers('PEWORK-2'), []);
  await publish('PEWORK-1', { paths: ['a', 'b'] });
  await revoke('PEWORK-1');
  await publish('PEWORK-1', { paths: ['b'] });
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-missing-path:PEWORK-1']);
});

test('an upsert of a held claim is not judged as a new claim, and DO UPDATE cannot claim past the gate', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1');
  await publish('PEWORK-1');
  await claim('PEWORK-2');
  await revoke('PEWORK-1');
  const upsert = (code, action) =>
    service.query(
      `insert into work_items(code,state,dependencies,owner_agent_id,claimed_until,attempt)
       select code,state,dependencies,owner_agent_id,claimed_until,attempt from work_items where code=$1
       on conflict (code) do ${action}`,
      [code]
    );
  await upsert('PEWORK-2', 'nothing');
  await upsert('PEWORK-2', "update set evidence='note'");
  assert.equal((await row('PEWORK-2')).evidence, 'note');
  await item('PEWORK-3', 'Proposed', ['PEWORK-1']);
  await assert.rejects(
    upsert('PEWORK-3', `update set state='Claimed', owner_agent_id='${ACTOR}', claimed_until=now()+interval '1 hour'`),
    /not claimable/
  );
});

async function waitsForLock(client) {
  for (let i = 0; i < 100; i += 1) {
    const state = await db.query('select wait_event_type from pg_stat_activity where pid=$1', [client.processID]);
    if (state.rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('the other session did not wait for a lock');
}

test('a claim waits for an uncommitted revocation and then refuses', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1');
  await publish('PEWORK-1');
  const publisher = await connect();
  await publisher.query('begin');
  await revoke('PEWORK-1', publisher);
  const claiming = assert.rejects(claim('PEWORK-2'), /publication-receipt-revoked/);
  await waitsForLock(service);
  await publisher.query('commit');
  await claiming;
  assert.equal((await row('PEWORK-2')).attempt, 0);
});

test('a revocation waits for an in-flight claim, which keeps its lease', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await require_('PEWORK-2', 'PEWORK-1');
  await publish('PEWORK-1');
  const publisher = await connect();
  await service.query('begin');
  await claim('PEWORK-2');
  const revoking = revoke('PEWORK-1', publisher);
  await waitsForLock(publisher);
  await service.query('commit');
  await revoking;
  assert.equal((await row('PEWORK-2')).state, 'Claimed');
});

// pickup() locks the card it selects before the claim asks for the proof lock; a receipt takes them the other way round.
test('a receipt for a card being claimed is refused instead of deadlocking the claim', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1'], { attempt: 1 });
  await require_('PEWORK-2', 'PEWORK-1');
  await publish('PEWORK-1');
  const publisher = await connect();
  await service.query('begin');
  try {
    await service.query("select 1 from work_items where code='PEWORK-2' for update");
    let done = false;
    const recording = publish('PEWORK-2', { client: publisher })
      .then(
        () => 'recorded',
        (error) => error.code
      )
      .finally(() => {
        done = true;
      });
    for (let i = 0; i < 100 && !done; i += 1) {
      const state = await db.query('select wait_event_type from pg_stat_activity where pid=$1', [publisher.processID]);
      if (state.rows[0]?.wait_event_type === 'Lock') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await claim('PEWORK-2')).rows[0].state, 'Claimed');
    assert.equal(await recording, '55P03');
  } finally {
    await service.query('commit');
  }
});

// Runs last: it removes the gate.
test('rollback restores the deployed pickup and keeps the evidence tables', async () => {
  await item('PEWORK-1', 'Review');
  await publish('PEWORK-1');
  await db.query(rollback);
  assert.equal(await md5(SIGNATURE), live.pickup.digest);
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  assert.equal((await claim('PEWORK-2')).rows[0].state, 'Claimed');
  assert.equal((await db.query('select count(*)::int as n from publication_receipts')).rows[0].n, 1);
});

test('the migration refuses a drifted pickup and leaves nothing behind', async () => {
  await db.query('drop table publication_receipts, dependency_requirements');
  await db.query("alter function pickup(text,text,interval) set statement_timeout = '60s'");
  await assert.rejects(db.query(migration), /definition drifted/);
  await db.query('rollback');
  assert.equal((await db.query("select to_regclass('publication_receipts') as t")).rows[0].t, null);
});
