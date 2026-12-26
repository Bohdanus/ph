// Run only against a newly created, local disposable PostgreSQL cluster. Set PG_BIN to its bin directory.
// No connection string is accepted, so this cannot be pointed at the King database.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const bin = process.env.PG_BIN;
if (!bin) throw new Error('PG_BIN must name a PostgreSQL 17 bin directory');
const root = mkdtempSync(path.join(tmpdir(), 'ph-append-guards-'));
const data = path.join(root, 'data');
const port = '55441';
const run = (name, args) => execFileSync(path.join(bin, name), args, { stdio: 'pipe', timeout: 120000 });
const server = ['-h', root, '-p', port, '-U', 'postgres'];
const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const migration = sql('../../supabase/migrations/20261220075548_pework_235_block_truncate_and_delete.sql');
const rollback = sql('../../supabase/rollback/pework_235_block_truncate_and_delete.sql');
const targets = ['decisions', 'messages', 'work_item_events'];
const everything = ['work_items', ...targets, 'message_receipts', 'pool_claims'];
let db;

const connect = async (database) => {
  const client = new pg.Client({ host: root, port: Number(port), user: 'postgres', database });
  await client.connect();
  return client;
};

before(async () => {
  run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
  run('pg_ctl', ['-D', data, '-l', path.join(root, 'server.log'), '-o', `-h '' -k ${root} -p ${port}`, '-w', 'start']);
  db = await connect('postgres');
  await db.query(sql('./append-only-guards-fixture.sql'));
  await db.query(`set role king_owner;
    insert into work_items default values;
    insert into messages(body) values ('original');
    insert into work_item_events(work_item_id, event) values (1, 'claimed');
    insert into decisions(title, body, state, authority) values ('title', 'body', 'Approved', 'owner');
    insert into message_receipts values (1, 'agent');
    insert into pool_claims values (1, 'agent');
    reset role;`);
});

