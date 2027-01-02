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

import { main as printStatement } from '../king-publication-receipt.mjs';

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
  // Live moves that the shared fixture does not list.
  await db.query(
    "insert into state_rules values ('Review','Ready for publication'), ('Ready for publication','In progress')"
  );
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
    alter table accepted_scopes disable trigger accepted_scopes_no_truncate;
    alter table publication_receipts disable trigger publication_receipts_no_truncate;
    truncate accepted_scopes, publication_receipts, dependency_requirements, work_item_events, work_items, messages, decisions
      restart identity;
    alter table accepted_scopes enable trigger accepted_scopes_no_truncate;
    alter table publication_receipts enable trigger publication_receipts_no_truncate;
  `);
});

// Puts a card in a state without the moves, and so the events, that lead there.
async function force(code, state) {
  const leased = state === 'Claimed' || state === 'In progress';
  await db.query('alter table work_items disable trigger user');
  await db.query(
    `update work_items set state=$2, owner_agent_id=case when $2 = 'Proposed' then null else $3::uuid end,
       claimed_until=case when $4 then now() + interval '1 hour' end where code=$1`,
    [code, state, ACTOR, leased]
  );
  await db.query('alter table work_items enable trigger user');
}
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
const ENTRY = `100644 blob ${'1'.repeat(40)}`;
const CHANGED = `100644 blob ${'2'.repeat(40)}`;
const manifestOf = (paths, entry = ENTRY) => Object.fromEntries(paths.map((path) => [path, entry]));
// What a reviewer or publisher reads from King before looking at git.
const basis = async (code) =>
  (
    await db.query(
      `select w.attempt, publication_rework_mark(w.code)::text as rework,
         coalesce((select max(id) from accepted_scopes where work_item_code = w.code), 0)::text as scope,
         coalesce((select max(id) from publication_receipts where work_item_code = w.code), 0)::text as replaces
       from work_items w where w.code = $1`,
      [code]
    )
  ).rows[0] ?? { attempt: 1, rework: 0, scope: 0, replaces: 0 };
// The reviewer's record of what was accepted; the id is the scope generation.
const accept = async (
  code,
  { attempt, candidate = SHA, paths = ['src/a.ts'], manifest = manifestOf(paths), client = db, read } = {}
) => {
  const at = read ?? (await basis(code));
  const { rows } = await client.query(
    `insert into accepted_scopes(work_item_code,attempt,rework_event_id,replaces_scope_id,candidate_sha,tree_sha,
       manifest,recorded_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [code, attempt ?? at.attempt, at.rework, at.scope, candidate, TIP, manifest, ACTOR]
  );
  return rows[0].id;
};
const publish = async (
  code,
  { attempt, candidate = SHA, paths = ['src/a.ts'], manifest = manifestOf(paths), client = db, read } = {}
) => {
  const at = read ?? (await basis(code));
  return client.query(
    `insert into publication_receipts(work_item_code,attempt,status,policy,accepted_scope_id,replaces_receipt_id,
       candidate_sha,origin_main_sha,mirror_main_sha,manifest,recorded_by)
     values ($1,$2,'published','paired-main/1',$3,$4,$5,$6,$6,$7,$8)`,
    [code, attempt ?? at.attempt, at.scope, at.replaces, candidate, TIP, manifest, ACTOR]
  );
};
const markOf = async (code) => (await db.query('select card_declaration_mark($1) as mark', [code])).rows[0].mark;
const require_ = async (dependent, dependency, paths = ['src/a.ts'], scope) =>
  db.query(
    `insert into dependency_requirements(dependent_code,dependency_code,work_scope,accepted_scope_id,required_paths,
       declared_by,declared_for) values ($1,$2,'implementation',$3,$4,$5,$6)`,
    [dependent, dependency, scope ?? (await basis(dependency)).scope, paths, ACTOR, await markOf(dependent)]
  );
const classify = async (dependent, dependency, workScope, note = 'repairs its own open pull request', mark) =>
  db.query(
    `insert into dependency_requirements(dependent_code,dependency_code,work_scope,note,declared_by,declared_for)
     values ($1,$2,$3,$4,$5,$6)`,
    [dependent, dependency, workScope, note, ACTOR, mark ?? (await markOf(dependent))]
  );
const STALE = { code: '23514', message: /changed since it was read/ };
const OTHER_SCOPE = { code: '23514', message: /not the commit and paths of accepted scope/ };
const revoke = (code, client = db) =>
  client.query(
    `insert into publication_receipts(work_item_code,attempt,status,recorded_by,note)
     values ($1,1,'revoked',$2,'reverted on main')`,
    [code, ACTOR]
  );
// PEWORK-1 settled, accepted and published; PEWORK-2 depends on it.
async function releasedPair(state = 'Review') {
  await item('PEWORK-1', state);
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await accept('PEWORK-1');
  await require_('PEWORK-2', 'PEWORK-1');
  await publish('PEWORK-1');
}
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

