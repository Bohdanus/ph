// Runs only against clusters it creates itself. Set PG_BIN to a PostgreSQL bin directory. No connection string is
// accepted, every inherited libpq variable is dropped, and each server is checked to be one of these before use.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const bin = process.env.PG_BIN;
if (!bin) throw new Error('PG_BIN must name a PostgreSQL 17 bin directory');
// PGHOSTADDR or PGSERVICE would redirect a client to another server despite the socket path named below.
for (const key of Object.keys(process.env)) if (/^PG(?!_BIN$)/.test(key)) delete process.env[key];

const port = '55441';
const run = (name, args) => execFileSync(path.join(bin, name), args, { stdio: 'pipe', timeout: 120000 });
const cluster = () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'ph-append-guards-'));
  // pg_ctl takes the server's options as one string.
  assert.doesNotMatch(root, /\s/);

  return { root, data: path.join(root, 'data'), server: ['-h', root, '-p', port, '-U', 'postgres'] };
};
const source = cluster();
const target = cluster();
const start = ({ root, data }) => {
  run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
  run('pg_ctl', ['-D', data, '-l', path.join(root, 'server.log'), '-o', `-h '' -k ${root} -p ${port}`, '-w', 'start']);
};
const stop = ({ data }) => {
  if (existsSync(path.join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', 'stop']);
};
const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const migration = sql('../../supabase/migrations/20261220075548_pework_235_block_truncate_and_delete.sql');
const rollback = sql('../../supabase/rollback/pework_235_block_truncate_and_delete.sql');
const targets = ['decisions', 'messages', 'work_item_events'];
const everything = ['work_items', ...targets, 'message_receipts', 'pool_claims'];
let db;

/** A client of `at`, refused unless the server answering is the one started in its directory, over its socket. */
const connect = async ({ root, data }, database) => {
  const client = new pg.Client({ host: root, port: Number(port), user: 'postgres', database });
  await client.connect();
  try {
    const { rows } = await client.query(
      "select current_setting('data_directory') as data, inet_server_addr() as address"
    );
    assert.deepEqual(rows[0], { data, address: null });
  } catch (error) {
    await client.end();
    throw error;
  }
  return client;
};

before(async () => {
  start(source);
  db = await connect(source, 'postgres');
  await db.query(sql('./append-only-guards-roles.sql'));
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
    for (const at of [source, target]) {
      stop(at);
      rmSync(at.root, { recursive: true, force: true });
    }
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

test('a server other than the one started in its directory is refused', async () => {
  // The source's socket answers, but not from the directory the caller named.
  await assert.rejects(connect({ root: source.root, data: target.data }, 'postgres'), assert.AssertionError);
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
  await assert.rejects(as('king_owner', rollback), /PEWORK-235 rollback refused/);
  assert.deepEqual({ acl: await acl(), guards: await truncateGuards(), rows: await contents() }, before);
  await db.query("set ph.rollback_authorized_by = 'test'");
  await as('king_owner', rollback);
  // One authorization, one run.
  await assert.rejects(as('king_owner', rollback), /PEWORK-235 rollback refused/);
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

test('a decision is protected while Approved, and superseding is the only way out', async () => {
  const insert = `insert into decisions(title, body, state, authority, approved_at)
    values ('t', 'b', 'Approved', 'owner', '2026-01-01') returning code`;
  const { code } = (await as('service_role', insert)).rows[0];
  const update = (set) => as('service_role', `update decisions set ${set} where code = '${code}'`);

  for (const set of ["title = 'x'", "body = 'x'", "authority = 'x'", 'approved_at = now()'])
    await refused(update(set), /immutable/);
  await refused(update("state = 'Superseded', body = 'x'"), /immutable/);
  await assert.rejects(update("state = 'Draft'"), { code: '23514' });
  await update("state = 'Superseded'");
  // The limit of the guard: nothing protects a superseded decision's text.
  assert.equal((await update("body = 'x'")).rowCount, 1);
  await refused(as('king_owner', `delete from decisions where code = '${code}'`), /never deleted/);
});

const roles = "('king_owner', 'service_role', 'service_member')";
const sequences = async (client) => {
  const { rows } = await client.query(
    "select sequencename as name, increment_by::text as step from pg_sequences where schemaname = 'public' order by 1"
  );
  const positions = {};
  for (const { name, step } of rows) {
    const position = await client.query(`select last_value::text as last, is_called from public.${name}`);
    positions[name] = { step, ...position.rows[0] };
  }
  return positions;
};
/** Everything a restore has to bring back besides the rows. */
const manifest = async (client) => {
  const list = async (query) => (await client.query(query)).rows;
  const inPublic = "relnamespace = 'public'::regnamespace";
  const held = {};
  for (const role of ['public', 'king_owner', 'service_role', 'service_member'])
    for (const table of everything) held[`${role} ${table}`] = await privileges(role, table, client);

  return {
    held,
    sequences: await sequences(client),
    roles: await list(`select rolname, rolsuper, rolbypassrls, rolinherit from pg_roles
      where rolname in ${roles} order by 1`),
    memberships: await list(`select roleid::regrole::text as role, member::regrole::text as member from pg_auth_members
      where member::regrole::text in ${roles} order by 1, 2`),
    schema: await list(`select pg_get_userbyid(nspowner) as owner,
      array(select unnest(nspacl)::text order by 1) as acl from pg_namespace where nspname = 'public'`),
    relations: await list(`select relname, relkind, pg_get_userbyid(relowner) as owner, relrowsecurity,
      array(select unnest(relacl)::text order by 1) as acl from pg_class where ${inPublic} order by 1`),
    sequenceColumns: await list(`select c.relname, d.refobjid::regclass::text as tab, d.refobjsubid as col
      from pg_class c left join pg_depend d on d.objid = c.oid and d.deptype in ('a', 'i') and d.refobjsubid > 0
      where c.${inPublic} and c.relkind = 'S' order by 1`),
    constraints: await list(`select conname, pg_get_constraintdef(oid) as definition, convalidated
      from pg_constraint where connamespace = 'public'::regnamespace order by 1`),
    triggers: await list(`select pg_get_triggerdef(t.oid) as definition, t.tgenabled from pg_trigger t
      join pg_class c on c.oid = t.tgrelid where not t.tgisinternal and c.${inPublic} order by 1`),
    functions: await list(`select pg_get_userbyid(proowner) as owner, pg_get_functiondef(oid) as definition
      from pg_proc where pronamespace = 'public'::regnamespace order by proname`),
    policies: await list("select * from pg_policies where schemaname = 'public' order by tablename, policyname"),
  };
};

// Last: it stops the source cluster, so nothing but the dump can be what comes back.
test('restore drill: a new cluster gets the log, its guards and its positions back from a dump', async (t) => {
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
  const expected = await manifest(db);
  assert.equal(Object.keys(expected.sequences).length, 8);
  // A sequence nobody has drawn from has to come back as never called, not as called once.
  assert.equal(expected.sequences.unused_seq.is_called, false);

  const dump = path.join(source.root, 'king.dump');
  let started = performance.now();
  run('pg_dump', [...source.server, '-Fc', '--schema=public', '-f', dump, 'postgres']);
  const dumpMs = performance.now() - started;

  // The accident the guards cannot stop: the owner switches one off first.
  await as(
    'king_owner',
    `alter table messages disable trigger messages_no_truncate; truncate messages cascade;
     alter table messages enable trigger messages_no_truncate`
  );
  assert.equal((await contents()).messages.rows, 0);
  await db.end();
  db = null;
  stop(source);

  start(target);
  const restore = (database) => {
    run('createdb', [...target.server, database]);
    // --clean --if-exists lets the dump's own `public` schema replace the new database's empty one.
    run('pg_restore', [...target.server, '--clean', '--if-exists', '--exit-on-error', '-d', database, dump]);
  };
  const admin = await connect(target, 'postgres');
  try {
    // Without its roles the dump does not restore.
    assert.throws(() => restore('without_roles'), /does not exist/);
    await admin.query(sql('./append-only-guards-roles.sql'));
    started = performance.now();
    restore('restored');
  } catch (error) {
    await admin.end();
    throw error;
  }
  const restoreMs = performance.now() - started;

  const restored = await connect(target, 'restored');
  // Compared part by part, so a failure names what the restore did not bring back.
  const assertRestored = async () => {
    const actual = await manifest(restored);
    for (const part of Object.keys(expected)) assert.deepEqual(actual[part], expected[part], part);
  };
  try {
    assert.deepEqual(await contents(restored), saved);
    // `--clean` recreates `public` without the usage every role has on a new database, and the dump does not say so.
    assert.notDeepEqual((await manifest(restored)).schema, expected.schema);
    await restored.query('grant usage on schema public to public');
    await assertRestored();
    // A lost membership shows up: the manifest is what catches it, since the restore itself succeeds.
    await admin.query('revoke service_role from service_member');
    assert.notDeepEqual(await manifest(restored), expected);
    await admin.query('grant service_role to service_member');
    await assertRestored();

    for (const statement of truncations) {
      await refused(as('king_owner', statement, restored), /append-only/);
      await refused(as('service_role', statement, restored), /permission denied/);
      await refused(as('service_member', statement, restored), /permission denied/);
    }
    for (const table of targets) {
      await refused(as('king_owner', `delete from ${table}`, restored), /append-only|never deleted/);
      await refused(as('service_role', `delete from ${table}`, restored), /permission denied/);
    }
    await refused(as('service_role', "update messages set body = 'x'", restored), /append-only/);
    await refused(as('service_role', "update work_item_events set event = 'x'", restored), /append-only/);

    const next = (name) => String(BigInt(expected.sequences[name].last) + BigInt(expected.sequences[name].step));
    const one = async (statement) => (await as('service_role', statement, restored)).rows[0];
    assert.deepEqual(await one("insert into messages(body) values ('after') returning id::text, code"), {
      id: next('messages_id_seq'),
      code: `PEMSG-${next('pemsg_seq')}`,
    });
    assert.deepEqual(await one('insert into work_items default values returning id::text, code'), {
      id: next('work_items_id_seq'),
      code: `PEWORK-${next('pework_seq')}`,
    });
    assert.deepEqual(
      await one("insert into work_item_events(work_item_id, event) values (1, 'after') returning id::text"),
      { id: next('work_item_events_id_seq') }
    );
    assert.deepEqual(
      await one("insert into decisions(title, body, state) values ('t', 'b', 'Approved') returning id::text, code"),
      { id: next('decisions_id_seq'), code: `PEDEC-${next('pedec_seq')}` }
    );
  } finally {
    await restored.end();
    await admin.end();
  }
  t.diagnostic(
    `restore drill: ${saved.messages.rows} messages, ${saved.work_item_events.rows} events, dump ${statSync(dump).size}` +
      ` bytes in ${dumpMs.toFixed(0)} ms, restore in ${restoreMs.toFixed(0)} ms`
  );
});
