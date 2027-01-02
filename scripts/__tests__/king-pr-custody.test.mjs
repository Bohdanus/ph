/**
 * PEWORK-2273: the printed custody SQL run against King's captured claim functions in an in-memory PostgreSQL, with
 * the candidate commits in a disposable bare Git repository. The agents here are identities in a fixture: this is
 * not the two-agent pilot, and it never connects to King.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { custodyCardsSql, custodyEvidence, planCustody } from '../lib/king-pr-custody.mjs';
import { handoffCardsSql } from '../lib/king-pr-handoff.mjs';
import { run } from '../king-pr-intake.mjs';

vi.setConfig({ testTimeout: 30_000 });

const AUTHOR = '11111111-1111-4111-8111-111111111111';
const ONE = '22222222-2222-4222-8222-222222222222';
const TWO = '33333333-3333-4333-8333-333333333333';
const THREE = '44444444-4444-4444-8444-444444444444';
const PARENT = 'PEWORK-100';
const OTHER = 'PEWORK-101';
const BRANCH = 'task/fix';
const MINUTE = 60_000;

const snapshot = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../integration/pickup-live-function-snapshot.json'),
    'utf8'
  )
);

// The live state_rules of 2 January 2027 and the two work_items constraints that tie owner and lease to the state.
const FIXTURE = `
  create table public.agents (
    id uuid primary key default gen_random_uuid(), handle text unique not null, kind text not null,
    name text, role text, state text, heartbeat timestamptz, active boolean not null default true
  );
  create sequence public.pework_seq start 9000;
  create table public.work_items (
    id bigint generated always as identity primary key,
    code text unique not null default 'PEWORK-' || nextval('public.pework_seq'),
    title text not null, body text not null default '', state text not null default 'Proposed',
    owner_agent_id uuid, attempt integer not null default 0, claimed_until timestamptz, created_by uuid,
    last_owner_response timestamptz, source text not null default 'native', evidence text,
    dependencies text[] not null default '{}', lane text, updated_at timestamptz not null default now(),
    check ((state = 'Proposed') = (owner_agent_id is null)),
    check ((state in ('Claimed', 'In progress')) = (claimed_until is not null))
  );
  create table public.messages (work_item_code text, kind text, subject text);
  create table public.state_rules (from_state text, to_state text);
  insert into public.state_rules values
    ('Blocked','In progress'), ('Blocked','Ready for publication'), ('Blocked','Review'), ('Claimed','In progress'),
    ('Claimed','Proposed'), ('In progress','Blocked'), ('In progress','Proposed'), ('In progress','Review'),
    ('Proposed','Claimed'), ('Ready for publication','Blocked'), ('Ready for publication','Done'),
    ('Ready for publication','In progress'), ('Ready for publication','Review'), ('Review','Blocked'),
    ('Review','In progress'), ('Review','Ready for publication');
  create table public.events (code text, from_state text, to_state text, actor text);
  create function public.guard_work_item() returns trigger language plpgsql as $body$
  begin
    if new.state is distinct from old.state then
      if not exists (select 1 from state_rules where from_state = old.state and to_state = new.state) then
        raise exception 'illegal transition % -> %', old.state, new.state;
      end if;
      insert into events values (old.code, old.state, new.state, current_setting('app.actor', true));
    end if;
    return new;
  end $body$;
  create trigger guard_work_item before update on public.work_items
    for each row execute function public.guard_work_item();
  create function public.renew_lease(p_code text, p_agent uuid, p_lease interval default '00:30:00')
  returns work_items language plpgsql as $body$
  declare r work_items;
  begin
    update work_items w set claimed_until = now() + p_lease
     where w.code = p_code and w.owner_agent_id = p_agent and w.state in ('Claimed', 'In progress')
    returning w.* into r;
    if r.id is null then raise exception 'no leased item % owned by agent %', p_code, p_agent; end if;
    return r;
  end $body$;
`;

let db;
let root;
let remote;
let clones;
let mainSha;

// A fresh environment: a GIT_DIR inherited from a hook would point these commands at the real repository.
const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      // A file that does not exist: Git for Windows cannot read the null device as a config file.
      GIT_CONFIG_GLOBAL: join(root, 'no-gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  }).trim();

function commit(name, file, content) {
  const cwd = clones[name];
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', 'edit ' + file);
  return git(cwd, 'rev-parse', 'HEAD');
}
const push = (name) => git(clones[name], 'push', '-q', 'origin', 'HEAD:' + BRANCH);
const remoteHead = () => git(root, 'ls-remote', remote, 'refs/heads/' + BRANCH).split('\t')[0];
const sync = (name) => {
  git(clones[name], 'fetch', '-q', 'origin');
  git(clones[name], 'reset', '-q', '--hard', 'origin/' + BRANCH);
};

/** What an agent reads from the PR and Git just before planning. */
function observe(extra = {}, previous = null) {
  const head = remoteHead();
  const cwd = clones.observer;
  git(cwd, 'fetch', '-q', 'origin');
  let fastForward = false;
  if (previous) {
    try {
      git(cwd, 'merge-base', '--is-ancestor', previous, head);
      fastForward = true;
    } catch {
      fastForward = false;
    }
  }
  return {
    headRepository: 'Bohdanus/ph',
    branch: BRANCH,
    headSha: head,
    baseSha: mainSha,
    treeSha: git(cwd, 'rev-parse', head + '^{tree}'),
    remoteHead: head,
    fastForward,
    isDraft: true,
    ...extra,
  };
}

const rows = async (sql) => (await db.exec(sql)).at(-1).rows;
const cards = (number = 7, parent = PARENT) => rows(custodyCardsSql(number, parent));
const item = async (code) => (await db.query('select * from work_items where code = $1', [code])).rows[0];
const childCode = async () =>
  (await db.query("select code from work_items where code not in ('PEWORK-100', 'PEWORK-101') order by id")).rows.map(
    (row) => row.code
  );
const events = async (code) =>
  (await db.query('select from_state, to_state from events where code = $1', [code])).rows.map(
    (row) => row.from_state + ' > ' + row.to_state
  );