async function assertUnchanged(code, action, pattern) {
  const beforeRow = await row(code);
  const beforeEvents = await events();
  await assert.rejects(action, pattern);
  assert.deepEqual(await row(code), beforeRow);
  assert.equal(await events(), beforeEvents);
}
const assertRefused = (code, pattern) => assertUnchanged(code, () => claim(code), pattern);
const transition = (code, to, client = service, attempt = 1) =>
  client.query('select * from transition_work_item_fenced($1,$2,$3,$4)', [code, ACTOR, to, attempt]);

test('the installed pickup differs from the deployed one only where intended', async () => {
  const deployed = live.pickup.definition;
  const start = deployed.indexOf('    and not exists (\n      select 1 from unnest(w.dependencies)');
  const end = deployed.indexOf('    and not exists (\n      select 1 from public.messages');
  assert.ok(start > 0 && end > start);
  // The hash to compare after deployment; the rollback refuses to restore over any other definition.
  assert.ok(rollback.includes(`'${await md5(SIGNATURE)}'`), `the rollback must expect ${await md5(SIGNATURE)}`);
  const release = '  perform public.release_expired_leases();\n\n';
  const installed = await definition();
  const label = installed.slice(
    installed.indexOf("    'non_implementation_dependencies'"),
    installed.indexOf("    'next', 'Run:")
  );
  assert.ok(label.length > 0 && label.length < 400);
  assert.equal(
    installed.replace(release, '').replace(label, ''),
    deployed.slice(0, start) +
      '    and cardinality(public.dependency_publication_blockers(w.code, w.dependencies)) = 0\n' +
      deployed.slice(end)
  );
  assert.ok(installed.indexOf(release) < installed.indexOf('select w.code into v_code'));
});

test('a card without dependencies is claimed as before', async () => {
  await item('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-1'), []);
  assert.equal((await pickup()).code, 'PEWORK-1');
  await item('PEWORK-2');
  await service.query(
    `update work_items set state='Claimed', owner_agent_id=$1, claimed_until=now()+interval '1 hour', lane='editor'
     where code='PEWORK-2'`,
    [ACTOR]
  );
  assert.equal((await row('PEWORK-2')).state, 'Claimed');
});

test('no prerequisite state satisfies a dependency without a receipt', async () => {
  const states = ['Proposed', 'Claimed', 'In progress', 'Blocked', 'Review', 'Ready for publication', 'Done'];
  for (const [index, state] of states.entries()) {
    const dependency = `PEWORK-${100 + index}`;
    const dependent = `PEWORK-${200 + index}`;
    await item(dependency, 'Done', [], {
      attempt: 1,
      evidence: 'landed on origin and mirror, published, CI green',
      body: 'HOLD',
    });
    await item(dependent, 'Proposed', [dependency]);
    await assertRefused(dependent, /publication-requirement-missing/);
    await accept(dependency);
    await require_(dependent, dependency);
    await force(dependency, state);
    await assertRefused(dependent, /may not start: (prerequisite-unresolved|publication-receipt-missing)/);
  }
  assert.equal((await pickup()).status, 'empty');
});

test('a current receipt releases a settled prerequisite and no unsettled one', async () => {
  for (const [index, state] of ['Review', 'Ready for publication', 'Done'].entries()) {
    const [dependency, dependent] = [`PEWORK-${10 + index}`, `PEWORK-${20 + index}`];
    await item(dependency, state);
    await item(dependent, 'Proposed', [dependency]);
    await accept(dependency);
    await require_(dependent, dependency);
    await publish(dependency);
    assert.deepEqual(await blockers(dependent), [], state);
    assert.equal((await claim(dependent)).rows[0].state, 'Claimed');
  }
  for (const [index, state] of ['Proposed', 'Claimed', 'In progress', 'Blocked'].entries()) {
    const [dependency, dependent] = [`PEWORK-${30 + index}`, `PEWORK-${40 + index}`];
    await item(dependency, state, [], { attempt: 1 });
    await item(dependent, 'Proposed', [dependency]);
    await assert.rejects(accept(dependency), NOT_SETTLED, state);
    await assert.rejects(publish(dependency), NOT_SETTLED, state);
    await classify(dependent, dependency, 'test-only');
    assert.deepEqual(await blockers(dependent), [`prerequisite-unresolved:${dependency}`], state);
  }
});

test('pickup offers a dependent only after publication, through the same predicate', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  assert.equal((await pickup()).status, 'empty');
  await accept('PEWORK-1');
  await require_('PEWORK-2', 'PEWORK-1');
  assert.equal((await pickup()).status, 'empty');
  await publish('PEWORK-1');
  const offered = await pickup();
  assert.deepEqual([offered.status, offered.code, offered.attempt], ['claimed', 'PEWORK-2', 1]);
  assert.deepEqual(offered.non_implementation_dependencies, {});
});

