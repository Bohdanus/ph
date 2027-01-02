// PEWORK-2411: native, disposable PostgreSQL 17 rehearsal of EXACT PR428 + PR379.
// Run from a checkout containing both pinned Git objects (no network access by this script):
//   PG_BIN=/path/to/postgresql/17/bin node --test scripts/integration/king-pr-custody-two-session.integration.mjs
// Tests prefixed "integration gap" intentionally require the final combined authority, not just either PR.
// The pinned baseline is expected to fail those assertions. Never interpret those failures as rollout permission.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const CUSTODY = '97a6105b87a319d6dfe456886fc986ea0ddfc312';
const DEPENDENCIES = 'b0145e8d1793f5a7345f4340259f43178d02d297';
const SOURCE = fileURLToPath(new URL('../..', import.meta.url));
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';
const PARENT = 'PEWORK-100';
const SECOND = 'PEWORK-101';
const UNRELATED = 'PEWORK-102';
const BRANCH = 'task/fixture';
const OTHER_BRANCH = 'task/other-fixture';
const PORT = 55442;

if (!process.env.PG_BIN) throw new Error('PG_BIN must name installed PostgreSQL 17 binaries; no PGlite substitute');
const bin = resolve(process.env.PG_BIN);
let root;
let data;
let db;
let first;
let second;
let recorder;
let pg;
let custody;
let fixtureGit;
let base;
let repo;
let remote;
let runNumber = 0;
const clients = [];
const digest = (s, algo = 'sha256') => createHash(algo).update(s).digest('hex');

// Never inherit repository overrides, hooks, remote config, or PG connection variables.
const isolatedEnv = () => ({
  PATH: process.env.PATH,
  HOME: root,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(root, 'absent-gitconfig'),
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  LC_ALL: 'C',
});
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, env: isolatedEnv(), encoding: 'utf8', timeout: 30_000, stdio: 'pipe' }).trim();
const object = (sha, path) =>
  execFileSync('git', ['show', `${sha}:${path}`], {
    cwd: SOURCE, env: isolatedEnv(), encoding: 'utf8', timeout: 30_000, stdio: 'pipe',
  });
const native = (command, args) =>
  execFileSync(join(bin, command), args, { env: isolatedEnv(), timeout: 60_000, stdio: 'pipe' });

async function connect(role) {
  // A private 0700 Unix socket directory, never a TCP endpoint or externally provided DSN.
  const connection = new pg.Client({
    host: root, port: PORT, user: 'postgres', database: 'postgres', ssl: false,
    connectionTimeoutMillis: 5000, query_timeout: 15000,
  });
  await connection.connect();
  clients.push(connection);
  await connection.query("set statement_timeout = '10s'");
  await connection.query("set lock_timeout = '8s'");
  if (role) await connection.query('set role service_role');
  return connection;
}