async function plan(op, agent, fields = {}, { now = Date.now(), number = 7, parent = PARENT } = {}) {
  return planCustody(
    { op, number, parentCode: parent, cards: await cards(number, parent), observed: observe(), ...fields },
    agent,
    { now }
  );
}
async function apply(result) {
  expect(result.reasons).toEqual([]);
  expect(result.status).toBe('planned');
  return rows(result.sql);
}

const handoffFields = (extra = {}) => ({
  parentAttempt: 1,
  pushedSha: remoteHead(),
  readiness: 'complete',
  about: "Keep the brush's preview after cancel",
  paths: ['src/brush.ts'],
  acceptance: 'preview stays',
  proof: 'vitest brush: 3 passed',
  limitations: 'no e2e',
  ...extra,
});
const releaseFields = (previous, extra = {}) => ({
  attempt: 1,
  pushedSha: remoteHead(),
  observed: observe({}, previous),
  readiness: 'complete',
  disposition: 'fixed the leak',
  proof: 'vitest brush: 4 passed',
  limitations: 'no e2e',
  ...extra,
});

async function authorHolds(code = PARENT, agent = AUTHOR) {
  await db.query('select * from claim_work_item($1, $2)', [code, agent]);
  const claimed = await item(code);
  await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', $3)", [
    code,
    agent,
    claimed.attempt,
  ]);
}
async function handOff(extra) {
  await apply(await plan('handoff', AUTHOR, handoffFields(extra)));
  return (await childCode())[0];
}
async function find(agent = ONE, receipt = 'PEMSG-1: cancel leaks a canvas') {
  await apply(await plan('review', agent, { verdict: 'changes', receipt }));
}
const expireLease = (code) =>
  db.query("update work_items set claimed_until = now() - interval '1 minute' where code = $1", [code]);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(FIXTURE);
  for (const { definition, digest } of snapshot.functions) {
    expect(createHash('md5').update(definition, 'utf8').digest('hex')).toBe(digest);
    await db.exec(definition);
  }
}, 60_000);

afterAll(async () => db?.close());