test('each defective proof is refused with its own reason', async () => {
  await item('PEWORK-1', 'Done', [], { attempt: 2 });
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  const expect = async (reason) => assert.deepEqual(await blockers('PEWORK-2'), [`${reason}:PEWORK-1`]);
  await expect('publication-requirement-missing');
  const paths = ['src/a.ts', 'src/b.ts'];
  const first = await accept('PEWORK-1', { paths });
  await require_('PEWORK-2', 'PEWORK-1', paths);
  await expect('publication-receipt-missing');
  // Only the card's current attempt, and only the accepted commit with every accepted path and object.
  await assert.rejects(publish('PEWORK-1', { attempt: 1, paths }), STALE);
  await assert.rejects(publish('PEWORK-1', { candidate: OTHER, paths }), OTHER_SCOPE);
  await assert.rejects(publish('PEWORK-1', { paths: ['src/a.ts'] }), OTHER_SCOPE);
  await assert.rejects(publish('PEWORK-1', { manifest: manifestOf(paths, CHANGED) }), OTHER_SCOPE);
  await expect('publication-receipt-missing');
  await publish('PEWORK-1', { paths });
  assert.deepEqual(await blockers('PEWORK-2'), []);
  await revoke('PEWORK-1');
  await expect('publication-receipt-revoked');
  await assertRefused('PEWORK-2', /publication-receipt-revoked/);
  // A receipt for another card proves nothing here, and its scope cannot be named for this one.
  await item('PEWORK-9', 'Done', [], { attempt: 2 });
  const foreign = await accept('PEWORK-9', { paths });
  await publish('PEWORK-9', { paths });
  await expect('publication-receipt-revoked');
  const at = await basis('PEWORK-1');
  await assert.rejects(publish('PEWORK-1', { paths, read: { ...at, scope: foreign } }), STALE);
  await item('PEWORK-3', 'Proposed', ['PEWORK-1']);
  const NOT_ITS_SCOPE = { code: '23514', message: /is not one of PEWORK-1 with every required path/ };
  await assert.rejects(require_('PEWORK-3', 'PEWORK-1', paths, foreign), NOT_ITS_SCOPE);
  await assert.rejects(require_('PEWORK-3', 'PEWORK-1', ['src/c.ts'], first), NOT_ITS_SCOPE);
  // A new attempt needs its own acceptance, and then its own receipt.
  await publish('PEWORK-1', { paths });
  await db.query("update work_items set attempt=3 where code='PEWORK-1'");
  await expect('accepted-scope-wrong-attempt');
  await assert.rejects(publish('PEWORK-1', { paths }), STALE);
  await accept('PEWORK-1', { paths });
  await expect('publication-receipt-other-scope');
  await publish('PEWORK-1', { paths });
  assert.deepEqual(await blockers('PEWORK-2'), []);
});

test('the statements the script prints are accepted as printed and release the dependent', async () => {
  await item('PEWORK-1', 'Review');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  const path = 'src/[id]/a b.tsx';
  const answers = {
    remote: 'origin\tgit@github.com:drguz69/lightshopy.com.git (fetch)\nmirror\tgit@github.com:Bohdanus/ph.git (fetch)',
    'ls-remote': `${TIP}\trefs/heads/main`,
    'rev-parse': OTHER,
    '--literal-pathspecs': `${ENTRY}\t${path}`,
  };
  const git = ([command]) => ({ status: 0, stdout: answers[command] ?? '' });
  const print = async (mode, ...flags) => {
    const { attempt, replaces } = await basis('PEWORK-1');
    const printed = [];
    const given = ['--ticket', 'PEWORK-1', '--attempt', `${attempt}`, '--candidate', SHA, '--recorded-by', ACTOR];
    const status = printStatement(
      [mode, ...given, '--path', path, '--replaces', mode === 'scope' ? '0' : replaces, ...flags],
      { git, out: (line) => printed.push(line), err: (line) => printed.push(line) }
    );
    assert.equal(status, 0, printed.join());
    return db.query(printed.join('\n'));
  };
  const scope = (await print('scope', '--rework-event', '0')).rows[0].accepted_scope_id;
  await require_('PEWORK-2', 'PEWORK-1', [path], scope);
  await print('receipt', '--scope', scope);
  assert.deepEqual(await blockers('PEWORK-2'), []);
});

