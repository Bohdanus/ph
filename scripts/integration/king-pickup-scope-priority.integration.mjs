// Disposable PostgreSQL rehearsal. Uses the repository dispatch stand-in, not a production schema snapshot.
// Supply PG_BIN and a reviewed PICKUP_PREIMAGE_SQL bundle captured with pg_get_functiondef for pickup,
// claim_work_item, transition_work_item_fenced, renew_lease and pickup_skip, each separated by a semicolon.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import pg from 'pg';

const { PG_BIN, PICKUP_PREIMAGE_SQL } = process.env;
if (!PG_BIN || !PICKUP_PREIMAGE_SQL) {
  throw new Error('Set PG_BIN and PICKUP_PREIMAGE_SQL for the disposable pickup rehearsal');
}
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const candidate = read('../../docs/proposals/king-pickup-full-scope.draft.sql');
const preimage = readFileSync(PICKUP_PREIMAGE_SQL, 'utf8');
const proposal = [
  '../../docs/proposals/king-pickup-full-scope-check.sql',
  '../../docs/proposals/king-pickup-priority-check.sql',
];
const signature = 'public.pickup(text,text,interval)';
const urgentBody = 'Dot-Finding-Key: integration\n\nP0 | ' + 'x'.repeat(2200) + '\nLast acceptance criterion';
const longEvidence = 'First evidence receipt. ' + 'e'.repeat(820);

