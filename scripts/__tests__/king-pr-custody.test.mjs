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
    expect((await plan('review', THREE, { verdict: 'pass', receipt: 'looks fine' })).reasons).toEqual([
      'unresolved-finding',
    ]);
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
    await expect(db.exec(ready.sql)).rejects.toThrow(/fenced/);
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
    expect((await plan('ready', ONE, moved)).reasons).toEqual(['review-missing']);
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
    await apply(await plan('handoff', AUTHOR, handoffFields({ observed: observe({}, first) })));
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

    const line = 'PR-Intake-Custody: ' + JSON.stringify({ paths: ['src/brush.ts'] });
    await db.query('update work_items set body = body || $1 where code = $2', ['\n' + line, OTHER]);
    await authorHolds(OTHER, TWO);
    expect((await plan('claim', ONE)).reasons).toEqual(['overlapping-writer']);
    expect((await rows(stale.sql))[0]).toMatchObject({ state: 'Proposed', attempt: 0 });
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
    // The competing write does not land, so its readback tells the second worker not to toggle.
    const [seen] = await apply(competing);
    expect(seen.line).toBe(first.expect.line);
    expect((await plan('ready', TWO, {}, { now: T0 + 59 * MINUTE })).reasons).toEqual(['another-custodian']);
    // Interrupted before the toggle: the same custodian gets it again without a second record.
    const retry = await plan('ready', ONE, {}, { now: T0 + MINUTE });
    expect(retry.toggle).toBe(first.toggle);
    expect((await apply(retry))[0].custody).toContain('"head"');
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