test('a new accepted scope of a settled card spends the receipt until that scope is published', async () => {
  for (const [index, state] of ['Review', 'Ready for publication', 'Done'].entries()) {
    const [dependency, dependent] = [`PEWORK-${10 + index}`, `PEWORK-${20 + index}`];
    await item(dependency, state);
    await item(dependent, 'Proposed', [dependency]);
    await accept(dependency, { paths: ['a', 'b'] });
    await require_(dependent, dependency, ['a']);
    await publish(dependency, { paths: ['a', 'b'] });
    const delayed = await basis(dependency);
    const before = await row(dependency);
    // Only b differs: the pinned a is the same object at the new commit, which is the verified equivalence.
    const grown = { a: ENTRY, b: CHANGED };
    await accept(dependency, { candidate: OTHER, manifest: grown });
    assert.deepEqual(await row(dependency), before, 'the card never left its settled state');
    await assertRefused(dependent, new RegExp(`publication-receipt-other-scope:${dependency}`));
    await assert.rejects(publish(dependency, { paths: ['a', 'b'], read: delayed }), STALE);
    await publish(dependency, { candidate: OTHER, manifest: grown });
    assert.deepEqual(await blockers(dependent), []);
    // A scope that replaces or drops the required object does not count, however well it is published.
    for (const manifest of [{ a: CHANGED, b: CHANGED }, { b: CHANGED }]) {
      await accept(dependency, { candidate: TIP, manifest });
      await publish(dependency, { candidate: TIP, manifest });
      await assertRefused(dependent, new RegExp(`required-scope-changed:${dependency}`));
    }
  }
});

test('an accepted scope is exact, current and recorded once', async () => {
  await item('PEWORK-1', 'Review');
  for (const manifest of [{}, [], { a: null }, { a: 'src' }, { '': ENTRY }, { a: ENTRY, b: 7 }])
    await assert.rejects(accept('PEWORK-1', { manifest: JSON.stringify(manifest) }), /manifest|object id|non-object/);
  for (const candidate of [null, 'HEAD', 'a'.repeat(39)])
    await assert.rejects(accept('PEWORK-1', { candidate }), (error) => ['23502', '23514'].includes(error.code));
  const read = await basis('PEWORK-1');
  await assert.rejects(accept('PEWORK-1', { attempt: 2 }), STALE);
  await accept('PEWORK-1', { read });
  await assert.rejects(accept('PEWORK-1', { read }), STALE);
  await setState('PEWORK-1', 'In progress');
  await assert.rejects(accept('PEWORK-1'), NOT_SETTLED);
});

test('evidence of another publication policy does not count until the predicate is taught it', async () => {
  await releasedPair();
  await assert.rejects(
    db.query(
      `insert into publication_receipts(work_item_code,attempt,status,policy,accepted_scope_id,replaces_receipt_id,
         candidate_sha,origin_main_sha,mirror_main_sha,manifest,recorded_by)
       select work_item_code,attempt,status,'primary-main/1',accepted_scope_id,id,candidate_sha,origin_main_sha,
         mirror_main_sha,manifest,recorded_by from publication_receipts`
    ),
    { code: '23514', message: /policy/ }
  );
  // Even a future migration that only widens the constraint releases nothing.
  await db.query('begin');
  await db.query('alter table publication_receipts drop constraint publication_receipts_policy_check');
  await db.query(
    `insert into publication_receipts(work_item_code,attempt,status,policy,accepted_scope_id,replaces_receipt_id,
       candidate_sha,origin_main_sha,mirror_main_sha,manifest,recorded_by)
     select work_item_code,attempt,status,'primary-main/1',accepted_scope_id,id,candidate_sha,origin_main_sha,
       mirror_main_sha,manifest,recorded_by from publication_receipts`
  );
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-other-policy:PEWORK-1']);
  await db.query('rollback');
  assert.deepEqual(await blockers('PEWORK-2'), []);
});