before(async () => {
  for (const name of ['initdb', 'pg_ctl', 'postgres']) {
    assert.ok(existsSync(join(bin, name)), `missing native binary: ${name}`);
  }
  root = mkdtempSync('/tmp/ph-custody-native-');
  data = join(root, 'data');
  assert.match(native('postgres', ['--version']).toString(), /PostgreSQL\) 17\./);
  pg = (await import('pg')).default;

  // Export only the reviewed custody scripts from local Git objects; don't run a moving worktree.
  for (const sha of [CUSTODY, DEPENDENCIES]) {
    assert.equal(git(SOURCE, 'rev-parse', `${sha}^{commit}`), sha);
    console.log('pinned source', sha, git(SOURCE, 'rev-parse', `${sha}^{tree}`));
  }
  const exportDir = join(root, 'custody-source');
  mkdirSync(exportDir);
  const archive = execFileSync('git', ['archive', '--format=tar', CUSTODY, 'scripts'], {
    cwd: SOURCE, env: isolatedEnv(), timeout: 30_000, maxBuffer: 128 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', exportDir], {
    input: archive, env: isolatedEnv(), timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'],
  });
  custody = await import(pathToFileURL(join(exportDir, 'scripts/lib/king-pr-custody.mjs')).href);
  const fixture = object(DEPENDENCIES, 'scripts/integration/dispatch-fixture.sql');
  const snapshot = object(DEPENDENCIES, 'scripts/integration/pickup-live-function-snapshot.json');
  const migration = object(DEPENDENCIES, 'supabase/migrations/20270102000000_pework_2222_dependency_publication_gate.sql');
  const custodySnapshot = object(CUSTODY, 'scripts/integration/pickup-live-function-snapshot.json');
  assert.deepEqual(JSON.parse(custodySnapshot).functions, JSON.parse(snapshot).functions);
  console.log('fixture SHA256 (exact Git blob bytes)', digest(fixture), 'snapshot', digest(snapshot), 'migration', digest(migration));

  native('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
  native('pg_ctl', ['-D', data, '-l', join(root, 'server.log'), '-o', `-h '' -k ${root} -p ${PORT}`, '-w', 'start']);
  db = await connect();
  await db.query(fixture);
  // Same schema extensions as PR379's rehearsal, plus the custody fixture's code allocator and fields.
  await db.query(`
    alter table agents add column handle text unique, add column kind text, add column name text,
      add column role text, add column state text, add column heartbeat timestamptz;
    alter table agents alter column id set default gen_random_uuid(), alter column active set default true;
    create sequence public.pework_seq start 9000;
    alter table work_items alter column code set default 'PEWORK-' || nextval('public.pework_seq'),
      add column body text not null default '', add column lane text, add column source text not null default 'native',
      add column created_by uuid, add column updated_at timestamptz not null default now();
    alter table work_items drop constraint work_items_state_check;
    alter table work_items add check (state in ('Proposed','Claimed','In progress','Blocked','Review','Ready for publication','Done'));
    delete from state_rules where from_state='Review' and to_state='Done';
    insert into state_rules values ('Blocked','Ready for publication'), ('Blocked','Review'),
      ('Review','Blocked'), ('Review','Ready for publication'), ('Ready for publication','Blocked'),
      ('Ready for publication','Done'), ('Ready for publication','In progress'), ('Ready for publication','Review')
      on conflict do nothing;
    create table messages(work_item_code text, kind text, subject text);
    create table decisions(code text unique not null, state text not null, superseded_by bigint);
    grant select on messages, decisions to service_role;
    grant usage,select on sequence public.pework_seq to service_role;
    create function forbid_change() returns trigger language plpgsql as $$
    begin
      raise exception '% is append-only', tg_table_name using errcode = 'insufficient_privilege';
    end $$;
  `);
  for (const { definition, digest: expected } of JSON.parse(snapshot).functions) {
    assert.equal(digest(definition, 'md5'), expected);
    await db.query(definition);
  }
  await db.query(migration); // only this fresh local cluster
  first = await connect(true);
  second = await connect(true);
  recorder = await connect();
  const pids = await Promise.all([db, first, second, recorder].map((c) => c.query('select pg_backend_pid() as pid')));
  assert.equal(new Set(pids.map((r) => r.rows[0].pid)).size, 4, 'independent writer sessions, recorder and observer');
});

