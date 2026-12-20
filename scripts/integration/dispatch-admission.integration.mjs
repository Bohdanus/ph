// Run only against a newly created, local disposable PostgreSQL cluster. Set PG_BIN to its bin directory.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const bin = process.env.PG_BIN;
if (!bin) throw new Error('PG_BIN must name a PostgreSQL 17 bin directory');
const root = mkdtempSync(path.join(tmpdir(), 'ph-dispatch-test-'));
const data = path.join(root, 'data');
const socket = root;
const port = '55439';
const run = (name, args) => execFileSync(path.join(bin, name), args, { stdio: 'pipe', timeout: 30000 });
const config = { host: socket, port: Number(port), user: 'postgres', database: 'postgres' };
const connect = async () => {
  const client = new pg.Client(config);
  await client.connect();
  return client;
};
let db;
const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const actor = '11111111-1111-4111-8111-111111111111';

before(async () => {
  run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-locale']);
  run('pg_ctl', ['-D', data, '-l', path.join(root, 'server.log'), '-o', `-h '' -k ${socket} -p ${port}`, 'start']);
  db = await connect();
  await db.query(sql('./dispatch-fixture.sql'));
  await db.query(sql('../../supabase/migrations/20261215101455_enforce_dispatch_admission.sql'));
});
after(async () => {
  try {
    if (db) await db.end();
  } finally {
    // A timed-out start can still have launched the server. Preserve the directory if stop fails.
    if (existsSync(path.join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', 'stop']);
    rmSync(root, { recursive: true, force: true });
  }
});

async function reset() {
  // A fresh test dataset is created with ordinary writes, exercising the same guards.
  // Seed historical rows only in this freshly created cluster, as its owner.
  await db.query(
    'delete from dispatch_retry_receipts; delete from dispatch_claim_admissions; delete from work_item_events; alter table work_items disable trigger dispatch_transition_guard; delete from work_items; alter table work_items enable trigger dispatch_transition_guard'
  );
  await db.query('insert into agents(id,active) values ($1,true) on conflict(id) do nothing', [actor]);
}
async function item(code, state = 'Proposed', deps = [], evidence = null) {
  if (state !== 'Proposed') {
    await db.query('alter table work_items disable trigger dispatch_transition_guard');
    try {
      await db.query(
        'insert into work_items(code,state,dependencies,evidence,owner_agent_id) values ($1,$2,$3,$4,$5)',
        [code, state, deps, evidence, actor]
      );
    } finally {
      await db.query('alter table work_items enable trigger dispatch_transition_guard');
    }
  } else {
    await db.query('insert into work_items(code,state,dependencies,evidence) values ($1,$2,$3,$4)', [
      code,
      state,
      deps,
      evidence,
    ]);
  }
}
async function claim(code, client = db) {
  return client.query('select * from claim_work_item($1,$2)', [code, actor]);
}
const fails = (promise, pattern) => assert.rejects(promise, (e) => e.code === '23514' && pattern.test(e.message));

test('eligible claims increment once, reject missing and unfinished dependencies', async () => {
  await reset();
  await item('D', 'Done');
  await item('A', 'Proposed', ['D']);
  await item('B', 'Proposed', ['missing']);
  await item('C', 'Proposed', ['A']);
  const result = await claim('A');
  assert.equal(result.rows[0].state, 'Claimed');
  assert.equal(result.rows[0].attempt, 1);
  await fails(claim('B'), /dependency/);
  await fails(claim('C'), /dependency/);
  assert.equal((await claim('A')).rows[0].state, null);
});

test('direct writes cannot bypass eligibility or change held inputs', async () => {
  await reset();
  await item('A', 'Proposed', ['missing']);
  await fails(
    db.query(
      "update work_items set state='Claimed',owner_agent_id=$1,claimed_until=now()+interval '1 hour',attempt=1 where code='A'",
      [actor]
    ),
    /dependency/
  );
  await fails(
    db.query(
      "update work_items set state='Claimed',owner_agent_id=$1,claimed_until=now()+interval '1 hour',attempt=1,dependencies='{}' where code='A'",
      [actor]
    ),
    /unchanged/
  );
  await fails(db.query("insert into work_items(code,state) values ('X','Claimed')"), /insert/);
  await item('B');
  await claim('B');
  await fails(db.query("update work_items set owner_agent_id=null where code='B'"), /immutable/);
  await fails(db.query("update work_items set attempt=999 where code='B'"), /attempt/);
  await fails(db.query('truncate work_items cascade'), /truncate/);
});

test('source-only records and commit evidence follow the closed exception', async () => {
  await reset();
  const link = 'https://github.com/Bohdanus/ph/blob/' + 'a'.repeat(40) + '/scripts/a.mjs';
  await item(
    'A',
    'Proposed',
    [],
    'Exact source ' + link + ' ; static source reasoning; actual focused source tests required.'
  );
  await item('B', 'Proposed', [], 'landed ' + 'b'.repeat(40));
  await item('C', 'Proposed', [], link + ' ; implemented');
  assert.equal((await claim('A')).rows[0].state, 'Claimed');
  await fails(claim('B'), /evidence/);
  await fails(claim('C'), /evidence/);
});

test('one statement cannot claim against a dependency it also changes', async () => {
  await reset();
  await item('D', 'Done');
  await item('A', 'Proposed', ['D']);
  await fails(
    db.query(
      `with removed as (delete from work_items where code='D' returning code)
    update work_items set state='Claimed',owner_agent_id=$1,claimed_until=now()+interval '1 hour',
      attempt=attempt+1 where code='A' and exists(select 1 from removed)`,
      [actor]
    ),
    /dependency/
  );
  assert.deepEqual((await db.query('select code,state from work_items order by code')).rows, [
    { code: 'A', state: 'Proposed' },
    { code: 'D', state: 'Done' },
  ]);
});

test('concurrent dependency writes serialize before admission and claims serialize', async () => {
  await reset();
  await item('D', 'Done');
  await item('A', 'Proposed', ['D']);
  const a = await connect();
  const b = await connect();
  try {
    await a.query('begin');
    await a.query("delete from work_items where code='D'");
    const pending = claim('A', b).then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    // Observe the lock wait before committing, without relying on a fixed sleep.
    let waiting = false;
    for (let i = 0; i < 200; i++) {
      const r = await db.query(
        "select exists(select 1 from pg_stat_activity where pid=$1 and wait_event='advisory') as waiting",
        [b.processID]
      );
      if (r.rows[0].waiting) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true, 'second session must wait on the admission lock');
    await a.query('commit');
    const result = await pending;
    assert.equal(result.error?.code, '23514');
    await item('D', 'Done');
    const both = await Promise.all([claim('A', a), claim('A', b)]);
    assert.equal(both.filter((r) => r.rows[0].state === 'Claimed').length, 1);
  } finally {
    await a.query('rollback').catch(() => {});
    await a.end();
    await b.end();
  }
});

test('rejects unsupported isolation and inactive actors', async () => {
  await reset();
  await item('A');
  await db.query('begin isolation level repeatable read');
  try {
    await assert.rejects(db.query("update work_items set title='x' where code='A'"), (e) => e.code === '25001');
  } finally {
    await db.query('rollback');
  }
  await db.query('update agents set active=false where id=$1', [actor]);
  await fails(claim('A'), /active agent/);
  await db.query('update agents set active=true where id=$1', [actor]);
});

test('a data-modifying CTE cannot admit against a dependency changed in the same statement', async () => {
  await reset();
  await item('D', 'Done');
  await item('A', 'Proposed', ['D']);
  await fails(
    db.query(
      `with changed as (
      delete from work_items where code='D' returning code
    ) update work_items set state='Claimed',owner_agent_id=$1,claimed_until=now()+interval '1 hour',
      attempt=attempt+1 where code='A' and exists(select 1 from changed)`,
      [actor]
    ),
    /dependency/
  );
  assert.deepEqual((await db.query('select code,state from work_items order by code')).rows, [
    { code: 'A', state: 'Proposed' },
    { code: 'D', state: 'Done' },
  ]);
});

test('upsert, malformed dependencies, and expired leases do not bypass admission', async () => {
  await reset();
  await item('A', 'Proposed', [null]);
  await fails(claim('A'), /malformed dependency/);
  await fails(
    db.query(
      `insert into work_items(code,state) values ('A','Proposed')
    on conflict(code) do update set state='Claimed',owner_agent_id=$1,
      claimed_until=now()+interval '1 hour',attempt=work_items.attempt+1`,
      [actor]
    ),
    /malformed dependency/
  );
  await item('B');
  await fails(
    db.query(
      `update work_items set state='Claimed',owner_agent_id=$1,
    claimed_until=now()-interval '1 second',attempt=attempt+1 where code='B'`,
      [actor]
    ),
    /lease/
  );
});

test('source-only matching agrees with the existing validator for representative records', async () => {
  const { isSourceOnlyRecord } = await import('../lib/dispatch-validator.mjs');
  const link = 'https://github.com/Bohdanus/ph/blob/' + 'a'.repeat(40) + '/scripts/a.mjs#L12-L20';
  const other = 'https://github.com/drguz69/lightshopy.com/blob/' + 'b'.repeat(40) + '/src/b.ts';
  for (const value of [
    '',
    link,
    link + ' ; ' + other,
    'Exact source ' + link + ' ; static source reasoning; no test execution in this planning pass.',
    'Exact source ' +
      link +
      ' ; static source reasoning and executed arithmetic counterexample; actual focused source tests required',
    link + ' ; implemented',
    link.replace('/scripts/', '/../'),
    link + '?x=1',
    link.replace('Bohdanus', 'Other'),
    'prefix ' + link,
  ]) {
    const result = await db.query('select dispatch_source_only($1) as value', [value]);
    assert.equal(result.rows[0].value, isSourceOnlyRecord(value), value);
  }
});

test('recycled attempts require a matching owner-approved disposition', async () => {
  await reset();
  await item('A');
  await claim('A');
  await db.query("update work_items set state='Proposed',owner_agent_id=null,claimed_until=null where code='A'");
  await fails(claim('A'), /prior attempt/);
  await db.query(
    `insert into dispatch_retry_receipts(work_item_id,prior_attempt,dependencies,evidence,approved_by,reason)
    select id,attempt,dependencies,evidence,$1,'prior work reviewed and released' from work_items where code='A'`,
    [actor]
  );
  assert.equal((await claim('A')).rows[0].attempt, 2);
});

test('direct insertion and resumption cannot manufacture an active attempt', async () => {
  await reset();
  await fails(
    db.query("insert into work_items(code,state,owner_agent_id) values ('X','Review',$1)", [actor]),
    /insert/
  );
  await item('A');
  await claim('A');
  await db.query("update work_items set state='In progress' where code='A'");
  await db.query("update work_items set state='Blocked',claimed_until=null where code='A'");
  await db.query("update work_items set state='In progress',claimed_until=now()+interval '1 hour' where code='A'");
  assert.equal((await db.query("select state from work_items where code='A'")).rows[0].state, 'In progress');
  await item('legacy', 'Review', ['missing']);
  await fails(
    db.query("update work_items set state='In progress',claimed_until=now()+interval '1 hour' where code='legacy'"),
    /recorded/
  );
});

test('a shared service role cannot forge admission or retry receipts or edit the claim event to resume', async () => {
  await reset();
  await item('A');
  await claim('A');
  await db.query("update work_items set state='In progress' where code='A'");
  await db.query("update work_items set state='Blocked',claimed_until=null where code='A'");
  await item('legacy', 'Review', ['missing']);
  await db.query('set role service_role');
  try {
    await assert.rejects(
      db.query(
        `insert into dispatch_claim_admissions(work_item_id,attempt,owner_agent_id,dependencies)
      select id,1,$1,'{}' from work_items where code='legacy'`,
        [actor]
      ),
      (e) => e.code === '42501'
    );
    await assert.rejects(
      db.query(
        `insert into dispatch_retry_receipts(work_item_id,prior_attempt,dependencies,approved_by,reason)
      select id,1,'{}',$1,'forged' from work_items where code='legacy'`,
        [actor]
      ),
      (e) => e.code === '42501'
    );
    await db.query(
      `insert into work_item_events(work_item_id,from_state,to_state,to_owner)
      select id,'Proposed','Claimed',$1 from work_items where code='legacy'`,
      [actor]
    );
    await fails(
      db.query("update work_items set state='In progress',claimed_until=now()+interval '1 hour' where code='legacy'"),
      /recorded/
    );
    await db.query("update work_items set state='In progress',claimed_until=now()+interval '1 hour' where code='A'");
  } finally {
    await db.query('reset role');
  }
});

test('expired leases cannot be revived by renewal', async () => {
  await reset();
  await item('A');
  await claim('A');
  // Advance the stored deadline as fixture owner with the new guard disabled for this setup only.
  await db.query('alter table work_items disable trigger dispatch_transition_guard');
  try {
    await db.query("update work_items set claimed_until=now()-interval '1 second' where code='A'");
  } finally {
    await db.query('alter table work_items enable trigger dispatch_transition_guard');
  }
  await fails(db.query("update work_items set claimed_until=now()+interval '1 hour' where code='A'"), /expired lease/);
  await fails(db.query("update work_items set state='In progress' where code='A'"), /expired|resumption/);
});

test('legacy resumption requires an explicit reviewed receipt and current dependencies', async () => {
  await reset();
  await item('D', 'Done');
  await item('legacy', 'Review', ['D']);
  await fails(
    db.query("update work_items set state='In progress',claimed_until=now()+interval '1 hour' where code='legacy'"),
    /recorded/
  );
  await db.query(`insert into dispatch_claim_admissions(work_item_id,attempt,owner_agent_id,dependencies,admission_kind,review_note)
    select id,attempt,owner_agent_id,dependencies,'legacy-reviewed','owner reviewed existing work' from work_items where code='legacy'`);
  await db.query("update work_items set state='In progress',claimed_until=now()+interval '1 hour' where code='legacy'");
  assert.equal((await db.query("select state from work_items where code='legacy'")).rows[0].state, 'In progress');
});

test('retry approval is bound to the exact evidence and dependencies', async () => {
  await reset();
  await item('A');
  await claim('A');
  await db.query("update work_items set state='Proposed',owner_agent_id=null,claimed_until=null where code='A'");
  await db.query(
    `insert into dispatch_retry_receipts(work_item_id,prior_attempt,dependencies,evidence,approved_by,reason)
    select id,attempt,dependencies,evidence,$1,'reviewed' from work_items where code='A'`,
    [actor]
  );
  await db.query("update work_items set evidence='new information' where code='A'");
  await fails(claim('A'), /prior attempt/);
});

test('a deactivated owner cannot resume a previously admitted attempt', async () => {
  await reset();
  await item('A');
  await claim('A');
  await db.query("update work_items set state='In progress' where code='A'");
  await db.query("update work_items set state='Blocked',claimed_until=null where code='A'");
  await db.query('update agents set active=false where id=$1', [actor]);
  try {
    await fails(
      db.query("update work_items set state='In progress',claimed_until=now()+interval '1 hour' where code='A'"),
      /resumption/
    );
  } finally {
    await db.query('update agents set active=true where id=$1', [actor]);
  }
});

test('a long source-only record cannot use the snapshot exception', async () => {
  await reset();
  const link = 'https://github.com/Bohdanus/ph/blob/' + 'a'.repeat(40) + '/scripts/a.mjs';
  const evidence = ' '.repeat(1001) + link;
  await item('A', 'Proposed', [], evidence);
  await fails(claim('A'), /evidence/);
});

test('a sibling CTE cannot deactivate the owner in the admission statement', async () => {
  await reset();
  await item('A');
  await fails(
    db.query(
      `with disabled as (
    update agents set active=false where id=$1 returning id
  ) update work_items set state='Claimed',owner_agent_id=$1,claimed_until=now()+interval '1 hour',
    attempt=attempt+1 where code='A' and exists(select 1 from disabled)`,
      [actor]
    ),
    /active agent/
  );
  assert.equal((await db.query('select active from agents where id=$1', [actor])).rows[0].active, true);
  assert.equal((await db.query("select state from work_items where code='A'")).rows[0].state, 'Proposed');
});

test('the shared connector cannot rewrite the transition policy', async () => {
  await db.query('set role service_role');
  try {
    await assert.rejects(db.query("insert into state_rules values ('Proposed','Done')"), (e) => e.code === '42501');
    await assert.rejects(db.query('delete from state_rules'), (e) => e.code === '42501');
  } finally {
    await db.query('reset role');
  }
});

test('intake decisions deny missing, held, unverified and stale approvals', async () => {
  await reset();
  await db.query(sql('../../supabase/migrations/20261220120000_require_dispatch_intake_decision.sql'));
  await item('INTAKE');
  await fails(claim('INTAKE'), /reviewed intake approval/);
  const id = (await db.query("select id from work_items where code='INTAKE'")).rows[0].id;
  await db.query(
    "insert into dispatch_intake_decisions(work_item_id,reviewed_title,prior_attempt,dependencies,disposition,reason) values ($1,'fixture',0,'{}','held','review pending')",
    [id]
  );
  await fails(claim('INTAKE'), /reviewed intake approval/);
  await fails(
    db.query("update dispatch_intake_decisions set disposition='approved' where work_item_id=$1", [id]),
    /check constraint/
  );
  await db.query(
    "update dispatch_intake_decisions set disposition='approved',source_verified=true where work_item_id=$1",
    [id]
  );
  await db.query("update work_items set evidence='changed' where id=$1", [id]);
  await fails(claim('INTAKE'), /reviewed intake approval/);
  await db.query("update dispatch_intake_decisions set evidence='changed' where work_item_id=$1", [id]);
  await db.query("update work_items set title='changed' where id=$1", [id]);
  await fails(claim('INTAKE'), /reviewed intake approval/);
  await db.query("update work_items set title='fixture' where id=$1", [id]);
  assert.equal((await claim('INTAKE')).rows[0].state, 'Claimed');
});

test('a same-statement hold cannot admit a previously approved item', async () => {
  await item('HELD');
  const id = (await db.query("select id from work_items where code='HELD'")).rows[0].id;
  await db.query(
    "insert into dispatch_intake_decisions(work_item_id,reviewed_title,prior_attempt,dependencies,disposition,source_verified,reason) values ($1,'fixture',0,'{}','approved',true,'reviewed')",
    [id]
  );
  await fails(
    db.query(
      "with held as (update dispatch_intake_decisions set disposition='held' where work_item_id=$1 returning work_item_id) update work_items set state='Claimed',owner_agent_id=$2,claimed_until=now()+interval '1 hour',attempt=attempt+1 from held where id=held.work_item_id",
      [id, actor]
    ),
    /reviewed intake approval/
  );
  assert.equal((await claim('HELD')).rows[0].state, 'Claimed');
});

test('shared roles cannot approve intake decisions', async () => {
  await db.query('set role service_role');
  try {
    await assert.rejects(
      db.query(
        "insert into dispatch_intake_decisions(work_item_id,reviewed_title,prior_attempt,dependencies,disposition,reason) values (1,'x',0,'{}','held','x')"
      ),
      (e) => e.code === '42501'
    );
    await assert.rejects(
      db.query("update dispatch_intake_decisions set disposition='held'"),
      (e) => e.code === '42501'
    );
    await assert.rejects(db.query('delete from dispatch_intake_decisions'), (e) => e.code === '42501');
  } finally {
    await db.query('reset role');
  }
});

test('pickup skip fences the exact live attempt and preserves newer claims', async () => {
  await db.query(sql('../../supabase/migrations/20261220130000_fence_dispatch_pickup_skip.sql'));
  await item('SKIP');
  const id = (await db.query("select id from work_items where code='SKIP'")).rows[0].id;
  await db.query(
    "insert into dispatch_intake_decisions(work_item_id,reviewed_title,prior_attempt,dependencies,disposition,source_verified,reason) values ($1,'fixture',0,'{}','approved',true,'reviewed')",
    [id]
  );
  assert.equal((await claim('SKIP')).rows[0].attempt, 1);
  const skip = async (agent, attempt) =>
    (await db.query('select skip_dispatch_pickup($1,$2,$3) as ok', ['SKIP', agent, attempt])).rows[0].ok;
  assert.equal(await skip(actor, null), false);
  assert.equal(await skip(null, 1), false);
  assert.equal(await skip(actor, 0), false);
  await fails(
    db.query("update work_items set state='Proposed',owner_agent_id=null,claimed_until=null where id=$1", [id]),
    /pickup skip fence/
  );
  assert.equal(await skip(actor, 1), true);
  assert.equal(await skip(actor, 1), false);
  await db.query('update dispatch_intake_decisions set prior_attempt=1 where work_item_id=$1', [id]);
  await db.query(
    "insert into dispatch_retry_receipts(work_item_id,prior_attempt,dependencies,evidence,approved_by,reason) values ($1,1,'{}',null,$2,'reviewed retry')",
    [id, actor]
  );
  assert.equal((await claim('SKIP')).rows[0].attempt, 2);
  assert.equal(await skip(actor, 1), false);
  assert.equal(await skip('22222222-2222-4222-8222-222222222222', 2), false);
  const current = (await db.query('select state,owner_agent_id,attempt from work_items where id=$1', [id])).rows[0];
  assert.deepEqual(current, { state: 'Claimed', owner_agent_id: actor, attempt: 2 });
  assert.equal(await skip(actor, 2), true);
});

test('concurrent pickup skips serialize and the second is a no-op', async () => {
  await item('RACE');
  const id = (await db.query("select id from work_items where code='RACE'")).rows[0].id;
  await db.query(
    "insert into dispatch_intake_decisions(work_item_id,reviewed_title,prior_attempt,dependencies,disposition,source_verified,reason) values ($1,'fixture',0,'{}','approved',true,'reviewed')",
    [id]
  );
  await claim('RACE');
  const a = await connect();
  const b = await connect();
  try {
    await a.query('begin');
    assert.equal((await a.query('select skip_dispatch_pickup($1,$2,1) as ok', ['RACE', actor])).rows[0].ok, true);
    const pending = b.query('select skip_dispatch_pickup($1,$2,1) as ok', ['RACE', actor]);
    let waiting = false;
    for (let i = 0; i < 200; i++) {
      waiting = (
        await db.query(
          "select exists(select 1 from pg_stat_activity where pid=$1 and wait_event='advisory') as waiting",
          [b.processID]
        )
      ).rows[0].waiting;
      if (waiting) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true);
    await a.query('commit');
    assert.equal((await pending).rows[0].ok, false);
  } finally {
    await a.query('rollback').catch(() => {});
    await a.end();
    await b.end();
  }
});

test('skip RPC permissions and actor context remain bounded', async () => {
  await db.query('create role anon; create role authenticated');
  for (const role of ['anon', 'authenticated']) {
    await db.query('set role ' + role);
    try {
      await assert.rejects(db.query('select skip_dispatch_pickup(null,null,null)'), (e) => e.code === '42501');
    } finally {
      await db.query('reset role');
    }
  }
  await db.query('set role service_role');
  try {
    assert.equal((await db.query('select skip_dispatch_pickup(null,null,null) as ok')).rows[0].ok, false);
    await assert.rejects(db.query('delete from dispatch_skip_fences'), (e) => e.code === '42501');
  } finally {
    await db.query('reset role');
  }
  await item('ACTOR');
  const id = (await db.query("select id from work_items where code='ACTOR'")).rows[0].id;
  await db.query(
    "insert into dispatch_intake_decisions(work_item_id,reviewed_title,prior_attempt,dependencies,disposition,source_verified,reason) values ($1,'fixture',0,'{}','approved',true,'reviewed')",
    [id]
  );
  await claim('ACTOR');
  await db.query('begin');
  try {
    await db.query("select set_config('app.actor','previous-actor',true)");
    assert.equal((await db.query("select skip_dispatch_pickup('ACTOR',$1,1) as ok", [actor])).rows[0].ok, true);
    assert.equal((await db.query("select current_setting('app.actor') as actor")).rows[0].actor, 'previous-actor');
  } finally {
    await db.query('rollback');
  }
});
