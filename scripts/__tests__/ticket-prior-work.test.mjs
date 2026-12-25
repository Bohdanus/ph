import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/ticket-prior-work.mjs');
vi.setConfig({ testTimeout: 60_000 });
vi.setConfig({ hookTimeout: 60_000 });

const root = mkdtempSync(join(tmpdir(), 'prior-work-test-'));
const origin = join(root, 'origin.git');
const author = join(root, 'author');
const caller = join(root, 'caller');
// Never used by another test, so a first write by the script cannot hide behind an earlier one.
const untouched = join(root, 'untouched');
const scratch = join(root, 'script-tmp');
const UNKNOWN = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: root,
  TMPDIR: scratch,
  TEMP: scratch,
  TMP: scratch,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'prior author',
  GIT_AUTHOR_EMAIL: 'prior@example.invalid',
  GIT_COMMITTER_NAME: 'prior author',
  GIT_COMMITTER_EMAIL: 'prior@example.invalid',
};
const ids = {};

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

function commit(cwd, file, message) {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function run(args, { cwd = caller, extra = {} } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  return r.stdout;
}

/** Every file below a directory with its content hash and modification time. */
function snapshot(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
      return `${path} ${hash} ${statSync(path).mtimeMs}`;
    })
    .sort();
}

/** The part of the report belonging to one numbered section. */
const section = (text, n) => text.split(/^(?=\d\. )/m).find((part) => part.startsWith(`${n}. `));