beforeEach(async () => {
  await db.exec(`
    truncate public.events, public.messages, public.work_items, public.agents restart identity cascade;
    insert into public.agents(id, handle, kind) values
      ('${AUTHOR}', 'author', 'agent'), ('${ONE}', 'one', 'agent'), ('${TWO}', 'two', 'agent'),
      ('${THREE}', 'three', 'agent');
    insert into public.work_items(code, title, body) values
      ('${PARENT}', 'brush work', 'P0 | brush work'), ('${OTHER}', 'other work', 'P1 | other work');
  `);
  root = mkdtempSync(join(tmpdir(), 'ph-custody-'));
  remote = join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  clones = {};
  for (const name of ['author', 'one', 'two', 'observer']) {
    clones[name] = join(root, name);
    git(root, 'clone', '-q', remote, clones[name]);
  }
  git(clones.author, 'checkout', '-q', '-b', 'main');
  mainSha = commit('author', 'base.txt', 'base');
  git(clones.author, 'push', '-q', 'origin', 'main');
  git(clones.author, 'checkout', '-q', '-b', BRANCH);
  commit('author', 'brush.txt', 'candidate');
  push('author');
  await authorHolds();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('author to reviewer to next reviewer on the same PR', () => {
  it('moves one writer at a time and keeps one card across revisions', async () => {
    const first = remoteHead();
    const handoff = await plan('handoff', AUTHOR, handoffFields());
    const after = await apply(handoff);
    const [child] = await childCode();
    expect(after.map(({ code, state, owner_agent_id }) => [code, state, owner_agent_id])).toEqual([
      [PARENT, 'Review', AUTHOR],
      [child, 'Proposed', null],
    ]);
    expect((await item(child)).attempt).toBe(0);
    // The same request after a lost reply changes nothing, and a fresh plan sees it is done.
    const before = await item(child);
    await rows(handoff.sql);
    expect(await item(child)).toEqual(before);
    expect((await childCode()).length).toBe(1);
    expect((await plan('handoff', AUTHOR, handoffFields())).status).toBe('done');

    // The author moves on, and ordinary pickup gives the next agent ordinary work, never the custody card.
    await authorHolds(OTHER);
    const picked = (await db.query("select pickup('unrelated-agent') as result")).rows[0].result;
    expect(picked.status).toBe('empty');

    expect((await plan('review', AUTHOR, { verdict: 'pass', receipt: 'mine' })).reasons).toEqual(['self-review']);
    await find();

    // Both reviewers plan from the same read; one claim lands.
    const forOne = await plan('claim', ONE);
    const forTwo = await plan('claim', TWO);
    const wonByOne = await apply(forOne);
    expect(wonByOne[0]).toMatchObject({ state: 'In progress', owner_agent_id: ONE, attempt: 1 });
    const lostByTwo = await apply(forTwo);
    expect(lostByTwo[0]).toMatchObject({ owner_agent_id: ONE, attempt: 1 });
    // A replay after a lost reply keeps the same attempt.
    expect((await rows(forOne.sql))[0]).toMatchObject({ owner_agent_id: ONE, attempt: 1 });
    expect((await plan('claim', ONE)).status).toBe('done');
    expect((await plan('claim', TWO)).reasons).toEqual(['writer-active']);
    expect((await plan('push', ONE, { attempt: 1 })).status).toBe('clear');
    expect((await plan('push', TWO, { attempt: 1 })).reasons).toEqual(['not-the-writer']);
    await expect(db.query('select renew_lease($1, $2)', [child, TWO])).rejects.toThrow(/no leased item/);
    await expect(
      db.query("select * from transition_work_item_fenced($1, $2, 'Proposed', 1)", [child, AUTHOR])
    ).rejects.toThrow(/fenced/);

    sync('one');
    const fixed = commit('one', 'brush.txt', 'candidate, fixed');
    // Not offered before it is on the remote.
    const unpushed = releaseFields(first, { pushedSha: fixed, observed: observe({ headSha: fixed }, first) });
    expect((await plan('release', ONE, unpushed)).reasons).toEqual(['push-not-verified']);
    push('one');
    const release = await plan('release', ONE, releaseFields(first));
    const yielded = await apply(release);
    expect(yielded[0]).toMatchObject({ state: 'Proposed', owner_agent_id: null, attempt: 1 });
    expect(yielded[0].custody).toBe(release.expect.custody);
    await rows(release.sql);
    expect((await plan('release', ONE, releaseFields(first))).status).toBe('done');
    expect((await item(child)).body.split('PR-Intake-Custody: ').length - 1).toBe(2);

    // The finding was about the old head; the fixer is now an author of the delta and cannot approve it.
    const [facts] = custodyEvidence(await cards());
    expect(facts.handoff).toMatchObject({ headSha: fixed, writer: 'released', deltaAuthors: [AUTHOR, ONE] });
    expect(facts.review).toBeUndefined();
    expect((await plan('claim', TWO)).reasons).toEqual(['no-confirmed-finding']);
    expect((await plan('review', ONE, { verdict: 'pass', receipt: 'mine' })).reasons).toEqual(['self-review']);

    // A second finding goes round the same card, and its attempt keeps counting.
    await find(TWO, 'PEMSG-2: preview lost on resize');
    // Another reviewer's pass is recorded and does not outvote the finding.
    await apply(await plan('review', THREE, { verdict: 'pass', receipt: 'looks fine' }));
    expect(custodyEvidence(await cards())[0].review).toMatchObject({ verdict: 'changes', reviewer: TWO });
    expect((await plan('ready', THREE)).reasons).toEqual(['unresolved-finding']);
    const second = await apply(await plan('claim', TWO));
    expect(second[0]).toMatchObject({ state: 'In progress', owner_agent_id: TWO, attempt: 2 });
    // The former writer's stale attempt settles nothing.
    expect((await plan('release', ONE, releaseFields(fixed))).reasons).toEqual(['not-the-writer']);
    await rows(release.sql);
    expect(await item(child)).toMatchObject({ state: 'In progress', owner_agent_id: TWO, attempt: 2 });
    sync('two');
    const again = commit('two', 'brush.txt', 'candidate, fixed twice');
    push('two');
    await apply(await plan('release', TWO, releaseFields(fixed, { attempt: 2 })));
    await apply(await plan('review', THREE, { verdict: 'pass', receipt: 'PEMSG-3' }));

    const final = await rows(handoffCardsSql([PARENT]));
    expect(custodyEvidence(final[0].json_build_object.cards)).toEqual([
      {
        number: 7,
        handoff: {
          headSha: again,
          at: expect.any(String),
          writer: 'released',
          deltaAuthors: [AUTHOR, ONE, TWO],
          scope: null,
        },
        review: {
          headSha: again,
          baseSha: mainSha,
          scope: null,
          verdict: 'pass',
          reviewer: THREE,
          receipt: 'PEMSG-3',
        },
      },
    ]);
    expect((await childCode()).length).toBe(1);
    expect(await events(child)).toEqual([
      'Proposed > Claimed',
      'Claimed > In progress',
      'In progress > Proposed',
      'Proposed > Claimed',
      'Claimed > In progress',
      'In progress > Proposed',
    ]);
    expect((await item(PARENT)).attempt).toBe(1);
  });
});

describe('refusals', () => {
  it('does not treat Review attribution as a release', async () => {
    await db.query("select * from transition_work_item_fenced($1, $2, 'Review', 1)", [PARENT, AUTHOR]);
    expect((await plan('claim', ONE)).reasons).toEqual(['no-handoff-record']);
  });

  it('records nothing when the author lease has expired or the caller is not the author', async () => {
    expect((await plan('handoff', ONE, handoffFields())).reasons).toEqual(['not-the-author']);
    expect((await plan('handoff', AUTHOR, handoffFields({ parentAttempt: 2 }))).reasons).toEqual(['not-the-author']);
    const ready = await plan('handoff', AUTHOR, handoffFields());
    await expireLease(PARENT);
    await db.exec(ready.sql);
    expect(await childCode()).toEqual([]);
  });

  it('names what differs from the handed-off candidate', async () => {
    await handOff();
    await find();
    const wrong = async (observed) => (await plan('claim', ONE, { observed: observe(observed) })).reasons;
    expect(await wrong({ headRepository: 'someone/ph' })).toEqual(['wrong-repository']);
    expect(await wrong({ branch: 'task/other' })).toEqual(['wrong-branch']);
    expect(await wrong({ headSha: 'a'.repeat(40) })).toEqual(['head-moved']);
    expect(await wrong({ baseSha: 'b'.repeat(40) })).toEqual(['base-moved']);
    expect(await wrong({ treeSha: 'c'.repeat(40) })).toEqual(['tree-differs']);
    // Another PR or scope has its own key, so nothing was handed off under it.
    expect((await plan('claim', ONE, {}, { number: 8 })).reasons).toEqual(['no-handoff-record']);
    expect((await plan('claim', ONE, { scopeId: 'other' })).reasons).toEqual(['no-handoff-record']);
  });

  it('needs a verdict on the base observed now, not the base of the handoff', async () => {
    await handOff();
    await find();
    const moved = { observed: observe({ baseSha: 'b'.repeat(40) }) };
    expect((await plan('claim', ONE, moved)).reasons).toEqual(['base-moved']);
    expect((await plan('ready', ONE, moved)).reasons).toEqual(['unresolved-finding']);
    await apply(await plan('review', TWO, { ...moved, verdict: 'changes', receipt: 'PEMSG-2: still leaks' }));
    const claimed = await apply(await plan('claim', TWO, moved));
    expect(claimed[0]).toMatchObject({ state: 'In progress', owner_agent_id: TWO });
  });

  it('counts an unreleased claimant as an author when the author hands off what the branch now holds', async () => {
    const first = remoteHead();
    const child = await handOff();
    await find();
    await apply(await plan('claim', ONE));
    sync('one');
    commit('one', 'brush.txt', 'pushed, never released');
    push('one');
    await expireLease(child);
    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [PARENT, AUTHOR]);
    const taken = { observed: observe({}, first), recovery: 'one silent; handing off what the branch holds' };
    await apply(await plan('handoff', AUTHOR, handoffFields(taken)));
    expect(custodyEvidence(await cards())[0].handoff.deltaAuthors).toEqual([AUTHOR, ONE]);
    expect((await plan('review', ONE, { verdict: 'pass', receipt: 'mine' })).reasons).toEqual(['self-review']);
  });

  it('stops the push when the author takes the parent back', async () => {
    await handOff();
    await find();
    await apply(await plan('claim', ONE));
    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [PARENT, AUTHOR]);
    expect((await plan('push', ONE, { attempt: 1 })).reasons).toEqual(['writer-active']);
  });

  it('refuses a second card for one scope', async () => {
    const child = await handOff();
    await db.query("insert into work_items(title, body) select 'copy', body from work_items where code = $1", [child]);
    expect((await plan('claim', ONE)).reasons).toEqual(['duplicate-record']);
  });

  it('refuses reserved paths, an active parent and another claimed scope of the PR or its paths', async () => {
    await handOff();
    await find();
    expect((await plan('claim', ONE, { reservedPaths: ['src'] })).reasons).toEqual(['reserved-path']);
    const stale = await plan('claim', ONE);

    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [PARENT, AUTHOR]);
    expect((await plan('claim', ONE)).reasons).toEqual(['writer-active']);
    // A plan made before the author came back does not land either.
    expect((await rows(stale.sql))[0]).toMatchObject({ state: 'Proposed', attempt: 0 });
    await db.query("select * from transition_work_item_fenced($1, $2, 'Review', 1)", [PARENT, AUTHOR]);

    // A custody card of another PR that holds one of the paths.
    const line = 'PR-Intake-Custody: ' + JSON.stringify({ paths: ['src/brush.ts'] });
    await db.query('update work_items set body = body || $1 where code = $2', [
      '\nPR-Intake-Key: bohdanus/ph#8:' + OTHER + '\n' + line,
      OTHER,
    ]);
    await authorHolds(OTHER, TWO);
    expect((await plan('claim', ONE)).reasons).toEqual(['overlapping-writer']);
    expect((await rows(stale.sql))[0]).toMatchObject({ state: 'Proposed', attempt: 0 });
  });

  // Planned before the other writer arrives, so only the statement itself can see it.
  it.each([
    ['the same file', 'src/editor/a.ts', 'src/editor/a.ts', true],
    ['a directory holding mine', 'src/editor/a.ts', 'src/editor', true],
    ['a directory above that, written with a slash', 'src/editor/a.ts', 'src/', true],
    ['a file inside my directory', 'src/editor', 'src/editor/a.ts', true],
    ['my directory written without its slash', 'src/editor/', 'src/editor', true],
    ['a sibling directory sharing a prefix', 'src/editor', 'src/editor2/a.ts', false],
    ['a directory whose name starts mine', 'src/editor2/a.ts', 'src/editor', false],
    ['a file beside mine', 'src/editor/a.ts', 'src/editor/a.tsx', false],
  ])('agrees with the claim statement about %s', async (_, mine, theirs, clash) => {
    await handOff({ paths: [mine] });
    await find();
    const stale = await plan('claim', ONE);
    await db.query('update work_items set body = body || $1 where code = $2', [
      '\nPR-Intake-Key: bohdanus/ph#8:PEWORK-101\nPR-Intake-Custody: ' + JSON.stringify({ paths: [theirs] }),
      OTHER,
    ]);
    await authorHolds(OTHER, TWO);

    expect((await plan('claim', ONE)).reasons).toEqual(clash ? ['overlapping-writer'] : []);
    expect((await rows(stale.sql))[0]).toMatchObject(
      clash ? { state: 'Proposed', attempt: 0 } : { state: 'In progress', attempt: 1 }
    );
  });

  it('keeps an expired claim unknown until a recovery says why, and fences the old holder', async () => {
    const child = await handOff();
    await find();
    await apply(await plan('claim', ONE));
    await expireLease(child);

    expect((await plan('claim', TWO)).reasons).toEqual(['custody-unknown']);
    expect(custodyEvidence(await cards())[0].handoff.writer).toBe('unknown');
    expect((await plan('push', ONE, { attempt: 1 })).reasons).toEqual(['not-the-writer']);
    const recovered = await apply(await plan('claim', TWO, { recovery: 'one silent; remote still at the handoff' }));
    expect(recovered[0]).toMatchObject({ state: 'In progress', owner_agent_id: TWO, attempt: 2 });
    expect((await item(child)).body).toContain('"recovery":"one silent; remote still at the handoff"');
    expect((await plan('release', ONE, releaseFields(remoteHead()))).reasons).toEqual(['not-the-writer']);
  });

  it('stops a push when the branch moved, keeps the local commit and invalidates the review', async () => {
    const first = remoteHead();
    await handOff();
    await find();
    await apply(await plan('claim', ONE));
    sync('one');
    const mine = commit('one', 'brush.txt', 'repair');
    // Someone with Git access and no claim moves the branch.
    sync('two');
    const theirs = commit('two', 'elsewhere.txt', 'unexpected');
    push('two');

    expect((await plan('push', ONE, { attempt: 1 })).reasons).toEqual(['head-moved']);
    expect(() => push('one')).toThrow(/rejected|non-fast-forward|fetch first/);
    expect(remoteHead()).toBe(theirs);
    expect(git(clones.one, 'rev-parse', 'HEAD')).toBe(mine);
    // The holder's commit is not the head, so the moved branch is not released as the holder's work.
    expect((await plan('release', ONE, releaseFields(first, { pushedSha: mine }))).reasons).toEqual(['head-moved']);
    // A rewrite of the branch cannot be recorded as a repair.
    git(clones.one, 'push', '-q', '--force', 'origin', 'HEAD:' + BRANCH);
    git(clones.one, 'reset', '-q', '--hard', mainSha);
    commit('one', 'brush.txt', 'rewritten');
    git(clones.one, 'push', '-q', '--force', 'origin', 'HEAD:' + BRANCH);
    expect((await plan('release', ONE, releaseFields(first))).reasons).toEqual(['not-fast-forward']);
    expect(git(clones.one, 'cat-file', '-t', mine)).toBe('commit');
  });

  it('lets only a writer change the head of a handed-off PR', async () => {
    const first = remoteHead();
    await handOff();
    sync('author');
    commit('author', 'brush.txt', 'second revision');
    push('author');
    expect((await plan('handoff', AUTHOR, handoffFields())).reasons).toEqual(['claim-first']);
    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [PARENT, AUTHOR]);
    // A rewritten branch is not a new revision of the handed-off one.
    expect((await plan('handoff', AUTHOR, handoffFields())).reasons).toEqual(['not-fast-forward']);
    await apply(await plan('handoff', AUTHOR, handoffFields({ observed: observe({}, first) })));
    expect(await item(PARENT)).toMatchObject({ state: 'Review', attempt: 1 });
    expect(custodyEvidence(await cards())[0].handoff).toMatchObject({
      headSha: remoteHead(),
      writer: 'released',
      deltaAuthors: [AUTHOR],
    });
  });
});