after(async () => {
  try {
    await Promise.allSettled(clients.map((c) => c.end()));
  } finally {
    if (data && existsSync(join(data, 'postmaster.pid'))) {
      native('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    }
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

const lastRows = (result) => (Array.isArray(result) ? result.at(-1) : result).rows;
const item = async (code, client = db) => (await client.query('select * from work_items where code=$1', [code])).rows[0];
const children = async () => (await db.query("select code from work_items where code like 'PEWORK-9%' order by id")).rows;
const state = ({ code, state, owner_agent_id, attempt }) => ({ code, state, owner_agent_id, attempt });
const facts = (body, prefix) => body.split('\n').filter((s) => s.startsWith(prefix));
const named = (code, agent, client = first) => client.query('select * from claim_work_item($1,$2)', [code, agent]);
const move = (code, agent, to, attempt, client = first) =>
  client.query('select * from transition_work_item_fenced($1,$2,$3,$4)', [code, agent, to, attempt]);

async function authorHolds(code = PARENT, agent = A) {
  const claimed = (await named(code, agent)).rows[0];
  assert.equal(claimed.owner_agent_id, agent);
  await move(code, agent, 'In progress', claimed.attempt);
}

function commit(content) {
  writeFileSync(join(repo, 'brush.txt'), content);
  git(repo, 'add', 'brush.txt');
  git(repo, 'commit', '-qm', content);
  return git(repo, 'rev-parse', 'HEAD');
}
const remoteHead = (branch = BRANCH) => git(fixtureGit, 'ls-remote', remote, 'refs/heads/' + branch).split('\t')[0];
function observed(previous, extra = {}) {
  const branch = extra.branch ?? BRANCH;
  const head = remoteHead(branch);
  let fastForward = false;
  if (previous) {
    try {
      git(repo, 'merge-base', '--is-ancestor', previous, head);
      fastForward = true;
    } catch { /* negative ancestry is not a successful read */ }
  }
  return {
    headRepository: 'Bohdanus/ph', branch, headSha: head, baseSha: base,
    treeSha: git(repo, 'rev-parse', head + '^{tree}'), remoteHead: head, fastForward, isDraft: true, ...extra,
  };
}
const pushFixture = () => git(repo, 'push', '-q', remote, 'HEAD:' + BRANCH);

beforeEach(async () => {
  await Promise.all(clients.map((c) => c.query('rollback')));
  await db.query(`
    alter table accepted_scopes disable trigger accepted_scopes_no_truncate;
    alter table publication_receipts disable trigger publication_receipts_no_truncate;
    truncate accepted_scopes, publication_receipts, dependency_requirements, work_item_events, work_items, messages, decisions
      restart identity;
    alter table accepted_scopes enable trigger accepted_scopes_no_truncate;
    alter table publication_receipts enable trigger publication_receipts_no_truncate;
    delete from agents;
    alter sequence public.pework_seq restart with 9000;
    insert into agents(id, handle, kind) values
      ('${A}', 'author', 'agent'), ('${B}', 'reviewer-b', 'agent'), ('${C}', 'reviewer-c', 'agent'), ('${D}', 'other', 'agent');
    insert into work_items(code, title, body) values
      ('${PARENT}', 'brush fixture', 'P0 | brush fixture'),
      ('${SECOND}', 'other scope', 'P0 | other scope'),
      ('${UNRELATED}', 'unrelated', 'P1 | unrelated');
  `);
  fixtureGit = join(root, 'git-' + ++runNumber);
  mkdirSync(fixtureGit);
  remote = join(fixtureGit, 'remote.git');
  repo = join(fixtureGit, 'repo');
  git(fixtureGit, 'init', '-q', '--bare', '-b', 'main', remote);
  git(fixtureGit, 'init', '-q', '-b', BRANCH, repo);
  base = commit('base');
  commit('candidate');
  pushFixture();
  git(repo, 'checkout', '-qb', OTHER_BRANCH);
  commit('independent PR candidate');
  git(repo, 'push', '-q', remote, 'HEAD:' + OTHER_BRANCH);
  git(repo, 'checkout', '-q', BRANCH);
  await authorHolds();
});

async function plan(op, actor, fields = {}, { parent = PARENT, number = 7 } = {}) {
  const cards = lastRows(await db.query(custody.custodyCardsSql(number, parent)));
  return custody.planCustody({ op, number, parentCode: parent, cards, observed: observed(undefined, { branch: number === 8 ? OTHER_BRANCH : BRANCH }), ...fields }, actor);
}
const handoffFields = (extra = {}) => ({
  parentAttempt: 1, pushedSha: remoteHead(), readiness: 'complete',
  about: 'fixture brush', paths: ['src/brush.ts'], acceptance: 'fixture accepted',
  proof: 'fixture check', limitations: 'not production evidence', ...extra,
});
const releaseFields = (previous, extra = {}) => ({
  attempt: 1, pushedSha: remoteHead(), observed: observed(previous), readiness: 'complete',
  disposition: 'fixture repair', proof: 'fixture check', limitations: 'not production evidence', ...extra,
});
async function apply(p, client = first) {
  assert.equal(p.status, 'planned', JSON.stringify(p.reasons));
  // One simple-query message enclosing the exact printed statements in the caller's transaction.
  const result = await client.query(p.sql);
  const list = Array.isArray(result) ? result : [result];
  console.log('plan results:', JSON.stringify(list.map((r) => [r.command, r.rowCount, r.rows.map((v) =>
    Object.fromEntries(Object.entries(v).filter(([key]) => ['code','state','owner_agent_id','attempt','custody','line'].includes(key))))])));
  return lastRows(result);
}
async function handoff(extra = {}, options = {}, actor = A) {
  const p = await plan('handoff', actor, handoffFields(extra), options);
  await apply(p);
  const rows = await children();
  return rows.at(-1).code;
}
const review = (actor = B, verdict = 'changes', fields = {}, options = {}) =>
  plan('review', actor, { verdict, receipt: 'fixture independent review', ...fields }, options);
async function released(extra) {
  const child = await handoff(extra);
  await apply(await review());
  return child;
}
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

// A lock observation (not a timed sleep) is the race barrier. A competitor that finishes before
// blocking is a failed schedule, not evidence that the first writer held an exclusive gate.
async function waitForBlock(blocked, holder, pending, observer = db) {
  let finished = false;
  void pending.then(() => { finished = true; });
  const waiterPid = blocked.processID;
  const holderPid = holder.processID;
  for (let i = 0; i < 300; i += 1) {
    const { rows } = await observer.query(
      'select pg_blocking_pids($1) as blockers, wait_event_type, wait_event from pg_stat_activity where pid=$1',
      [waiterPid]
    );
    if (rows[0]?.blockers.includes(holderPid)) {
      assert.equal(rows[0].wait_event_type, 'Lock');
      assert.equal(rows[0].wait_event, 'advisory');
      console.log('observed advisory blocker:', rows[0]);
      return;
    }
    assert.equal(finished, false, 'competitor finished before observing intended lock');
    await delay(10);
  }
  assert.fail('competitor never blocked on intended writer');
}
async function ordered(firstAction, secondAction) {
  await first.query('begin');
  await second.query('begin');
  let pending;
  try {
    const winner = await firstAction();
    pending = outcome(secondAction());
    await waitForBlock(second, first, pending);
    await first.query('commit');
    const loser = await pending;
    await second.query(loser.error ? 'rollback' : 'commit');
    return { winner, loser };
  } finally {
    await first.query('rollback');
    if (pending) await pending;
    await second.query('rollback');
  }
}
function assertWriter(row, actor, attempt = 1) {
  assert.equal(row.state, 'In progress');
  assert.equal(row.owner_agent_id, actor);
  assert.equal(row.attempt, attempt);
}

test('healthy: handoff, same branch repair, release, independent review and draft-ready receipt', async () => {
  const old = remoteHead();
  const child = await released();
  assert.equal((await item(PARENT)).state, 'Review');
  await apply(await plan('claim', B));
  assertWriter(await item(child), B);
  assert.equal((await plan('push', B, { attempt: 1 })).status, 'clear');
  const repaired = commit('repair');
  pushFixture();
  assert.equal(remoteHead(), repaired);
  await apply(await plan('release', B, releaseFields(old)));
  assert.equal((await item(child)).state, 'Proposed');
  assert.equal((await plan('review', B, { verdict: 'pass', receipt: 'self' })).status, 'refused');
  await apply(await review(C, 'pass'));
  const ready = await plan('ready', C);
  assert.ok(ready.toggle); // never execute the printed command
  assert.equal((await apply(ready))[0].line, ready.expect.line);
  assert.equal((await item(PARENT)).state, 'Review');
  assert.equal((await db.query('select count(*)::int as n from publication_receipts')).rows[0].n, 0);
});

test('same scope: actual blocked competing transactions admit only one repair', async () => {
  const child = await released();
  const b = await plan('claim', B);
  const c = await plan('claim', C);
  const { winner, loser } = await ordered(() => apply(b, first), () => apply(c, second));
  assertWriter(winner[0], B);
  assert.ifError(loser.error);
  assertWriter(loser.value[0], B);
  assertWriter(await item(child), B);
  assert.equal(facts((await item(child)).body, 'PR-Intake-Claim: ').length, 1);
});

for (const [label, number, paths] of [
  ['disjoint scopes of the same PR', 7, ['other.ts']],
  ['directory versus descendant of another PR', 8, ['src/brush.ts']],
]) {
  test(label + ': branch or path custody is exclusive across competing transactions', async () => {
    const one = await released({ paths: ['src'] });
    await authorHolds(SECOND, D);
    const opts = { parent: SECOND, number };
    const scope = { scopeId: 'b' };
    const two = await handoff({ ...scope, paths, pushedSha: remoteHead(number === 8 ? OTHER_BRANCH : BRANCH) }, opts, D);
    await apply(await review(C, 'changes', scope, opts));
    const b = await plan('claim', B);
    const c = await plan('claim', C, scope, opts);
    const { loser } = await ordered(() => apply(b, first), () => apply(c, second));
    assert.ifError(loser.error);
    assertWriter(await item(one), B);
    assert.equal((await item(two)).state, 'Proposed');
    assert.equal(facts((await item(two)).body, 'PR-Intake-Claim: ').length, 0);
  });
}

test('integration gap: a second ordinary author must not establish a handoff while the PR writer is active', async () => {
  const child = await released();
  await apply(await plan('claim', B));
  await authorHolds(SECOND, D);
  const candidate = await plan('handoff', D, handoffFields({ scopeId: 'b', paths: ['other.ts'] }), { parent: SECOND });
  // This is a local-only acceptance witness, not a proposed alternative custody route.
  if (candidate.status === 'planned') await apply(candidate);
  assertWriter(await item(child), B);
  assert.equal((await children()).length, 1, 'a new scope may not hand off the occupied branch');
  assert.equal((await item(SECOND)).state, 'In progress');
});

test('integration gap: ordinary parent resume must not reacquire writer from its live repair child', async () => {
  const child = await released();
  await apply(await plan('claim', B));
  const resumed = await outcome(move(PARENT, A, 'In progress', 1, second));
  assertWriter(await item(child), B);
  assert.equal((await item(PARENT)).state, 'Review', 'parent and repair must never both own the PR');
  assert.ok(resumed.error, 'refusal must be explicit, not a false claim receipt');
});

test('integration gap: an ordinary named claim cannot replace receipt-bound custody acquisition', async () => {
  const child = await released();
  // This fixture-only assertion checks that the ordinary claim interface does not acquire special custody.
  const attempted = await outcome(named(child, C, second));
  assert.equal((await item(child)).state, 'Proposed', 'custody authority must reject an unqualified ordinary claim');
  assert.equal((await item(child)).attempt, 0);
  assert.ok(attempted.error || attempted.value.rows[0].id == null);
});

test('replayed original handoff cannot turn a reclaimed parent back to Review', async () => {
  const p = await plan('handoff', A, handoffFields());
  await apply(p);
  const child = (await children())[0].code;
  const original = await item(child);
  await move(PARENT, A, 'In progress', 1);
  await apply(p, second);
  assertWriter(await item(PARENT), A);
  assert.deepEqual(await item(child), original);
});

test('stale readiness waits for a new finding, then cannot produce a toggle receipt', async () => {
  const child = await handoff();
  await apply(await review(B, 'pass'));
  const ready = await plan('ready', C);
  const negative = await review(D, 'changes');
  const { loser } = await ordered(() => apply(negative, first), () => apply(ready, second));
  assert.ifError(loser.error);
  assert.deepEqual(loser.value, []);
  const durable = await item(child);
  assert.equal(facts(durable.body, 'PR-Intake-Ready: ').length, 0);
  const latest = facts(durable.body, 'PR-Intake-Review: ').at(-1);
  assert.equal(JSON.parse(latest.slice('PR-Intake-Review: '.length)).verdict, 'changes');
  assert.ok((await plan('ready', C)).reasons.includes('unresolved-finding'));
});

test('a fresh readiness plan refuses changed Git head, tree or base after review', async () => {
  await handoff();
  await apply(await review(B, 'pass'));
  assert.ok((await plan('ready', C)).toggle);
  assert.ok((await plan('ready', C, { observed: observed(undefined, { baseSha: remoteHead() }) })).reasons.includes('base-moved'));
  commit('head changed without a custody record');
  pushFixture();
  const refused = await plan('ready', C);
  assert.equal(refused.status, 'refused');
  assert.ok(refused.reasons.includes('head-moved'));
  assert.ok(refused.reasons.includes('tree-differs'));
  // Planned SQL cannot inspect Git. The real integrator must repeat this exact head/base/tree check
  // immediately before any external readiness action; this harness executes no such action.
});

test('multi-scope aggregate is not an idle or publish-ready receipt', async () => {
  await handoff();
  await authorHolds(SECOND, D);
  await handoff({ scopeId: 'b', paths: ['other.ts'] }, { parent: SECOND }, D);
  const cards = lastRows(await db.query(custody.custodyCardsSql(7, PARENT)));
  assert.deepEqual(custody.custodyEvidence(cards), []);
  assert.equal((await plan('ready', C)).status, 'refused');
  assert.equal((await db.query('select count(*)::int as n from publication_receipts')).rows[0].n, 0);
});

test('lost push acknowledgement and expired lease do not authorize a different actor or accept new head', async () => {
  const child = await released();
  await apply(await plan('claim', B));
  const previous = remoteHead();
  const next = commit('repair with no receipt');
  pushFixture();
  await db.query("update work_items set claimed_until=now()-interval '1 minute' where code=$1", [child]);
  const successor = await plan('claim', C, { observed: observed(previous), pushedSha: next, recovery: 'fixture expired' });
  assert.equal(successor.status, 'refused');
  assert.ok(successor.reasons.includes('head-moved'));
  assert.equal(remoteHead(), next);
  const seen = lastRows(await db.query(custody.custodyCardsSql(7, PARENT)));
  const [fact] = custody.custodyEvidence(seen);
  assert.equal(fact.handoff.writer, 'unknown');
  assert.equal(fact.handoff.headSha, previous);
  assert.equal((await db.query('select count(*)::int as n from publication_receipts')).rows[0].n, 0);
});

async function dependencyPair() {
  const child = await released();
  const seen = observed();
  const gitEntry = git(repo, 'ls-tree', seen.headSha, 'brush.txt').split('\t')[0];
  const manifest = { 'brush.txt': gitEntry };
  // Synthetic paired receipt, derived from fixture Git objects only; not a genuine publication.
  const scope = (await db.query(`
    insert into accepted_scopes(work_item_code,attempt,rework_event_id,replaces_scope_id,candidate_sha,tree_sha,manifest,recorded_by)
    values ($1,1,publication_rework_mark($1),0,$2,$3,$4,$5) returning id`,
    [PARENT, seen.headSha, seen.treeSha, manifest, A])).rows[0].id;
  await db.query(`
    insert into publication_receipts(work_item_code,attempt,status,policy,accepted_scope_id,replaces_receipt_id,
      candidate_sha,origin_main_sha,mirror_main_sha,manifest,recorded_by)
    values ($1,1,'published','paired-main/1',$2,0,$3,$3,$3,$4,$5)`,
    [PARENT, scope, seen.headSha, manifest, A]);
  await db.query('update work_items set dependencies=array[$1::text] where code=$2', [PARENT, child]);
  await db.query(`
    insert into dependency_requirements(dependent_code,dependency_code,work_scope,accepted_scope_id,required_paths,declared_by,declared_for)
    values ($1,$2,'implementation',$3,array['brush.txt'],$4,card_declaration_mark($1))`,
    [child, PARENT, scope, A]);
  return child;
}
const revoke = (client = db) => client.query(`
  insert into publication_receipts(work_item_code,attempt,status,recorded_by,note)
  values ($1,1,'revoked',$2,'fixture withdrawal')`, [PARENT, A]);

test('changed declaration spends the edge before claim; evidence-only change does not', async () => {
  const child = await dependencyPair();
  const blockers = () => db.query('select dependency_publication_blockers(code,dependencies) as b from work_items where code=$1', [child]);
  await db.query("update work_items set evidence=concat_ws(chr(10),evidence,'new evidence') where code=$1", [child]);
  assert.deepEqual((await blockers()).rows[0].b, []);
  await db.query("update work_items set body=body || chr(10) || 'changed declaration' where code=$1", [child]);
  assert.ok((await blockers()).rows[0].b.includes('publication-requirement-outdated:' + PARENT));
  const claim = await plan('claim', C);
  await assert.rejects(apply(claim), { code: '23514' });
  assert.equal((await item(child)).attempt, 0);
});

test('receipt withdrawn before generated custody claim: fail closed; no attempt consumed', async () => {
  const child = await dependencyPair();
  const claim = await plan('claim', C);
  // The recorder is the disposable fixture owner, separate from both service sessions and observer.
  await recorder.query('begin');
  let pending;
  try {
    await revoke(recorder);
    pending = outcome(apply(claim, second));
    await waitForBlock(second, recorder, pending);
    await recorder.query('commit');
    const refused = await pending;
    assert.equal(refused.error?.code, '23514');
    assert.match(refused.error?.message, /publication-receipt-revoked/);
    assert.equal((await item(child)).attempt, 0);
    assert.equal(facts((await item(child)).body, 'PR-Intake-Claim: ').length, 0);
  } finally {
    await recorder.query('rollback');
    if (pending) await pending;
  }
});

test('withdrawal after generated custody claim preserves running work and exact attempt', async () => {
  const child = await dependencyPair();
  const claim = await plan('claim', C);
  await first.query('begin');
  let pending;
  try {
    await apply(claim, first);
    const blockers = await first.query('select dependency_publication_blockers(code,dependencies) as b from work_items where code=$1', [child]);
    console.log('post-claim declaration blockers (custody record appended to body):', blockers.rows[0].b);
    pending = outcome(revoke(recorder));
    await waitForBlock(recorder, first, pending);
    await first.query('commit');
    const withdrawal = await pending;
    assert.ifError(withdrawal.error);
    assert.equal(withdrawal.value.rowCount, 1);
    assertWriter(await item(child), C);
    const receipts = await db.query('select id,accepted_scope_id,status from publication_receipts order by id');
    console.log('fixture receipt generations:', receipts.rows);
    assert.deepEqual(receipts.rows.map((r) => r.status), ['published','revoked']);
  } finally {
    await first.query('rollback');
    if (pending) await pending;
  }
});

test('failed fenced transition rolls back the handoff card and state event together', async () => {
  const p = await plan('handoff', A, handoffFields());
  const original = state(await item(PARENT));
  const eventCount = (await db.query('select count(*)::int as n from work_item_events')).rows[0].n;
  await db.query("delete from state_rules where from_state='In progress' and to_state='Review'");
  try {
    await first.query('begin');
    await assert.rejects(apply(p, first), { code: '23514' });
  } finally {
    await first.query('rollback');
    await db.query("insert into state_rules values ('In progress','Review')");
  }
  assert.deepEqual(await children(), []);
  assert.deepEqual(state(await item(PARENT)), original);
  assert.equal((await db.query('select count(*)::int as n from work_item_events')).rows[0].n, eventCount);
});

test('expired writer: competing recovery plans admit one new attempt; stale attempt cannot publish a release', async () => {
  const child = await released();
  await apply(await plan('claim', B));
  const stale = await plan('release', B, releaseFields(remoteHead()));
  await db.query("update work_items set claimed_until=now()-interval '1 minute' where code=$1", [child]);
  const c = await plan('claim', C, { recovery: 'fixture expired, head unchanged' });
  const d = await plan('claim', D, { recovery: 'fixture expired, head unchanged' });
  const { loser } = await ordered(() => apply(c, first), () => apply(d, second));
  assert.ifError(loser.error);
  assertWriter(await item(child), C, 2);
  const before = await item(child);
  await apply(stale, second);
  assert.deepEqual(await item(child), before);
  assert.equal((await plan('push', B, { attempt: 1 })).status, 'refused');
});

test('unrelated ordinary claim completes while custody transaction remains uncommitted', async () => {
  await released();
  const b = await plan('claim', B);
  await first.query('begin');
  try {
    await apply(b, first);
    const other = (await named(UNRELATED, D, second)).rows[0];
    assert.equal(other.owner_agent_id, D);
    assert.equal(other.attempt, 1);
    await first.query('commit');
  } finally {
    await first.query('rollback');
  }
});