beforeAll(() => {
  mkdirSync(scratch);
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, author);
  git(author, 'checkout', '-b', 'main');
  commit(author, 'base.txt', 'initial');
  git(author, 'push', 'origin', 'main');
  // Cloned before the task branches exist, so their objects are not in the caller's store.
  git(root, 'clone', origin, caller);
  git(root, 'clone', origin, untouched);

  git(author, 'checkout', '-b', 'task/pework-12-open', 'main');
  ids.open = commit(author, 'open.txt', 'unlanded attempt');
  git(author, 'checkout', '-b', 'task/pework-12-landed', 'main');
  ids.landed = commit(author, 'landed.txt', 'landed by rebase');
  git(author, 'checkout', '-b', 'task/pework-120-other', 'main');
  commit(author, 'other.txt', 'other ticket');
  git(author, 'checkout', 'main');
  ids.named = commit(author, 'named.txt', 'fix: the thing (PEWORK-12)');
  commit(author, 'longer.txt', 'fix: unrelated (PEWORK-120)');
  git(author, 'cherry-pick', ids.landed);
  git(author, 'push', 'origin', 'main', 'task/pework-12-open', 'task/pework-12-landed', 'task/pework-120-other');

  git(caller, 'checkout', '-b', 'task/batch-a');
  ids.batch = commit(caller, 'batch.txt', 'batched change for PEWORK-12');
  git(caller, 'checkout', '-b', 'task/pework-12-unpushed', 'main');
  ids.unpushed = commit(caller, 'unpushed.txt', 'never pushed');
  git(caller, 'checkout', 'main');
  git(caller, 'worktree', 'add', '--detach', join(root, 'pework-12-detached'), 'main');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('ticket-prior-work', () => {
  it('reports remote branches with their patch status against main', () => {
    const text = run(['PEWORK-12']);
    const remote = section(text, 1);
    expect(remote).toMatch(
      new RegExp(`task/pework-12-open\\n +tip ${ids.open.slice(0, 9)} +\\d{4}-\\d\\d-\\d\\d +prior author`)
    );
    expect(remote).toMatch(/task\/pework-12-open\n.*\n +NOT on main: 1 of 1 commit\(s\) missing/);
    expect(remote).toMatch(/task\/pework-12-landed\n.*\n +on main by patch identity: all 1 commit\(s\), 0 missing/);
    expect(text).toMatch(/RESULT: prior work found for PEWORK-12\. Read it before starting\.\n$/);
  });

  it('does not confuse a code with a longer one that starts the same way', () => {
    const text = run(['PEWORK-12']);
    expect(text).not.toContain('pework-120');
    expect(section(text, 2)).toContain('fix: the thing (PEWORK-12)');
    expect(section(text, 2)).not.toContain('PEWORK-120');
    const longer = run(['PEWORK-120']);
    expect(longer).toContain('task/pework-120-other');
    expect(longer).not.toContain('task/pework-12-open');
  });

  it('lists unpushed branches, batch commits and worktrees of this clone', () => {
    const local = section(run(['PEWORK-12']), 3);
    expect(local).toMatch(/branch task\/pework-12-unpushed\n.*never pushed\n +NOT on main: 1 of 1/);
    expect(local).toMatch(/batched change for PEWORK-12\n +on task\/batch-a\n/);
    expect(local).toMatch(/worktree .*pework-12-detached \(detached\)/);
  });

  it('separates work landed only on the local main, and does not count an empty worktree of its own', () => {
    const fresh = join(root, 'pework-77-fresh');
    git(caller, 'worktree', 'add', '-b', 'task/pework-77-fresh', fresh, 'main');
    const empty = run(['PEWORK-77'], { cwd: fresh });
    expect(section(empty, 3)).toContain('[THIS worktree ');
    expect(empty).toMatch(/RESULT: no prior work seen for PEWORK-77\./);

    const before = git(caller, 'rev-parse', 'main');
    const tip = commit(fresh, 'fresh.txt', 'landed here only');
    git(caller, 'merge', '--ff-only', tip);
    try {
      expect(section(run(['PEWORK-77']), 3)).toContain('all are on the local main here, not yet published');
    } finally {
      git(caller, 'reset', '--hard', before);
      git(caller, 'worktree', 'remove', fresh);
      git(caller, 'branch', '-D', 'task/pework-77-fresh');
    }
  });

  it('says there is no branch only after looking', () => {
    const text = run(['PEWORK-99']);
    expect(section(text, 1)).toContain('origin: no matching branch');
    expect(section(text, 2)).toContain('none');
    expect(text).toMatch(/RESULT: no prior work seen for PEWORK-99\.\n$/);
  });

  it('reports an unreachable remote as not visible rather than empty', () => {
    git(caller, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    try {
      const text = run(['PEWORK-99']);
      expect(section(text, 1)).toMatch(/origin: not visible \(.+\)\. Its branches are UNKNOWN\./);
      expect(text).not.toContain('no matching branch');
      expect(text).toContain('MAY BE STALE');
      expect(text).toMatch(/RESULT: .*INCOMPLETE \(.*origin not visible.*absence is not proof\.\n$/);
    } finally {
      git(caller, 'remote', 'set-url', 'origin', origin);
    }
  });

  it('marks commit ids from a ticket text as reachable or not', () => {
    const file = join(root, 'ticket.txt');
    writeFileSync(
      file,
      `Earlier candidate ${UNKNOWN} and 179c99e5. Landed ${ids.named.slice(0, 8)}, open ${ids.open},\n` +
        `local ${ids.unpushed.slice(0, 9)}, branch task/x-20261222, chat e7bbf65e-0584-4491-976f-5ff155fff1a2.\n`
    );
    const part = section(run(['PEWORK-12', '--ticket-file', file]), 4);
    expect(part).toContain(`${UNKNOWN}: NOT reachable from this host`);
    expect(part).toContain('179c99e5: NOT reachable from this host');
    expect(part).toContain(`${ids.named.slice(0, 8)}: reachable, on main`);
    expect(part).toContain(`${ids.open}: reachable, not on main, only on a remote`);
    expect(part).toContain(`${ids.unpushed.slice(0, 9)}: reachable, not on main, on task/pework-12-unpushed`);
    expect(part).not.toContain('20261222');
    expect(part).not.toContain('e7bbf65e');
    expect(part).not.toContain('5ff155fff1a2');
    // A run for another ticket does not fetch that branch, but still says where the commit is the tip.
    const other = section(run(['PEWORK-99', '--ticket-file', file]), 4);
    expect(other).toContain(`${ids.open}: NOT reachable from this host`);
    expect(other).toContain('it is the tip of origin/task/pework-12-open, not fetched');
  });

  it('says so when the ticket file cannot be read', () => {
    const text = run(['PEWORK-99', '--ticket-file', join(root, 'absent.txt')]);
    expect(section(text, 4)).toContain('not checked: could not read the ticket file');
    expect(text).toContain('INCOMPLETE');
  });

  it('leaves the caller, its object store and the remote untouched and removes its temporary repository', () => {
    const before = [snapshot(untouched), snapshot(origin)];
    expect(run(['PEWORK-12'], { cwd: untouched })).toContain('task/pework-12-open');
    expect([snapshot(untouched), snapshot(origin)]).toEqual(before);
    expect(readdirSync(scratch)).toEqual([]);
    expect(() => git(untouched, 'cat-file', '-e', ids.open)).toThrow();
  });

  it('ignores inherited variables that would point git at another object store', () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    const text = run(['PEWORK-12'], { extra: { GIT_OBJECT_DIRECTORY: elsewhere, GIT_DIR: join(root, 'nowhere') } });
    expect(text).toContain('task/pework-12-open');
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it.each([['PEWORK-012'], ['PEWORK-'], ['pework-1;id'], ['--upload-pack=x'], ['PEWORK-1 PEWORK-2']])(
    'refuses the ticket code %s without claiming anything',
    (input) => {
      const text = run(input.split(' '));
      expect(text).toMatch(/^NOT CHECKED: .*This says nothing about prior work\./);
      expect(text).not.toContain('RESULT');
    }
  );

  it('does not claim anything outside a repository', () => {
    const text = run(['PEWORK-12'], { cwd: scratch, extra: { GIT_CEILING_DIRECTORIES: root } });
    expect(text).toMatch(/^NOT CHECKED: not a readable git repository/);
  });
});