/** Scope `b` of the same PR, under another parent. */
async function handOffSecondScope(extra = {}) {
  await authorHolds(OTHER, TWO);
  await apply(
    await plan('handoff', TWO, handoffFields({ scopeId: 'b', paths: ['src/other.ts'], ...extra }), { parent: OTHER })
  );
}
const onB = (op, agent, fields = {}, options = {}) =>
  plan(op, agent, { scopeId: 'b', ...fields }, { parent: OTHER, ...options });
const passOn = async (planner, agent) => apply(await planner('review', agent, { verdict: 'pass', receipt: 'ok' }));

// A parent in Review keeps its owner and attempt as history. That is not a claim on the PR.
describe('a handoff from a parent in Review', () => {
  const toParent = (state) =>
    db.query('select * from transition_work_item_fenced($1, $2, $3, 1)', [PARENT, AUTHOR, state]);
  /** A reviewer repairs nothing and gives the same head back, held. */
  async function reviewerHolds() {
    const child = await handOff();
    await find();
    await apply(await plan('claim', ONE));
    await apply(await plan('release', ONE, releaseFields(remoteHead(), { readiness: 'held' })));
    return child;
  }

  it('cannot revise the record a reviewer released at the same head', async () => {
    const child = await reviewerHolds();
    const before = await item(child);
    const replacement = { acceptance: 'anything goes', proof: 'none', limitations: 'none' };
    for (const fields of [{}, replacement, { ...replacement, recovery: 'I wrote it first' }]) {
      expect((await plan('handoff', AUTHOR, handoffFields(fields))).reasons).toEqual(['claim-first']);
    }
    expect(await item(child)).toEqual(before);
  });

  it('only acknowledges the exact request already accepted, and appends nothing for it', async () => {
    const coAuthors = [THREE];
    const child = await handOff({ coAuthors });
    const before = await item(child);
    const retry = await plan('handoff', AUTHOR, handoffFields({ coAuthors }));
    expect(retry).toEqual({ status: 'done', reasons: [], code: child });
    for (const fields of [
      { acceptance: 'preview is cleared' },
      { proof: 'vitest brush: 4 passed' },
      { limitations: 'none' },
      { readiness: 'held' },
      { paths: ['src/brush.ts', 'src/other.ts'] },
      { paths: ['src/other.ts'] },
      { coAuthors: [TWO] },
      { recovery: 'asking again' },
      { observed: observe({ baseSha: 'b'.repeat(40) }) },
    ]) {
      expect((await plan('handoff', AUTHOR, handoffFields(fields))).reasons, JSON.stringify(fields)).toEqual([
        'claim-first',
      ]);
    }
    expect(await item(child)).toEqual(before);
  });

  it('acknowledges a later handoff that added a path, by the paths it named', async () => {
    const child = await handOff();
    await toParent('In progress');
    const later = { paths: ['src/other.ts'], proof: 'vitest other: 1 passed' };
    await apply(await plan('handoff', AUTHOR, handoffFields(later)));
    const before = await item(child);
    expect((await plan('handoff', AUTHOR, handoffFields(later))).status).toBe('done');
    expect((await plan('handoff', AUTHOR, handoffFields())).reasons).toEqual(['claim-first']);
    expect(await item(child)).toEqual(before);
  });

  it('records a new handoff once the author holds the parent again', async () => {
    const child = await reviewerHolds();
    await toParent('In progress');
    await apply(await plan('handoff', AUTHOR, handoffFields({ acceptance: 'preview stays on resize' })));
    expect((await item(PARENT)).state).toBe('Review');
    expect((await item(child)).body).toContain('"acceptance":"preview stays on resize"');
    expect((await item(child)).body.split('PR-Intake-Custody: ').length - 1).toBe(3);
  });

  it('takes a first record for a legacy Review only with an explained recovery', async () => {
    await toParent('Review');
    expect((await plan('handoff', AUTHOR, handoffFields())).reasons).toEqual(['claim-first']);
    expect(await childCode()).toEqual([]);
    const recovery = { recovery: 'in Review since before custody cards' };
    const first = await plan('handoff', AUTHOR, handoffFields(recovery));
    await apply(first);
    const [child] = await childCode();
    const before = await item(child);
    expect(before.body).toContain(first.expect.custody);
    await rows(first.sql);
    expect((await plan('handoff', AUTHOR, handoffFields(recovery))).status).toBe('done');
    expect(await item(child)).toEqual(before);
  });

  // Planned while the author held the parent, so only the statement itself can see that it no longer does.
  it.each([
    ['moved the parent to Review', () => toParent('Review')],
    ['let the lease run out', () => expireLease(PARENT)],
  ])('writes nothing when the author %s after planning', async (_, lose) => {
    const first = await plan('handoff', AUTHOR, handoffFields());
    await lose();
    await rows(first.sql);
    expect(await childCode()).toEqual([]);

    await db.query('truncate public.work_items');
    await db.query("insert into work_items(code, title, body) values ($1, 'brush work', 'P0 | brush work')", [PARENT]);
    await authorHolds();
    const child = await handOff();
    await toParent('In progress');
    const revision = await plan('handoff', AUTHOR, handoffFields({ proof: 'vitest brush: 5 passed' }));
    const before = await item(child);
    await lose();
    await rows(revision.sql);
    expect(await item(child)).toEqual(before);
  });

  it('writes no recovery once the parent has left the Review it was planned from', async () => {
    await toParent('Review');
    const first = await plan('handoff', AUTHOR, handoffFields({ recovery: 'legacy Review' }));
    expect(first.status).toBe('planned');
    await toParent('In progress');
    await rows(first.sql);
    expect(await childCode()).toEqual([]);
  });

  const custodyLines = async (code) => (await item(code)).body.split('PR-Intake-Custody: ').length - 1;

  it.each([
    ['the first record', false, 'In progress'],
    ['a later record', true, 'In progress'],
    ['a recovery planned from Review', false, 'Review'],
  ])('leaves a parent taken back alone when %s is replayed', async (_, later, from) => {
    if (later) {
      await handOff();
      await toParent('In progress');
    }
    if (from === 'Review') await toParent('Review');
    const fields = { proof: 'vitest brush: 5 passed', ...(from === 'Review' && { recovery: 'legacy Review' }) };
    const first = await plan('handoff', AUTHOR, handoffFields(fields));
    await apply(first);
    await toParent('In progress');
    const [child] = await childCode();
    const before = await item(child);
    const replayed = await rows(first.sql);
    expect(replayed.find((row) => row.code === PARENT).state).toBe('In progress');
    expect(await item(child)).toEqual(before);
    await find();
    expect((await plan('claim', ONE)).reasons).toEqual(['writer-active']);
  });

  it.each([
    ['ran out', (child) => expireLease(child)],
    [
      'was put back',
      (child) => db.query("select * from transition_work_item_fenced($1, $2, 'Proposed', 2)", [child, TWO]),
    ],
  ])('does not recover over a reviewer record when a later claim %s', async (_, end) => {
    const child = await reviewerHolds();
    await find(TWO, 'PEMSG-2: preview lost on resize');
    await apply(await plan('claim', TWO));
    await end(child);
    const refusal = await plan('handoff', AUTHOR, handoffFields({ recovery: 'two silent' }));
    expect(refusal.reasons).toEqual(['claim-first']);
    expect(await custodyLines(child)).toBe(2);
  });

  it('records no new scope from Review while the PR has a writer or an unrecorded head', async () => {
    const first = remoteHead();
    const child = await handOff();
    await find();
    const next = () => plan('handoff', AUTHOR, handoffFields({ scopeId: 'next', recovery: 'second scope' }));
    const stale = await next();
    expect(stale.status).toBe('planned');
    await apply(await plan('claim', ONE));
    expect((await next()).reasons).toEqual(['writer-active']);
    // Planned before the reviewer claimed, so only the statement itself can see it.
    await rows(stale.sql);
    expect(await childCode()).toEqual([child]);

    sync('one');
    commit('one', 'brush.txt', 'pushed, never released');
    push('one');
    await expireLease(child);
    expect(observe({}, first).headSha).not.toBe(first);
    expect((await next()).reasons).toEqual(['claim-first']);
    await rows(stale.sql);
    expect(await childCode()).toEqual([child]);
  });

  it('records no new scope from Review while the parent of another scope is held', async () => {
    await authorHolds(OTHER);
    await apply(await plan('handoff', AUTHOR, handoffFields(), { parent: OTHER }));
    const next = () => plan('handoff', AUTHOR, handoffFields({ scopeId: 'next', recovery: 'second scope' }));
    await toParent('Review');
    const stale = await next();
    expect(stale.status).toBe('planned');
    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [OTHER, AUTHOR]);
    expect((await next()).reasons).toEqual(['writer-active']);
    await rows(stale.sql);
    expect((await childCode()).length).toBe(1);
  });
});

