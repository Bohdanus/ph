import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

// Run with PGlite 0.6.4 installed in a scratch directory, never in the app.
const { KING_REHEARSAL_ROOT, PICKUP_PREIMAGE_SQL } = process.env;
if (!KING_REHEARSAL_ROOT || !PICKUP_PREIMAGE_SQL) {
  throw new Error('Set KING_REHEARSAL_ROOT and PICKUP_PREIMAGE_SQL for this isolated rehearsal');
}
const read = (path) => readFileSync(resolve(KING_REHEARSAL_ROOT, path), 'utf8');
const candidate = read('docs/proposals/king-pickup-full-scope.draft.sql');
const preimage = readFileSync(PICKUP_PREIMAGE_SQL, 'utf8');
const strict = read('supabase/migrations/20261215101455_enforce_dispatch_admission.sql');
const bootstrap =
  read('scripts/integration/dispatch-fixture.sql') +
  `
  alter table agents add column handle text unique, add column kind text, add column name text,
    add column role text, add column state text, add column heartbeat timestamptz;
  alter table agents alter column id set default gen_random_uuid(), alter column active set default true;
  alter table work_items add column body text not null default '', add column lane text,
    add column source text not null default 'native';
  create table messages(work_item_code text, kind text, subject text);
  grant select on messages to service_role;
`;
const data = `
  insert into agents(id,active) values ('11111111-1111-4111-8111-111111111111',true);
  insert into work_items(code,body,state,owner_agent_id)
  values ('PEWORK-70','review prerequisite','Review','11111111-1111-4111-8111-111111111111'),
         ('PEWORK-71','done prerequisite','Done','11111111-1111-4111-8111-111111111111');
  insert into work_items(code,body,dependencies)
  values ('PEWORK-72','P0 | blocked by review under strict dispatch','{PEWORK-70}'),
         ('PEWORK-73','P2 | ready under both contracts','{PEWORK-71}');
`;

const cutover = read('docs/proposals/king-strict-pickup-cutover.draft.sql');
const rejectedSha = 'Evidence reference 1a2b3c4d5e6f';
const sourceOnly = 'https://github.com/Bohdanus/ph/blob/77d5d7aba14f051d311ac7658e454467789b2f4c/src/App.tsx';
for (const profile of ['legacy preimage', 'tactical preimage']) {
  const db = new PGlite();
  try {
    await db.exec(bootstrap);
    await db.exec(preimage);
    await db.exec(data);
    await db.exec("insert into state_rules values ('Done','Blocked')");
    await db.query(
      "insert into work_items(code,body,dependencies,evidence) values ('PEWORK-74','P0 | unreviewed evidence','{PEWORK-71}',$1),('PEWORK-75','P3 | source only','{PEWORK-71}',$2)",
      [rejectedSha, sourceOnly]
    );
    if (profile === 'tactical preimage') await db.exec(candidate);
    await assert.rejects(db.exec(cutover), /strict dispatch admission must be staged/);
    await db.exec('rollback');
    await db.exec(strict);
    await db.exec('alter table agents disable trigger dispatch_agent_serialization');
    await assert.rejects(db.exec(cutover), /strict dispatch admission must be staged/);
    await db.exec('rollback');
    await db.exec('alter table agents enable trigger dispatch_agent_serialization');
    await db.exec(
      'alter function public.claim_work_item(text,uuid,interval) set search_path to public, pg_temp'
    );
    await assert.rejects(db.exec(cutover), /pickup, claim or strict validator definition drifted/);
    await db.exec('rollback');
    await db.exec('alter function public.claim_work_item(text,uuid,interval) set search_path to public');
    const meta = async () =>
      (
        await db.query(
          "select proname,proacl::text,proowner,prosecdef,proconfig from pg_proc where oid in ('public.pickup(text,text,interval)'::regprocedure,'public.assert_dispatch_dependencies(public.work_items,boolean)'::regprocedure) order by proname"
        )
      ).rows;
    const before = await meta();
    await db.exec(cutover);
    assert.deepEqual(await meta(), before);
    await db.exec('create role fixture_unprivileged');
    assert.equal(
      (
        await db.query(
          "select has_function_privilege('fixture_unprivileged','public.dispatch_dependency_error(text[])','EXECUTE') as allowed"
        )
      ).rows[0].allowed,
      false
    );
    await db.exec('set role service_role');
    const pickup = async (handle) =>
      (await db.query('select public.pickup($1) as result', [handle])).rows[0].result;
    const valid = await pickup('fixture-aligned');
    assert.equal(valid.code, 'PEWORK-73');
    assert.equal(valid.scope.state, 'In progress');
    const opened = await pickup('fixture-aligned');
    assert.equal(opened.code, 'PEWORK-75');
    const actor = valid.agent_id;
    for (const [code, error] of [
      ['PEWORK-72', /dependency PEWORK-70/],
      ['PEWORK-74', /evidence requires reconciliation/],
    ]) {
      await assert.rejects(db.query('select * from public.claim_work_item($1,$2)', [code, actor]), error);
    }
    await db.query(
      "insert into work_items(code,body,dependencies) values ('PEWORK-84','P3 | bulk dependency control','{PEWORK-71}')"
    );
    await assert.rejects(
      db.query(
        `
      update work_items set
        state=case when code='PEWORK-71' then 'Blocked' else 'Claimed' end,
        owner_agent_id=case when code='PEWORK-71' then owner_agent_id else $1::uuid end,
        attempt=case when code='PEWORK-71' then attempt else attempt+1 end,
        claimed_until=case when code='PEWORK-71' then claimed_until else now()+interval '1 hour' end
      where code in ('PEWORK-71','PEWORK-84')
    `,
        [actor]
      ),
      /dependency PEWORK-71/
    );
    assert.equal(
      (await db.query("select state from work_items where code='PEWORK-71'")).rows[0].state,
      'Done'
    );
    assert.equal(
      (await db.query("select state from work_items where code='PEWORK-84'")).rows[0].state,
      'Proposed'
    );
    await db.exec('reset role');
    assert.equal((await db.query('select count(*)::int as n from dispatch_claim_admissions')).rows[0].n, 2);
    console.log(
      profile,
      'selection, evidence, ACL, shared direct claim checks, final-state rollback, receipts passed'
    );
  } finally {
    await db.close();
  }
}