test('rehearses the exact pickup replacement on a disposable Unix-socket cluster', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ph-pickup-rehearsal-'));
  const data = join(root, 'data');
  const port = 55439;
  const clients = [];
  const run = (binary, args) => execFileSync(join(PG_BIN, binary), args, { stdio: 'pipe', timeout: 30000 });
  const connect = async () => {
    const client = new pg.Client({ host: root, port, user: 'postgres', database: 'postgres' });
    clients.push(client);
    await client.connect();
    await client.query("set statement_timeout = '5 seconds'");
    return client;
  };
  try {
    run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
    const log = join(root, 'server.log');
    try {
      run('pg_ctl', ['-D', data, '-l', log, '-o', `-h '' -k ${root} -p ${port}`, 'start']);
    } catch (error) {
      if (!existsSync(log)) throw error;
      throw new Error(readFileSync(log, 'utf8'), { cause: error });
    }
    const db = await connect();
    await db.query(read('./dispatch-fixture.sql'));
    await db.query(`
      alter table agents add column handle text unique, add column kind text, add column name text,
        add column role text, add column state text, add column heartbeat timestamptz;
      alter table agents alter column id set default gen_random_uuid(), alter column active set default true;
      alter table work_items add column body text not null default '', add column lane text,
        add column source text not null default 'native';
      create table messages(work_item_code text, kind text, subject text);
      grant select on messages to service_role;
    `);
    await db.query(preimage);
    await db.query(`revoke execute on function ${signature} from public;
      grant execute on function ${signature} to service_role`);
    const metadata = async () =>
      (
        await db.query('select proowner, proacl::text, prosecdef, proconfig from pg_proc where oid=$1::regprocedure', [
          signature,
        ])
      ).rows[0];
    const fingerprint = async () =>
      (await db.query('select md5(pg_get_functiondef($1::regprocedure)) as hash', [signature])).rows[0].hash;
    const originalMetadata = await metadata();
    const originalFingerprint = await fingerprint();
    assert.equal(originalFingerprint, 'c618461d9f213fa68240b53e3d914a97');

    const seed = async () => {
      await db.query('truncate work_item_events, work_items, agents, messages restart identity');
      await db.query('insert into work_items(code,body,evidence) values ($1,$2,$3),($4,$5,null),($6,$7,null)', [
        'PEWORK-10',
        urgentBody,
        longEvidence,
        'PEWORK-20',
        'P2 | lower',
        'PEWORK-30',
        'P0 | on hold',
      ]);
      await db.query("insert into messages values ('PEWORK-30','BLOCKER','fixture exclusion')");
    };
    const pickup = async (client, handle) =>
      (await client.query("select public.pickup($1,null,interval '1 hour') as receipt", [handle])).rows[0].receipt;
    const item = async (code) => (await db.query('select * from work_items where code=$1', [code])).rows[0];

    await seed();
    const old = await pickup(db, 'fixture-baseline');
    assert.equal(old.code, 'PEWORK-20');
    assert.equal(old.scope, undefined);

    await seed();
    await db.query(candidate);
    assert.deepEqual(await metadata(), originalMetadata);
    assert.notEqual(await fingerprint(), originalFingerprint);
    for (const file of proposal) {
      const result = await db.query(read(file));
      assert.ok(result.rows.length > 0);
      assert.ok(result.rows.every((row) => row.ok === true));
    }

    const locker = await connect();
    const worker = await connect();
    const other = await connect();
    await worker.query('set role service_role');
    await other.query('set role service_role');
    await locker.query('begin');
    await locker.query("select id from work_items where code='PEWORK-10' for update");
    await worker.query('begin');
    const skipped = await pickup(worker, 'fixture-worker');
    assert.equal(skipped.code, 'PEWORK-20');
    await locker.query('commit');
    const claimed = await pickup(other, 'fixture-other');
    await worker.query('commit');

    assert.equal(claimed.code, 'PEWORK-10');
    assert.equal(claimed.status, 'claimed');
    assert.equal(claimed.attempt, 1);
    assert.equal(claimed.body, urgentBody.slice(0, 2000));
    assert.equal(claimed.body_truncated, true);
    assert.equal(claimed.evidence_tail, longEvidence.slice(-800));
    assert.deepEqual(claimed.scope, {
      body: urgentBody,
      evidence: longEvidence,
      state: 'In progress',
      dependencies: [],
    });
    assert.match(claimed.next, /check the claim fence/i);
    assert.equal((await item('PEWORK-10')).owner_agent_id, claimed.agent_id);
    assert.equal((await item('PEWORK-20')).owner_agent_id, skipped.agent_id);
    assert.equal((await item('PEWORK-30')).state, 'Proposed');
    assert.equal((await pickup(other, 'fixture-other')).status, 'empty');
    assert.equal((await db.query('select count(*)::int as n from work_item_events')).rows[0].n, 4);
    await assert.rejects(
      other.query("select public.transition_work_item_fenced($1,$2,'Proposed',2,interval '1 hour')", [
        claimed.code,
        claimed.agent_id,
      ]),
      { code: '42501' }
    );
    await other.query("select public.renew_lease($1,$2,interval '2 hours')", [claimed.code, claimed.agent_id]);
    await other.query("select public.pickup_skip('fixture-other',$1,'fixture release')", [claimed.code]);
    assert.match((await item(claimed.code)).evidence, /fixture release/);
    assert.equal((await item(claimed.code)).attempt, 1);
    assert.equal((await item(claimed.code)).state, 'Proposed');
    assert.equal((await pickup(other, 'fixture-other')).status, 'empty');

    await db.query(`
      insert into work_items(code,body) values ('PEWORK-90','P0 | scoped until transition');
      create function fixture_expand_body() returns trigger language plpgsql as $$
      begin
        if new.code='PEWORK-90' and new.state='In progress' then new.body:=repeat('x',6001); end if;
        return new;
      end $$;
      create trigger fixture_expand_body before update on work_items
        for each row execute function fixture_expand_body();
    `);
    const expanded = await pickup(other, 'fixture-other');
    assert.equal(expanded.code, 'PEWORK-90');
    assert.equal(expanded.scope, null);
    assert.match(expanded.next, /fetch the exact current owned card/i);

    const acceptedFingerprint = await fingerprint();
    await assert.rejects(db.query(candidate), /definition drifted/);
    await db.query('rollback');
    assert.equal(await fingerprint(), acceptedFingerprint);

    await db.query(preimage);
    assert.equal(await fingerprint(), originalFingerprint);
    assert.deepEqual(await metadata(), originalMetadata);
    await seed();
    assert.equal((await pickup(db, 'fixture-restored')).code, 'PEWORK-20');

    // The strict migration changes claim semantics without replacing pickup. A function
    // fingerprint alone cannot guard rollout compatibility.
    await db.query('truncate work_item_events, work_items, agents, messages restart identity');
    await db.query(`
      insert into agents(id,active) values ('11111111-1111-4111-8111-111111111111',true);
      insert into work_items(code,body,state,owner_agent_id)
      values ('PEWORK-70','review prerequisite','Review','11111111-1111-4111-8111-111111111111'),
             ('PEWORK-71','done prerequisite','Done','11111111-1111-4111-8111-111111111111');
      insert into work_items(code,body,dependencies)
      values ('PEWORK-72','P0 | blocked by review under strict dispatch','{PEWORK-70}'),
             ('PEWORK-73','P2 | ready under both contracts','{PEWORK-71}');
    `);
    await db.query(read('../../supabase/migrations/20261215101455_enforce_dispatch_admission.sql'));
    assert.equal(await fingerprint(), originalFingerprint);
    await assert.rejects(db.query(candidate), /dispatch admission profile changed/);
    await db.query('rollback');
    assert.equal(await fingerprint(), originalFingerprint);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(pickup(db, 'fixture-strict'), /dependency PEWORK-70 is missing, ambiguous or not Done/);
    }
    for (const code of ['PEWORK-72', 'PEWORK-73']) {
      const row = await item(code);
      assert.equal(row.state, 'Proposed');
      assert.equal(row.attempt, 0);
    }
    assert.equal((await db.query('select count(*)::int as n from dispatch_claim_admissions')).rows[0].n, 0);
  } finally {
    try {
      await Promise.allSettled(clients.map((client) => client.end()));
    } finally {
      if (existsSync(join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', 'stop']);
      rmSync(root, { force: true, recursive: true });
    }
  }
});