describe('scopes of one PR share its branch', () => {
  it('is not ready while another scope has a finding, no review, a hold, a writer or unfinished work', async () => {
    await handOff();
    await handOffSecondScope();
    await passOn(onB, THREE);
    expect((await onB('ready', THREE)).reasons).toEqual(['review-missing']);
    await find();
    expect((await onB('ready', THREE)).reasons).toEqual(['unresolved-finding']);

    await passOn(plan, ONE);
    await apply(await plan('ready', ONE, { hold: 'scope a waits for the root' }));
    expect((await onB('ready', THREE)).reasons).toEqual(['intentionally-unready']);
    // Only the scope that holds lifts it, and then both scopes are ready together.
    await apply(await plan('ready', ONE));
    // The lift was its own step: nothing was marked ready yet.
    const marked = await onB('ready', ONE);
    expect(marked.toggle).toBe('gh pr ready 7 -R Bohdanus/ph');
    await apply(marked);
    expect((await onB('ready', THREE)).reasons).toEqual(['another-custodian']);

    await find(ONE, 'PEMSG-9: found after all');
    await apply(await plan('claim', THREE));
    expect((await onB('ready', THREE)).reasons).toEqual(['writer-active']);
  });

  for (const [label, holderOfB] of [
    ['one holder', ONE],
    ['two holders', TWO],
  ]) {
    it(`lifts the holds of both scopes at one head with ${label}, and only then is ready`, async () => {
      await handOff();
      await handOffSecondScope();
      await passOn(plan, THREE);
      await passOn(onB, THREE);
      await apply(await plan('ready', ONE, { hold: 'waiting on a prerequisite' }));
      await apply(await onB('ready', holderOfB, { hold: 'waiting on a prerequisite' }));
      if (holderOfB !== ONE) expect((await onB('ready', ONE)).reasons).toEqual(['intentionally-unready']);

      const lift = await plan('ready', ONE);
      expect(lift.toggle).toBeUndefined();
      expect((await apply(lift))[0].line).toBe(lift.expect.line);
      // Lifting is not readiness, which still sees the other scope's hold.
      expect((await plan('ready', ONE)).reasons).toEqual(['intentionally-unready']);

      const other = await onB('ready', holderOfB);
      expect(other.toggle).toBeUndefined();
      await apply(other);
      // Neither lift made anyone the custodian.
      const marked = await plan('ready', THREE);
      expect(marked.toggle).toBe('gh pr ready 7 -R Bohdanus/ph');
      expect((await apply(marked))[0].line).toBe(marked.expect.line);
    });
  }

  it('is not ready while another scope was handed off unfinished', async () => {
    await handOff({ readiness: 'incomplete' });
    await handOffSecondScope();
    await passOn(plan, ONE);
    await passOn(onB, ONE);
    expect((await onB('ready', ONE)).reasons).toEqual(['intentionally-unready']);
  });

  it('refuses a fixer approving their own commit through another scope', async () => {
    const first = remoteHead();
    await handOff();
    await find();
    await apply(await plan('claim', ONE));
    sync('one');
    commit('one', 'brush.txt', 'fixed');
    push('one');
    await apply(await plan('release', ONE, releaseFields(first)));
    await handOffSecondScope();
    for (const planner of [plan, onB]) {
      expect((await planner('review', ONE, { verdict: 'pass', receipt: 'mine' })).reasons).toEqual(['self-review']);
    }
    expect((await onB('review', AUTHOR, { verdict: 'pass', receipt: 'mine' })).reasons).toEqual(['self-review']);
  });

  it('judges every scope at the newest head any of them was handed', async () => {
    const first = remoteHead();
    await handOff();
    sync('two');
    commit('two', 'other.ts', 'second scope');
    push('two');
    await handOffSecondScope({ observed: observe({}, first) });
    // Scope a was not handed off again, and is reviewed, claimed and released at the head the PR has now.
    await find();
    const claimed = await apply(await plan('claim', THREE));
    expect(claimed[0]).toMatchObject({ state: 'In progress', owner_agent_id: THREE });
    expect((await plan('push', THREE, { attempt: 1 })).status).toBe('clear');
    await apply(await plan('release', THREE, releaseFields(first, { pushedSha: undefined })));
    const scopeA = (await cards()).filter((row) => !row.body.includes(OTHER + '/b'));
    expect(custodyEvidence(scopeA)[0].handoff).toMatchObject({
      headSha: remoteHead(),
      writer: 'released',
      deltaAuthors: [AUTHOR],
    });
  });
});