test('read-only recovery and test-only work is released only by an explicit, reasoned classification', async () => {
  await item('PEWORK-1', 'Review');
  await item('PEWORK-9', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1', 'PEWORK-9'], { body: 'P1 | read-only recovery, test-only' });
  await assertRefused('PEWORK-2', /publication-requirement-missing:PEWORK-1, publication-requirement-missing:PEWORK-9/);
  for (const [scope, note] of [
    ['recovery', 'why'],
    ['test-only', null],
    ['test-only', ' '],
    ['implementation', 'urgent'],
  ])
    await assert.rejects(classify('PEWORK-2', 'PEWORK-1', scope, note), { code: '23514' }, `${scope} ${note}`);
  // The classification covers its own edge only.
  await classify('PEWORK-2', 'PEWORK-1', 'read-only-recovery', 'reviews PR 55');
  await assertRefused('PEWORK-2', /may not start: publication-requirement-missing:PEWORK-9$/);
  await classify('PEWORK-2', 'PEWORK-9', 'test-only', 'adds one test');
  // The prerequisite still has to be settled.
  await setState('PEWORK-1', 'In progress');
  await assertRefused('PEWORK-2', /prerequisite-unresolved:PEWORK-1/);
  await setState('PEWORK-1', 'Review');
  const offered = await pickup();
  assert.equal(offered.code, 'PEWORK-2');
  assert.deepEqual(offered.non_implementation_dependencies, {
    'PEWORK-1': 'read-only-recovery: reviews PR 55',
    'PEWORK-9': 'test-only: adds one test',
  });
});

const REVISIONS = {
  title: "title='Build the feature'",
  body: "body='P1 | now change product code'",
  lane: "lane='editor'",
  dependencies: "dependencies='{PEWORK-1,PEDEC-1}'",
};
for (const workScope of ['read-only-recovery', 'test-only', 'implementation']) {
  test(`a ${workScope} edge counts only for the dependent as it was declared`, async () => {
    await item('PEWORK-1', 'Review');
    await accept('PEWORK-1');
    await publish('PEWORK-1');
    await db.query("insert into decisions values ('PEDEC-1','Approved',null)");
    const declare = (mark) =>
      workScope === 'implementation'
        ? require_('PEWORK-2', 'PEWORK-1')
        : classify('PEWORK-2', 'PEWORK-1', workScope, 'why', mark);
    await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
    await declare();
    const start = () => transition('PEWORK-2', 'In progress');
    // Unchanged, it survives evidence, a claim with its new attempt, a release, a second claim and a resume.
    await service.query("update work_items set evidence='a note' where code='PEWORK-2'");
    await claim('PEWORK-2');
    await transition('PEWORK-2', 'Proposed');
    await claim('PEWORK-2');
    await transition('PEWORK-2', 'In progress', service, 2);
    await transition('PEWORK-2', 'Blocked', service, 2);
    await transition('PEWORK-2', 'In progress', service, 2);
    await db.query("update work_items set attempt=1 where code='PEWORK-2'");
    for (const [field, change] of Object.entries(REVISIONS)) {
      const stale = await markOf('PEWORK-2');
      // Running work is not stopped by the revision, its lease renews, and its next start is judged again.
      await service.query(`update work_items set ${change} where code='PEWORK-2'`);
      await start();
      await transition('PEWORK-2', 'Blocked');
      assert.deepEqual(await blockers('PEWORK-2'), ['publication-requirement-outdated:PEWORK-1'], field);
      await assertUnchanged('PEWORK-2', start, /publication-requirement-outdated:PEWORK-1/);
      await force('PEWORK-2', 'Proposed');
      await assertRefused('PEWORK-2', /publication-requirement-outdated:PEWORK-1/);
      await force('PEWORK-2', 'Blocked');
      // A declaration for the card as it was before is refused; one for the card as it is admits it.
      await db.query("delete from dependency_requirements where dependent_code='PEWORK-2'");
      if (workScope !== 'implementation') await assert.rejects(declare(stale), STALE);
      await declare();
      await start();
    }
  });
}

test('a start cannot revise the card in the same statement', async () => {
  await item('PEWORK-1', 'Review');
  await item('PEWORK-2', 'Blocked', ['PEWORK-1']);
  await classify('PEWORK-2', 'PEWORK-1', 'test-only');
  for (const [field, change] of Object.entries(REVISIONS)) {
    const revise = () =>
      service.query(
        `update work_items set state='In progress', claimed_until=now()+interval '1 hour', ${change}
         where code='PEWORK-2'`
      );
    await assertUnchanged('PEWORK-2', revise, /cannot change the title, body, lane or dependencies/, field);
  }
});

test('a fresh resume passes the same predicate as a claim, and a refusal changes nothing', async () => {
  for (const [index, state] of ['Blocked', 'Review', 'Ready for publication'].entries()) {
    const [dependency, dependent] = [`PEWORK-${10 + index}`, `PEWORK-${20 + index}`];
    await item(dependency, 'Done');
    await item(dependent, state, [dependency]);
    const resume = () => transition(dependent, 'In progress');
    await assertUnchanged(dependent, resume, /may not start: publication-requirement-missing/);
    await assertUnchanged(dependent, () => setState(dependent, 'In progress'), /may not start/);
    await accept(dependency);
    await require_(dependent, dependency);
    await assertUnchanged(dependent, resume, /publication-receipt-missing/);
    await publish(dependency);
    const { rows } = await resume();
    assert.deepEqual([rows[0].state, rows[0].attempt], ['In progress', 1], state);
  }
  // No dependencies, no check; and a classified repair of the card's own pull request resumes.
  await item('PEWORK-30', 'Review');
  await transition('PEWORK-30', 'In progress');
  await item('PEWORK-31', 'Review', ['PEWORK-30']);
  await setState('PEWORK-30', 'Review');
  await classify('PEWORK-31', 'PEWORK-30', 'read-only-recovery');
  await transition('PEWORK-31', 'In progress');
});

test('work that is already running goes on after the proof is withdrawn', async () => {
  await releasedPair();
  await claim('PEWORK-2');
  await revoke('PEWORK-1');
  assert.equal((await transition('PEWORK-2', 'In progress')).rows[0].state, 'In progress');
  await service.query("update work_items set claimed_until=now()+interval '2 hours' where code='PEWORK-2'");
  await transition('PEWORK-2', 'In progress');
  await transition('PEWORK-2', 'Blocked');
  await assertUnchanged('PEWORK-2', () => transition('PEWORK-2', 'In progress'), /publication-receipt-revoked/);
  // An insert cannot start work either.
  await assert.rejects(
    service.query(
      `insert into work_items(code,state,dependencies,owner_agent_id,claimed_until)
       values ('PEWORK-3','In progress','{PEWORK-1}',$1,now()+interval '1 hour')`,
      [ACTOR]
    ),
    /may not start/
  );
});

test('one missing edge, an unknown token or an unapproved decision refuses the whole card', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Done');
  await item('PEWORK-3', 'Proposed', ['PEWORK-1', 'PEWORK-2']);
  await item('PEWORK-4', 'Proposed', ['PEWORK-99', '92', 'PEMSG-5', 'DOC-A']);
  await item('PEWORK-5', 'Proposed', ['PEDEC-1']);
  await item('PEWORK-6', 'Proposed', ['PEDEC-2', 'PEDEC-3', 'PEDEC-4']);
  for (const code of ['PEWORK-1', 'PEWORK-2']) {
    await accept(code);
    await require_('PEWORK-3', code);
  }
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
  await assert.rejects(raw(), /may not start/);
  await assert.rejects(raw(", dependencies='{}'"), /cannot change the title, body, lane or dependencies/);
  await assert.rejects(
    service.query(
      `insert into work_items(code,state,dependencies,owner_agent_id,claimed_until)
       values ('PEWORK-3','Claimed','{PEWORK-1}',$1,now()+interval '1 hour')`,
      [ACTOR]
    ),
    /may not start/
  );
  assert.equal((await row('PEWORK-2')).state, 'Proposed');
});