after(async () => {
  try {
    if (db) await db.end();
  } finally {
    if (existsSync(path.join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', 'stop']);
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs `statement` as `role`, leaving no open transaction and no role behind whether or not it fails. */
const as = async (role, statement, client = db) => {
  await client.query(`set role ${role}`);
  try {
    return await client.query(statement);
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    await client.query('reset role');
  }
};
const refused = (promise, pattern) =>
  assert.rejects(promise, (error) => error.code === '42501' && pattern.test(error.message));
const contents = async (client = db) => {
  const result = {};
  for (const table of everything) {
    const { rows } = await client.query(
      `select count(*)::int as rows, md5(coalesce(string_agg(t::text, E'\\n' order by t::text), '')) as digest
       from public.${table} t`
    );
    result[table] = rows[0];
  }
  return result;
};
const privileges = async (role, table, client = db) =>
  (
    await client.query(
      `select coalesce(string_agg(p, ',' order by p), '') as held
       from unnest(array['DELETE','INSERT','SELECT','TRUNCATE','UPDATE']) p
       where has_table_privilege($1, $2, p)`,
      [role, `public.${table}`]
    )
  ).rows[0].held;
const acl = async () =>
  (
    await db.query(`select relname, relacl::text as acl from pg_class
      where oid in ('decisions'::regclass, 'messages'::regclass, 'work_item_events'::regclass) order by relname`)
  ).rows;
const truncateGuards = async (client = db) =>
  (
    await client.query(`select c.relname, t.tgenabled from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where not t.tgisinternal and (t.tgtype & 32) <> 0 order by c.relname`)
  ).rows;

const truncations = [
  'truncate decisions',
  'truncate work_item_events',
  'truncate messages cascade',
  'truncate work_items cascade',
  'truncate messages, message_receipts, pool_claims, decisions, work_item_events',
];

let originalAcl;

test('the migration file is the statement the King ledger records', () => {
  const digest = createHash('md5').update(migration.replace(/\n$/, '')).digest('hex');
  assert.equal(digest, '91162142014a16249ed1611871488d42');
});

test('without the guards, the owner and the service role can both truncate the log', async () => {
  originalAcl = await acl();
  for (const role of ['king_owner', 'service_role']) await as(role, 'begin; truncate work_item_events; rollback');
});

test('TRUNCATE and DELETE are refused after the migration, including cascades and inherited roles', async () => {
  const original = await contents();
  await as('king_owner', migration);
  for (const statement of truncations) {
    await refused(as('king_owner', statement), /append-only/);
    await refused(as('service_role', statement), /permission denied/);
    await refused(as('service_member', statement), /permission denied/);
  }
  for (const table of targets) {
    await refused(as('king_owner', `delete from ${table}`), /append-only|never deleted/);
    await refused(as('service_role', `delete from ${table}`), /permission denied/);
    assert.equal(await privileges('service_role', table), 'INSERT,SELECT,UPDATE');
    assert.equal(await privileges('service_member', table), 'INSERT,SELECT,UPDATE');
  }
  assert.deepEqual(await contents(), original);
  assert.deepEqual(
    await truncateGuards(),
    targets.map((relname) => ({ relname, tgenabled: 'O' }))
  );
});

test('the writes King makes still work', async () => {
  await as('service_role', "insert into messages(body) values ('new')");
  await as('service_role', "insert into work_item_events(work_item_id, event) values (1, 'review')");
  await as('service_role', "insert into decisions(title, body, state, authority) values ('t', 'b', 'Approved', 'o')");
  await as('service_role', "insert into message_receipts values (2, 'agent')");
  await as('service_role', 'delete from pool_claims');
  await as('service_role', "update decisions set state = 'Superseded' where code = 'PEDEC-1'");
  await refused(as('service_role', "update decisions set body = 'changed' where code = 'PEDEC-2'"), /immutable/);
  await refused(as('service_role', "update messages set body = 'changed' where code = 'PEMSG-1'"), /append-only/);
});

test('applying the migration again changes nothing, and the rollback restores the previous grants', async () => {
  const before = { acl: await acl(), guards: await truncateGuards(), rows: await contents() };
  await as('king_owner', migration);
  assert.deepEqual({ acl: await acl(), guards: await truncateGuards(), rows: await contents() }, before);
  const rows = before.rows;
  await as('king_owner', rollback);
  assert.deepEqual(await acl(), originalAcl);
  assert.deepEqual(await truncateGuards(), []);
  assert.deepEqual(await contents(), rows);
});

test('the migration applies nothing when a privilege survives through another grant', async () => {
  await as('king_owner', 'grant truncate on decisions to public');
  await assert.rejects(as('king_owner', migration), /PEWORK-235 verification failed/);
  assert.deepEqual(await truncateGuards(), []);
  assert.match(await privileges('service_role', 'messages'), /DELETE/);
  await as('king_owner', 'revoke truncate on decisions from public');
  await as('king_owner', migration);
});

test('known limit: the table owner can still disable a guard and truncate', async () => {
  await as(
    'king_owner',
    `begin; alter table work_item_events disable trigger work_item_events_no_truncate;
     truncate work_item_events; rollback`
  );
});

test('restore drill: a logical dump brings back a truncated log, its guards and its positions', async (t) => {
  // Row counts and sizes of the order the live log had on 26 December 2026.
  await db.query(`set role king_owner;
    insert into messages(body)
      select (select string_agg(md5(i || ':' || j), '') from generate_series(1, 150) j)
      from generate_series(1, 6200) i;
    insert into work_item_events(work_item_id, event) select 1, md5(i::text) from generate_series(1, 7700) i;
    insert into decisions(title, body, state, authority)
      select 't' || i, md5(i::text), 'Approved', 'owner' from generate_series(1, 29) i;
    reset role;`);
  const saved = await contents();
  const sequences = async (client) =>
    (
      await client.query(`select (select last_value from pework_seq) as pework, (select last_value from pemsg_seq) as
        pemsg, (select last_value from pedec_seq) as pedec, (select last_value from messages_id_seq) as messages_id`)
    ).rows[0];
  const positions = await sequences(db);

  const dump = path.join(root, 'king.dump');
  let started = performance.now();
  run('pg_dump', [...server, '-Fc', '--schema=public', '-f', dump, 'postgres']);
  const dumpMs = performance.now() - started;

  // The accident the guards cannot stop: the owner switches one off first.
  await as(
    'king_owner',
    `alter table messages disable trigger messages_no_truncate; truncate messages cascade;
     alter table messages enable trigger messages_no_truncate`
  );
  assert.equal((await contents()).messages.rows, 0);

  started = performance.now();
  run('createdb', [...server, 'restored']);
  // --clean --if-exists lets the dump's own `public` schema replace the new database's empty one.
  run('pg_restore', [...server, '--clean', '--if-exists', '--exit-on-error', '-d', 'restored', dump]);
  const restoreMs = performance.now() - started;

  const restored = await connect('restored');
  try {
    assert.deepEqual(await contents(restored), saved);
    assert.deepEqual(await sequences(restored), positions);
    assert.deepEqual(
      await truncateGuards(restored),
      targets.map((relname) => ({ relname, tgenabled: 'O' }))
    );
    for (const table of targets)
      assert.equal(await privileges('service_role', table, restored), 'INSERT,SELECT,UPDATE');
    await refused(as('king_owner', 'truncate messages cascade', restored), /append-only/);
    const next = await as('service_role', "insert into messages(body) values ('after') returning id, code", restored);
    assert.ok(Number(next.rows[0].id) > saved.messages.rows);
  } finally {
    await restored.end();
  }
  t.diagnostic(
    `restore drill: ${saved.messages.rows} messages, ${saved.work_item_events.rows} events, dump ${statSync(dump).size}` +
      ` bytes in ${dumpMs.toFixed(0)} ms, restore in ${restoreMs.toFixed(0)} ms`
  );
});