describe('review findings of the first candidate', () => {
  const ready = async () => {
    await handOff();
    await passOn(plan, ONE);
  };

  it('does not write readiness over a verdict recorded since the plan', async () => {
    await ready();
    const stale = await plan('ready', TWO);
    await find(THREE, 'PEMSG-5: real defect');
    expect(await apply(stale)).toEqual([]);
    expect((await plan('ready', TWO)).reasons).toEqual(['unresolved-finding']);
  });

  it('gives the custodian the line again on the retry, and not once anything changed', async () => {
    await ready();
    const first = await plan('ready', ONE);
    await apply(first);
    // The same request after a lost reply writes nothing twice and still answers.
    expect((await rows(first.sql))[0].line).toBe(first.expect.line);
    const retry = await plan('ready', ONE);
    expect((await apply(retry))[0].line).toBe(retry.expect.line);
    await find(THREE, 'PEMSG-6: late finding');
    expect((await rows(retry.sql))[0].line).toBeNull();
    expect((await rows(first.sql))[0].line).toBeNull();
  });

  it('is not ready while a parent has a writer again', async () => {
    await ready();
    const stale = await plan('ready', ONE);
    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [PARENT, AUTHOR]);
    expect((await plan('ready', ONE)).reasons).toEqual(['writer-active']);
    expect(await apply(stale)).toEqual([]);
  });

  it('does not let a repeated handoff from Review clear an expired claim without a recovery reason', async () => {
    const child = await handOff();
    await find();
    await apply(await plan('claim', ONE));
    await expireLease(child);
    expect((await plan('handoff', AUTHOR, handoffFields())).reasons).toEqual(['custody-unknown']);
    expect((await plan('claim', TWO)).reasons).toEqual(['custody-unknown']);
    await apply(await plan('handoff', AUTHOR, handoffFields({ recovery: 'one silent; nothing pushed' })));
    expect(custodyEvidence(await cards())[0].handoff.writer).toBe('released');
  });

  it('lets each reviewer withdraw their own finding', async () => {
    await handOff();
    await find(ONE, 'PEMSG-1');
    await find(TWO, 'PEMSG-2');
    await passOn(plan, ONE);
    expect((await plan('ready', THREE)).reasons).toEqual(['unresolved-finding']);
    await passOn(plan, TWO);
    expect((await plan('claim', THREE)).reasons).toEqual(['no-confirmed-finding']);
    expect(custodyEvidence(await cards())[0].review).toMatchObject({ verdict: 'pass', reviewer: TWO });
    expect((await plan('ready', THREE)).toggle).toBeDefined();
  });

  it('lets the holder who lost the lease after a push recover it, and nobody else', async () => {
    const first = remoteHead();
    const child = await handOff();
    await find();
    await apply(await plan('claim', ONE));
    sync('one');
    const mine = commit('one', 'brush.txt', 'repair');
    push('one');
    // A holder may push again under the same claim by naming its earlier push.
    expect((await plan('push', ONE, { attempt: 1, pushedSha: mine })).status).toBe('clear');
    await expireLease(child);

    const moved = { observed: observe({}, first), recovery: 'lease ran out during tests', pushedSha: mine };
    expect((await plan('release', ONE, releaseFields(first))).reasons).toEqual(['not-the-writer']);
    // The branch does not say who pushed, so nobody else can take a head past the claimed one.
    expect((await plan('claim', TWO, moved)).reasons).toContain('head-moved');
    for (const unproved of [
      { pushedSha: undefined },
      { pushedSha: 'a'.repeat(40) },
      { observed: observe({ fastForward: false }) },
      { recovery: undefined },
    ]) {
      expect((await plan('claim', ONE, { ...moved, ...unproved })).reasons).toContain('head-moved');
    }
    const again = await apply(await plan('claim', ONE, moved));
    expect(again[0]).toMatchObject({ state: 'In progress', owner_agent_id: ONE, attempt: 2 });
    await apply(await plan('release', ONE, releaseFields(first, { attempt: 2 })));
    expect(custodyEvidence(await cards())[0].handoff).toMatchObject({ headSha: mine, deltaAuthors: [AUTHOR, ONE] });
    expect((await plan('review', ONE, { verdict: 'pass', receipt: 'mine' })).reasons).toEqual(['self-review']);
  });

  it('is not stopped by a record line quoted or damaged on a card of another PR', async () => {
    const quoted = 'PR-Intake-Custody: {...}  a writer gave this exact head and tree back';
    await db.query('update work_items set body = body || $1 where code = $2', [
      '\nPR-Intake-Key: bohdanus/ph#8:' + OTHER + '\n' + quoted,
      OTHER,
    ]);
    await authorHolds(OTHER, TWO);
    const child = await handOff();
    await find();
    const claimed = await apply(await plan('claim', ONE));
    expect(claimed[0]).toMatchObject({ state: 'In progress', owner_agent_id: ONE });
    expect(custodyEvidence(await cards()).map((row) => row.number)).toEqual([7]);
    // On this PR's own card it fails closed.
    await db.query('update work_items set body = body || $1 where code = $2', ['\n' + quoted, child]);
    expect((await plan('push', ONE, { attempt: 1 })).reasons).toEqual(['record-unreadable']);
    expect(custodyEvidence(await cards())).toEqual([]);
  });

  it('has a way past a finished intake card: its holder reopens it, or the scope takes a new id', async () => {
    await db.query("insert into work_items(title, body) values ('[PR7-INTAKE] Review', $1)", [
      'PR-Intake-Key: bohdanus/ph#7:' + PARENT,
    ]);
    const [ticket] = await childCode();
    await authorHolds(ticket, ONE);
    await db.query("select * from transition_work_item_fenced($1, $2, 'Review', 1)", [ticket, ONE]);
    const refusal = await plan('handoff', AUTHOR, handoffFields());
    expect(refusal.reasons).toEqual(['record-closed']);
    expect(refusal.hint).toContain('new scopeId');

    // A new scope id is a new key, and the finished card does not hold up its readiness.
    await apply(await plan('handoff', AUTHOR, handoffFields({ scopeId: 'next' })));
    await passOn((op, agent, fields) => plan(op, agent, { scopeId: 'next', ...fields }), ONE);
    expect((await plan('ready', TWO, { scopeId: 'next' })).toggle).toBeDefined();

    // Or the finished card's holder gives it back by two legal transitions.
    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [ticket, ONE]);
    await db.query("select * from transition_work_item_fenced($1, $2, 'Proposed', 1)", [ticket, ONE]);
    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [PARENT, AUTHOR]);
    await apply(await plan('handoff', AUTHOR, handoffFields()));
    expect((await item(ticket)).body).toContain('PR-Intake-Custody: ');
  });
});