test('scopes and receipts are owner-written, paired and append-only', async () => {
  await item('PEWORK-1', 'Done');
  await assert.rejects(accept('PEWORK-404'), NOT_SETTLED);
  await assert.rejects(publish('PEWORK-404'), NOT_SETTLED);
  await assert.rejects(accept('PEWORK-1', { client: service }), { code: '42501' });
  await assert.rejects(publish('PEWORK-1'), STALE, 'no accepted scope');
  await accept('PEWORK-1');
  await assert.rejects(publish('PEWORK-1', { client: service }), { code: '42501' });
  await assert.rejects(
    service.query(
      `insert into dependency_requirements(dependent_code,dependency_code,work_scope,note,declared_by)
       values ('PEWORK-2','PEWORK-1','test-only','mine',$1)`,
      [ACTOR]
    ),
    { code: '42501' }
  );
  for (const column of ['policy', 'origin_main_sha', 'mirror_main_sha']) {
    const value = (name, given) => (name === column ? 'null' : `'${given}'`);
    await assert.rejects(
      db.query(
        `insert into publication_receipts(work_item_code,attempt,status,policy,accepted_scope_id,replaces_receipt_id,
           candidate_sha,origin_main_sha,mirror_main_sha,manifest,recorded_by)
         select 'PEWORK-1',1,'published',${value('policy', 'paired-main/1')},id,0,candidate_sha,
           ${value('origin_main_sha', TIP)},${value('mirror_main_sha', TIP)},manifest,recorded_by from accepted_scopes`
      ),
      { code: '23514' },
      column
    );
  }
  const read = await basis('PEWORK-1');
  for (const missing of ['scope', 'replaces'])
    await assert.rejects(publish('PEWORK-1', { read: { ...read, [missing]: null } }), STALE);
  await publish('PEWORK-1');
  for (const table of ['accepted_scopes', 'publication_receipts']) {
    await assert.rejects(db.query(`update ${table} set recorded_at=now()`), /append-only/);
    await assert.rejects(db.query(`delete from ${table}`), /append-only/);
    await assert.rejects(db.query(`truncate ${table} cascade`), /append-only/);
    assert.equal((await service.query(`select count(*)::int as n from ${table}`)).rows[0].n, 1);
  }
});