describe('readiness of a reviewed draft', () => {
  const T0 = Date.parse('2027-01-02T10:00:00Z');

  it('is marked by one custodian, reconciles a lost reply and passes on after an hour of silence', async () => {
    await handOff();
    expect((await plan('ready', ONE)).reasons).toEqual(['review-missing']);
    await apply(await plan('review', ONE, { verdict: 'pass', receipt: 'PEMSG-1' }));

    const first = await plan('ready', ONE, {}, { now: T0 });
    const competing = await plan('ready', TWO, {}, { now: T0 });
    expect(first.toggle).toBe('gh pr ready 7 -R Bohdanus/ph');
    const [mine] = await apply(first);
    expect(mine.line).toBe(first.expect.line);
    // The competing write does not land, and an empty readback tells the second worker not to toggle.
    expect(await apply(competing)).toEqual([]);
    expect((await plan('ready', TWO, {}, { now: T0 + 59 * MINUTE })).reasons).toEqual(['another-custodian']);
    // Interrupted before the toggle: the same custodian gets it again without a second record.
    const retry = await plan('ready', ONE, {}, { now: T0 + MINUTE });
    expect(retry.toggle).toBe(first.toggle);
    expect((await apply(retry))[0].line).toBe(retry.expect.line);
    expect((await plan('ready', TWO, {}, { now: T0 + 61 * MINUTE })).toggle).toBe(first.toggle);
    // The toggle landed and the reply was lost: nothing to toggle or review again.
    const landed = await plan('ready', THREE, { observed: observe({ isDraft: false }) }, { now: T0 });
    expect(landed).toMatchObject({ status: 'done' });
    expect(landed.toggle).toBeUndefined();
  });

  it('refuses a held, incomplete or changed candidate', async () => {
    await handOff({ readiness: 'incomplete' });
    await apply(await plan('review', ONE, { verdict: 'pass', receipt: 'PEMSG-1' }));
    expect((await plan('ready', ONE)).reasons).toEqual(['intentionally-unready']);

    await db.query("select * from transition_work_item_fenced($1, $2, 'In progress', 1)", [PARENT, AUTHOR]);
    await apply(await plan('handoff', AUTHOR, handoffFields()));
    await apply(await plan('ready', TWO, { hold: 'root is rebasing on it' }));
    expect((await plan('ready', ONE)).reasons).toEqual(['intentionally-unready']);
    sync('author');
    commit('author', 'brush.txt', 'changed after review');
    push('author');
    expect((await plan('ready', ONE)).reasons).toEqual(['head-moved', 'tree-differs']);
  });
});

describe('the command line', () => {
  const output = () => {
    const out = [];
    const write = (chunk) => out.push(chunk);
    return { out, stdout: { write }, stderr: { write } };
  };

  it('prints the card query and a plan, and exits by outcome', async () => {
    const query = output();
    expect(run(['--custody-cards-sql', '7', PARENT], query)).toBe(0);
    expect(query.out.join('')).toContain('PR-Intake-Key: bohdanus/ph#7:');
    const input = JSON.stringify({ op: 'claim', number: 7, parentCode: PARENT, cards: await cards() });
    const refused = output();
    expect(run(['--custody', ONE, 'in.json'], { ...refused, readInput: () => input })).toBe(3);
    expect(JSON.parse(refused.out.join('')).reasons).toEqual(['no-handoff-record']);
    const invalid = output();
    expect(run(['--custody', 'nobody', 'in.json'], { ...invalid, readInput: () => input })).toBe(2);
    expect(invalid.out.join('')).toContain('Invalid agent id.');
  });
});