test('no role can execute or write what it was not granted, whatever the default privileges', async () => {
  const { rows } = await db.query(`
    select p.proname || ':' || r.rolname as grant
    from pg_proc p, pg_roles r
    where p.proname in ('dependency_publication_blockers','guard_dependency_publication','lock_publication_proof',
        'hold_settled_card','check_accepted_scope','check_publication_receipt','check_dependency_requirement',
        'publication_rework_mark','card_declaration_mark')
      and r.rolname in ('anon','authenticated','service_role') and has_function_privilege(r.rolname, p.oid, 'execute')
    union all
    select c.relname || ':' || r.rolname || ':write'
    from pg_class c, pg_roles r
    where c.relname in ('accepted_scopes','publication_receipts','dependency_requirements')
      and r.rolname in ('anon','authenticated','service_role')
      and has_table_privilege(r.rolname, c.oid, 'insert,update,delete,truncate')`);
  assert.deepEqual(rows.map((found) => found.grant).sort(), [
    'card_declaration_mark:service_role',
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

test('rework in the same attempt spends the scope and its receipt until both are recorded again', async () => {
  await releasedPair();
  assert.deepEqual(await blockers('PEWORK-2'), []);
  const beforeRework = await basis('PEWORK-1');
  await setState('PEWORK-1', 'In progress');
  await assert.rejects(publish('PEWORK-1'), NOT_SETTLED);
  assert.deepEqual(await blockers('PEWORK-2'), ['prerequisite-unresolved:PEWORK-1']);
  // A withdrawal is accepted whatever the card is doing.
  await revoke('PEWORK-1');
  await setState('PEWORK-1', 'Review');
  assert.equal((await row('PEWORK-1')).attempt, 1);
  await assertRefused('PEWORK-2', /accepted-scope-before-rework/);
  // Neither statement, read before the rework or for the scope from before it, is accepted after it.
  await assert.rejects(accept('PEWORK-1', { read: beforeRework }), STALE);
  await assert.rejects(publish('PEWORK-1', { read: beforeRework }), STALE);
  await assert.rejects(publish('PEWORK-1'), STALE);
  await accept('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-revoked:PEWORK-1']);
  await publish('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-2'), []);
});

test('a scope or receipt is refused at once while rework is uncommitted', async () => {
  await item('PEWORK-1', 'Review');
  await accept('PEWORK-1');
  const author = await connect();
  const publisher = await connect();
  await author.query('begin');
  await setState('PEWORK-1', 'In progress', author);
  await assert.rejects(accept('PEWORK-1', { client: publisher }), { code: '55P03' });
  await assert.rejects(publish('PEWORK-1', { client: publisher }), { code: '55P03' });
  await author.query('commit');
  await assert.rejects(publish('PEWORK-1', { client: publisher }), NOT_SETTLED);
});

test('a replayed receipt cannot restore a revoked one or be recorded twice', async () => {
  await item('PEWORK-1', 'Done');
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  await accept('PEWORK-1');
  await require_('PEWORK-2', 'PEWORK-1');
  const first = await basis('PEWORK-1');
  await publish('PEWORK-1', { read: first });
  await assert.rejects(publish('PEWORK-1', { read: first }), STALE);
  await revoke('PEWORK-1');
  await assert.rejects(publish('PEWORK-1', { read: first }), STALE);
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-revoked:PEWORK-1']);
  await publish('PEWORK-1');
  assert.deepEqual(await blockers('PEWORK-2'), []);
});

test('a card change that is not rework leaves what was read usable', async () => {
  await item('PEWORK-1', 'Review');
  await accept('PEWORK-1');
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

test('an upsert of a held claim is not judged as a new claim, and DO UPDATE cannot claim past the gate', async () => {
  await releasedPair('Done');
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
    /may not start/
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
  await releasedPair('Done');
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
  await releasedPair('Done');
  const publisher = await connect();
  await service.query('begin');
  await claim('PEWORK-2');
  const revoking = revoke('PEWORK-1', publisher);
  await waitsForLock(publisher);
  await service.query('commit');
  await revoking;
  assert.equal((await row('PEWORK-2')).state, 'Claimed');
});

// The outcome of a statement that may wait, fail or finish while another session holds locks.
const outcome = (promise) =>
  promise.then(
    (result) => result,
    (error) => error.code
  );
async function settlesOrWaits(client, promise) {
  let done = false;
  promise.finally(() => {
    done = true;
  });
  for (let i = 0; i < 100 && !done; i += 1) {
    const state = await db.query('select wait_event_type from pg_stat_activity where pid=$1', [client.processID]);
    if (state.rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const starts = {
  claim: { state: 'Proposed', attempt: 2, run: () => claim('PEWORK-2') },
  resume: { state: 'Blocked', attempt: 1, run: () => transition('PEWORK-2', 'In progress') },
};

// pickup() locks the card it selects, and a transaction can hold the card it resumes, before the gate asks for the
// proof lock; a recorder takes them the other way round.
for (const [name, { state, attempt, run: start }] of Object.entries(starts)) {
  test(`a receipt for a card under a ${name} is refused instead of deadlocking it`, async () => {
    await releasedPair('Done');
    await force('PEWORK-2', 'Done');
    await db.query("update work_items set attempt=1 where code='PEWORK-2'");
    await accept('PEWORK-2');
    await force('PEWORK-2', state);
    const publisher = await connect();
    await service.query('begin');
    await service.query("select 1 from work_items where code='PEWORK-2' for update");
    const recording = outcome(publish('PEWORK-2', { client: publisher }));
    await settlesOrWaits(publisher, recording);
    const started = (await start()).rows[0];
    await service.query('commit');
    assert.equal(started.attempt, attempt);
    assert.equal(await recording, '55P03');
    assert.equal((await db.query("select 1 from publication_receipts where work_item_code='PEWORK-2'")).rowCount, 0);
  });

  test(`a ${name} does not wait for a prerequisite that another session is changing`, async () => {
    await releasedPair('Done');
    await db.query("update work_items set attempt=1 where code='PEWORK-2'");
    await force('PEWORK-2', state);
    const beforeRow = await row('PEWORK-2');
    const beforeEvents = await events();
    const other = await connect();
    await other.query('begin');
    await other.query("update work_items set evidence='note' where code='PEWORK-1'");
    // The gate holds PEWORK-2 here. If it waited, the next statement would close the circle.
    const starting = outcome(start());
    await settlesOrWaits(service, starting);
    const crossing = outcome(other.query("update work_items set evidence='note' where code='PEWORK-2'"));
    assert.equal(await starting, '55P03');
    assert.equal((await crossing).rowCount, 1);
    await other.query('rollback');
    assert.deepEqual(await row('PEWORK-2'), beforeRow);
    assert.equal(await events(), beforeEvents);
    // The retry succeeds, one attempt later for a claim and in the same attempt for a resume.
    assert.equal((await start()).rows[0].attempt, beforeRow.attempt + (name === 'claim' ? 1 : 0));
  });
}

test('pickup and a named claim of the same card do not deadlock over an expired lease', async () => {
  await item('PEWORK-1');
  await item('PEWORK-5', 'In progress');
  await db.query("update work_items set claimed_until=now()-interval '1 hour' where code='PEWORK-5'");
  const named = await connect('service_role');
  await named.query('begin');
  // As claim_work_item does: first release the expired leases, then lock the card.
  await named.query('select release_expired_leases()');
  const picking = outcome(pickup());
  await settlesOrWaits(service, picking);
  const claimed = await outcome(claim('PEWORK-1', named));
  await named.query(claimed.rows ? 'commit' : 'rollback');
  assert.equal(claimed.rows?.[0].state, 'Claimed', `the named claim got ${claimed}`);
  assert.equal((await picking).status, 'empty');
  assert.equal((await row('PEWORK-1')).attempt, 1);
});

test('two publishers with the same reading record one receipt', async () => {
  await item('PEWORK-1', 'Done');
  await accept('PEWORK-1');
  const read = await basis('PEWORK-1');
  const [one, two] = [await connect(), await connect()];
  await one.query('begin');
  await publish('PEWORK-1', { client: one, read });
  const second = outcome(publish('PEWORK-1', { client: two, read }));
  await waitsForLock(two);
  await one.query('commit');
  assert.equal(await second, '23514');
  assert.equal((await db.query('select 1 from publication_receipts')).rowCount, 1);
});

test('a start and a new accepted scope are ordered: the second sees the first', async () => {
  await releasedPair('Done');
  const reviewer = await connect();
  await reviewer.query('begin');
  await accept('PEWORK-1', { client: reviewer, candidate: OTHER });
  const claiming = outcome(claim('PEWORK-2'));
  await waitsForLock(service);
  await reviewer.query('commit');
  assert.equal(await claiming, '23514');
  assert.equal((await row('PEWORK-2')).attempt, 0);
  // The other way round the claim is kept and the new scope applies to the next start.
  await publish('PEWORK-1', { candidate: OTHER });
  await service.query('begin');
  await claim('PEWORK-2');
  const accepting = accept('PEWORK-1', { client: reviewer });
  await waitsForLock(reviewer);
  await service.query('commit');
  await accepting;
  assert.equal((await row('PEWORK-2')).state, 'Claimed');
  assert.deepEqual(await blockers('PEWORK-2'), ['publication-receipt-other-scope:PEWORK-1']);
});

// Runs last: it removes the gate.
test('rollback restores the deployed pickup and keeps the evidence tables', async () => {
  await item('PEWORK-1', 'Review');
  await accept('PEWORK-1');
  await publish('PEWORK-1');
  await db.query(rollback);
  assert.equal(await md5(SIGNATURE), live.pickup.digest);
  await item('PEWORK-2', 'Proposed', ['PEWORK-1']);
  assert.equal((await claim('PEWORK-2')).rows[0].state, 'Claimed');
  assert.equal((await db.query('select count(*)::int as n from publication_receipts')).rows[0].n, 1);
});

test('the migration refuses a drifted pickup and leaves nothing behind', async () => {
  await db.query('drop table accepted_scopes, publication_receipts, dependency_requirements');
  await db.query("alter function pickup(text,text,interval) set statement_timeout = '60s'");
  await assert.rejects(db.query(migration), /definition drifted/);
  await db.query('rollback');
  assert.equal((await db.query("select to_regclass('publication_receipts') as t")).rows[0].t, null);
});
