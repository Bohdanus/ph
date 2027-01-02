import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from '../ticket-prior-work.mjs';

const SCRIPT = resolve('scripts/ticket-prior-work.mjs');
vi.setConfig({ testTimeout: 60_000 });
vi.setConfig({ hookTimeout: 60_000 });

const root = mkdtempSync(join(tmpdir(), 'prior-work-test-'));
const origin = join(root, 'origin.git');
const author = join(root, 'author');
const caller = join(root, 'caller');
// Never used by another test, so a first write by the script cannot hide behind an earlier one.
const untouched = join(root, 'untouched');
const partial = join(root, 'partial');
const scratch = join(root, 'script-tmp');
const UNKNOWN = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: root,
  TMPDIR: scratch,
  TEMP: scratch,
  TMP: scratch,
  // A file that does not exist: Git for Windows cannot read the null device as a config file.
  GIT_CONFIG_GLOBAL: join(root, 'no-gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'prior author',
  GIT_AUTHOR_EMAIL: 'prior@example.invalid',
  GIT_COMMITTER_NAME: 'prior author',
  GIT_COMMITTER_EMAIL: 'prior@example.invalid',
};
const ids = {};
const spawnChild = (...args) => spawnSync(...args);
const writeTicketText = (path, text) => writeFileSync(path, text);
const cleanupFixture = (path) => rmSync(path, { recursive: true, force: true });

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

function commit(cwd, file, message) {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function run(args, { cwd = caller, extra = {} } = {}) {
  const r = spawnChild(process.execPath, [SCRIPT, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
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

const objectFile = (gitDir, oid) => join(gitDir, 'objects', oid.slice(0, 2), oid.slice(2));

/** Commits one file on a new branch of the author clone and publishes it. */
function publish(branch, message) {
  git(author, 'checkout', '-b', branch, 'main');
  const oid = commit(author, `${branch.replace(/\W/g, '_')}.txt`, message);
  git(author, 'push', 'origin', branch);
  git(author, 'checkout', 'main');
  return oid;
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
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  git(root, 'clone', '--filter=blob:none', pathToFileURL(origin).href, partial);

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

  for (const branch of ['task/salvage-pework-55-x', 'recovery/pework-55-x', 'task/pework_55-x', 'task/pework-55b']) {
    publish(branch, 'no code in this message');
  }
  ids.otherName = publish('task/pework-batch-a', 'batched: PEWORK-55');
  publish('task/PEWORK-33-upper', 'upper case name');

  // Tracked here, then deleted or moved on the server.
  publish('task/pework-66-gone', 'gone from the server');
  publish('task/unrelated-name', 'deleted work for PEWORK-66');
  publish('task/pework-66-moved', 'first tip');
  for (const branch of ['task/pework-66-gone', 'task/unrelated-name', 'task/pework-66-moved']) {
    git(caller, 'fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`);
  }
  git(author, 'push', 'origin', '--delete', 'task/pework-66-gone', 'task/unrelated-name');
  git(author, 'checkout', 'task/pework-66-moved');
  commit(author, 'moved.txt', 'second tip');
  git(author, 'push', 'origin', 'task/pework-66-moved');
  git(author, 'checkout', 'main');

  // Names differing only by case can live together in packed refs, even on a case-insensitive disk.
  const upper = publish('case/one', 'landed twin');
  const lower = publish('case/two', 'open twin');
  // -x keeps the copy a different commit even when it lands on the same parent in the same second.
  git(author, 'cherry-pick', '-x', upper);
  git(author, 'push', 'origin', 'main');
  git(origin, 'update-ref', 'refs/heads/task/pework-44-A', upper);
  git(origin, 'pack-refs', '--all');
  git(origin, 'update-ref', 'refs/heads/task/pework-44-a', lower);
  git(origin, 'pack-refs', '--all');
  git(origin, 'update-ref', '-d', 'refs/heads/case/one');
  git(origin, 'update-ref', '-d', 'refs/heads/case/two');
});

afterAll(() => cleanupFixture(root));

describe('ticket-prior-work', () => {
  it('reports remote branches with their patch status against main', () => {
    const text = run(['PEWORK-12']);
    const remote = section(text, 1);
    expect(remote).toMatch(
      new RegExp(`task/pework-12-open\\n +tip ${ids.open.slice(0, 9)} +\\d{4}-\\d\\d-\\d\\d +prior author`)
    );
    expect(remote).toMatch(/task\/pework-12-open\n.*\n +no matching patch identity on main: 1 of 1 commit\(s\)/);
    expect(remote).toMatch(/task\/pework-12-landed\n.*\n +on main by patch identity: all 1 commit\(s\)/);
    expect(text).toMatch(
      /RESULT: prior work found for PEWORK-12\. Read it before starting\. Ticket text not checked \(no --ticket-file\)\.\n$/
    );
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
    expect(local).toMatch(
      /branch task\/pework-12-unpushed\n.*never pushed\n +no matching patch identity on main: 1 of 1/
    );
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
      expect(section(run(['PEWORK-77']), 3)).toContain('on local main, not published yet');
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
    expect(text).toMatch(
      /RESULT: no prior work seen for PEWORK-99\. Ticket text not checked \(no --ticket-file\)\.\n$/
    );
  });

  it('mentions unchecked ticket text only when no ticket file was given', () => {
    const file = join(root, 'no-candidate-ticket.txt');
    writeTicketText(file, 'no commit id here\n');
    const text = run(['PEWORK-99', '--ticket-file', file]);
    expect(text).toMatch(/RESULT: no prior work seen for PEWORK-99\.\n$/);
  });

  it('finds the short and hyphenated spellings of a code, and not look-alikes', () => {
    for (const branch of ['task/pe-work-93-a', 'codex/pe93-b', 'task/rope93-c', 'task/pe930-d']) {
      publish(branch, 'no code in this message');
    }
    publish('task/unrelated-name-93', 'qualify the thing (PE93)');

    const text = run(['PEWORK-93']);
    const remote = section(text, 1);
    expect(remote).toContain('task/pe-work-93-a');
    expect(remote).toContain('codex/pe93-b');
    expect(remote).not.toContain('rope93');
    expect(remote).not.toContain('pe930');
    expect(text).toContain('qualify the thing (PE93)');
    expect(text).toContain('RESULT: prior work found for PEWORK-93.');
  });

  it('does not call a branch with uncompared merge commits landed', () => {
    git(author, 'checkout', '-b', 'task/pework-91-merged', 'main');
    const first = commit(author, 'first91.txt', 'first half');
    git(author, 'checkout', '-b', 'side-91', 'main');
    const second = commit(author, 'second91.txt', 'second half');
    git(author, 'checkout', 'task/pework-91-merged');
    git(author, 'merge', '--no-ff', '--no-edit', 'side-91');
    git(author, 'checkout', 'main');
    git(author, 'cherry-pick', '-x', first, second);
    git(author, 'push', 'origin', 'main', 'task/pework-91-merged');

    const remote = section(run(['PEWORK-91']), 1);
    expect(remote).toContain('not checked: 1 merge commit(s) were not compared; the other 2 match main');
    expect(remote).not.toContain('on main by patch identity');
  });

  it('lists again when a branch is deleted between the listing and the fetch', () => {
    publish('doomed/one', 'soon deleted');
    let fetches = 0;
    const deleteBeforeFetch = (command, args, options) => {
      if (command === 'git' && args.includes('fetch') && args.includes(origin)) {
        if (fetches++ === 0) git(origin, 'update-ref', '-d', 'refs/heads/doomed/one');
      }
      return spawnChild(command, args, options);
    };
    const text = inspect({ cwd: caller, number: '12', environment: env, spawn: deleteBeforeFetch });
    expect(fetches).toBe(2);
    expect(section(text, 1)).toMatch(/task\/pework-12-open\n.*\n +no matching patch identity on main/);
    expect(text).not.toContain('commits not fetched');
  });

  it('does not repeat a fetch that failed while the branches stayed the same', () => {
    let fetches = 0;
    const failFetch = (command, args, options) => {
      if (command === 'git' && args.includes('fetch') && args.includes(origin)) {
        fetches += 1;
        return { status: 128, stdout: '', stderr: 'fatal: injected fetch failure' };
      }
      return spawnChild(command, args, options);
    };
    const text = inspect({ cwd: caller, number: '99', environment: env, spawn: failFetch });
    expect(fetches).toBe(1);
    expect(text).toContain('commits not fetched');
    expect(text).not.toContain('RESULT: no prior work seen for PEWORK-99.');
  });

  it('reports an unreachable remote as not visible rather than empty', () => {
    git(caller, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    try {
      const text = run(['PEWORK-99']);
      expect(section(text, 1)).toMatch(/origin: not visible \(.+\)\. Its branches are UNKNOWN\./);
      expect(text).not.toContain('no matching branch');
      expect(text).toContain('MAY BE STALE');
      expect(section(text, 3)).toContain('none among those visible');
      expect(text).toMatch(
        /RESULT: .*INCOMPLETE \(.*origin not visible.*absence is not proof\. Ticket text not checked \(no --ticket-file\)\.\n$/
      );
      expect(text).toContain('RESULT: prior-work status unknown for PEWORK-99.');
      expect(text).not.toContain('RESULT: no prior work seen for PEWORK-99.');
    } finally {
      git(caller, 'remote', 'set-url', 'origin', origin);
    }
  });

  it('marks commit ids from a ticket text as reachable or not', () => {
    const file = join(root, 'ticket.txt');
    writeTicketText(
      file,
      `Earlier candidate ${UNKNOWN} and 179c99e5. Landed ${ids.named.slice(0, 8)}, open ${ids.open},\n` +
        `local ${ids.unpushed.slice(0, 9)}, branch task/x-20261222, chat e7bbf65e-0584-4491-976f-5ff155fff1a2.\n`
    );
    const part = section(run(['PEWORK-12', '--ticket-file', file]), 4);
    expect(part).toContain(`${UNKNOWN}: not present in the scanned clone or fetched branches`);
    expect(part).toMatch(/179c99e5: (not present in the scanned clone or fetched branches|ambiguous short id)/);
    expect(part).toContain(`${ids.named.slice(0, 8)}: reachable, on main`);
    expect(part).toContain(`${ids.open}: reachable, no matching patch identity on main`);
    expect(part).toContain(`only on a remote`);
    expect(part).toContain('origin/task/pework-12-open');
    expect(part).toContain(`${ids.unpushed.slice(0, 9)}: reachable, no matching patch identity on main`);
    expect(part).toContain('task/pework-12-unpushed');
    expect(part).not.toContain('20261222');
    expect(part).not.toContain('e7bbf65e');
    expect(part).not.toContain('5ff155fff1a2');
    expect(part).not.toContain('not checked');
    // Every server branch is fetched, so a run for another ticket finds it too.
    const other = section(run(['PEWORK-99', '--ticket-file', file]), 4);
    expect(other).toContain(`${ids.open}: reachable, no matching patch identity on main`);
    expect(other).toContain('equivalent squashed or rebased change is not ruled out');
    expect(other).toContain('origin/task/pework-12-open');
    expect(other).not.toContain('not checked');
  });

  it('treats a reachable ticket-listed candidate as prior work even under an unrelated branch name', () => {
    const file = join(root, 'unrelated-branch-ticket.txt');
    writeTicketText(file, `Earlier candidate ${ids.otherName}\n`);
    const text = run(['PEWORK-99', '--ticket-file', file]);
    expect(section(text, 4)).toContain(`${ids.otherName}: reachable, no matching patch identity on main`);
    expect(section(text, 4)).toContain('equivalent squashed or rebased change is not ruled out');
    expect(section(text, 4)).toContain('task/pework-batch-a');
    expect(text).toContain('RESULT: prior work found for PEWORK-99.');
    expect(text).not.toContain('RESULT: no prior work seen for PEWORK-99.');
    expect(text).not.toContain('INCOMPLETE');
  });

  it('does not call an absent ticket-listed candidate no prior work', () => {
    const file = join(root, 'missing-ticket-candidate.txt');
    writeTicketText(file, `${UNKNOWN}\n`);
    const text = run(['PEWORK-99', '--ticket-file', file]);
    expect(text).toContain(`${UNKNOWN}: not present in the scanned clone or fetched branches`);
    expect(text).toContain('RESULT: prior-work status unknown for PEWORK-99.');
    expect(text).toContain('explicit ticket commit not visible');
    expect(text).not.toContain('RESULT: no prior work seen for PEWORK-99.');
  });

  it('reports cat-file command failure and malformed output as incomplete, never as absence', () => {
    const file = join(root, 'cat-file-ticket-candidate.txt');
    writeTicketText(file, `${ids.open}\n`);
    const fault = (mode) => (command, args, options) => {
      if (command === 'git' && args.includes('cat-file') && args.includes('--batch-check')) {
        return mode === 'failure'
          ? { status: 128, stdout: '', stderr: 'fatal: injected object lookup failure' }
          : { status: 0, stdout: 'malformed-response\n', stderr: '' };
      }
      return spawnChild(command, args, options);
    };
    for (const [mode, expected] of [
      ['failure', 'cat-file failed'],
      ['malformed', 'malformed cat-file response'],
    ]) {
      const text = inspect({ cwd: caller, number: '99', ticketFile: file, environment: env, spawn: fault(mode) });
      expect(text).toContain(expected);
      expect(text).toContain('RESULT: prior-work status unknown for PEWORK-99.');
      expect(text).not.toContain('RESULT: no prior work seen for PEWORK-99.');
    }
  });

  it('distinguishes checked ancestry from merge-base and cherry failures', () => {
    const fail = (subcommand) => (command, args, options) => {
      if (command === 'git' && args.includes(subcommand)) {
        return { status: 128, stdout: '', stderr: `fatal: injected ${subcommand} failure` };
      }
      return spawnChild(command, args, options);
    };
    const ancestry = inspect({ cwd: caller, number: '12', environment: env, spawn: fail('merge-base') });
    expect(ancestry).toContain('not checked: published-main ancestry');
    expect(ancestry).toContain('RESULT: prior work found for PEWORK-12.');
    expect(ancestry).toContain('INCOMPLETE');
    expect(ancestry).not.toContain('no matching patch identity');

    const spawnFailure = (command, args, options) => {
      if (command === 'git' && args.includes('merge-base')) {
        return { status: 1, stdout: '', stderr: '', error: new Error('injected process spawn failure') };
      }
      return spawnChild(command, args, options);
    };
    const unavailable = inspect({ cwd: caller, number: '12', environment: env, spawn: spawnFailure });
    expect(unavailable).toContain('not checked: published-main ancestry');
    expect(unavailable).toContain('injected process spawn failure');
    expect(unavailable).toContain('INCOMPLETE');

    const patch = inspect({ cwd: caller, number: '12', environment: env, spawn: fail('cherry') });
    expect(patch).toContain('not checked: fatal: injected cherry failure');
    expect(patch).toContain('RESULT: prior work found for PEWORK-12.');
    expect(patch).toContain('INCOMPLETE');
  });

  it('does not call a listed merge commit landed by the patches beside it', () => {
    git(author, 'checkout', '-b', 'task/merge-candidate', 'main');
    git(author, 'checkout', '-b', 'side-merge', 'main');
    const side = commit(author, 'side-merge.txt', 'the side half');
    git(author, 'checkout', 'task/merge-candidate');
    git(author, 'merge', '--no-ff', '--no-commit', 'side-merge');
    const merged = commit(author, 'only-in-merge.txt', 'a merge with its own file');
    git(author, 'checkout', 'main');
    git(author, 'cherry-pick', '-x', side);
    git(author, 'push', 'origin', 'main', 'task/merge-candidate');
    const file = join(root, 'merge-ticket-candidate.txt');
    writeTicketText(file, `${merged}\n`);

    const text = inspect({ cwd: caller, number: '99', ticketFile: file, environment: env });
    expect(section(text, 4)).toContain('a merge commit, whose own changes are not compared');
    expect(section(text, 4)).not.toContain('on main by patch identity');
    expect(text).toContain('ticket merge commit not compared');
  });

  it('reads short and long ids, passes over words and numbers, and reads a UTF-16 ticket file', () => {
    const file = join(root, 'lengths-ticket-candidate.txt');
    const words = 'acceded to run 1234567';
    writeTicketText(file, `${words}: ${ids.otherName.slice(0, 7)} and ${ids.open.slice(0, 20)}\n`);
    const text = inspect({ cwd: caller, number: '99', ticketFile: file, environment: env });
    expect(section(text, 4)).toContain(`${ids.otherName.slice(0, 7)}: reachable`);
    expect(section(text, 4)).toContain(`${ids.open.slice(0, 20)}: reachable`);
    expect(section(text, 4)).not.toContain('acceded');
    expect(section(text, 4)).not.toContain('1234567:');
    expect(text).toContain('Not resolved as commits, and not counted: 1234567.');

    writeTicketText(file, Buffer.from(`\ufeffcandidate ${ids.otherName}\r\n`, 'utf16le'));
    expect(section(run(['PEWORK-99', '--ticket-file', file]), 4)).toContain(`${ids.otherName}: reachable`);
    writeTicketText(file, Buffer.from(`candidate ${ids.otherName}\n`, 'utf16le'));
    const unreadable = run(['PEWORK-99', '--ticket-file', file]);
    expect(unreadable).toContain('not checked: the ticket file is not readable text');
    expect(unreadable).not.toContain('RESULT: no prior work seen for PEWORK-99.');
  });

  it('neither claims nor denies prior work for a ticket that only names commits already on main', () => {
    const file = join(root, 'base-only-ticket.txt');
    writeTicketText(file, `Reviewed on ${ids.named}\n`);
    const text = run(['PEWORK-99', '--ticket-file', file]);
    expect(section(text, 4)).toContain(`${ids.named}: reachable, on main`);
    expect(text).toMatch(
      /RESULT: no unlanded work seen for PEWORK-99; the ticket names 1 commit\(s\) already on main, so check that none of them is this work\.\n$/
    );
  });

  it('stays unknown for a tag listed by the ticket, whose commit it does not follow', () => {
    git(caller, 'tag', '-a', 'candidate-tag', '-m', 'an earlier attempt', ids.unpushed);
    const tag = git(caller, 'rev-parse', 'candidate-tag');
    git(caller, 'tag', '-d', 'candidate-tag');
    const file = join(root, 'tag-ticket.txt');
    writeTicketText(file, `${tag}\n`);
    const text = run(['PEWORK-99', '--ticket-file', file]);
    expect(section(text, 4)).toContain(`${tag}: not a commit object (tag)`);
    expect(text).toContain('RESULT: prior-work status unknown for PEWORK-99.');
  });

  it('turns an on-main-only result into unknown when cleanup fails', () => {
    const file = join(root, 'base-cleanup-ticket.txt');
    writeTicketText(file, `${ids.named} 7654321\n`);
    let leftover;
    try {
      const text = inspect({
        cwd: caller,
        number: '99',
        ticketFile: file,
        environment: env,
        cleanup(path) {
          leftover = path;
          throw new Error('injected cleanup failure');
        },
      });
      expect(text).toContain('RESULT: prior-work status unknown for PEWORK-99.');
      expect(text).not.toContain('no unlanded work seen');
      expect(text).toContain('Not resolved as commits, and not counted: 7654321.');
    } finally {
      if (leftover) cleanupFixture(leftover);
    }
  });

  it('keeps partial branch-holder failure unknown instead of saying no branch', () => {
    const file = join(root, 'holder-ticket-candidate.txt');
    writeTicketText(file, `${ids.otherName}\n`);
    const spawn = (command, args, options) => {
      if (command === 'git' && args.includes('for-each-ref') && args.at(-1) === 'refs/prior') {
        return { status: 128, stdout: '', stderr: 'fatal: injected remote-holder lookup failure' };
      }
      return spawnChild(command, args, options);
    };
    // Only on the server, so this clone's own branches cannot be asked about it: that is not a failure.
    const whole = inspect({ cwd: caller, number: '99', ticketFile: file, environment: env });
    expect(section(whole, 4)).toContain('only on a remote; on origin/task/pework-batch-a');
    expect(whole).not.toContain('INCOMPLETE');

    const text = inspect({ cwd: caller, number: '99', ticketFile: file, environment: env, spawn });
    expect(text).toContain('branch-holder probes incomplete');
    expect(text).toContain('branch holders not fully checked');
    expect(text).not.toContain('on no checked local or fetched branch');
    expect(text).toContain('RESULT: prior work found for PEWORK-99.');
  });

  it('preserves the completed report when temporary cleanup fails', () => {
    let leftover;
    try {
      const text = inspect({
        cwd: caller,
        number: '999',
        environment: env,
        cleanup(path) {
          leftover = path;
          throw new Error('injected cleanup failure');
        },
      });
      expect(text).toContain('RESULT: prior-work status unknown for PEWORK-999.');
      expect(text).toContain('INCOMPLETE (temporary repository cleanup failed)');
      expect(text).toContain('Temporary repository cleanup failed; the report above is preserved.');
      expect(text).toContain(`Isolated path may remain and needs cleanup: ${leftover}`);
      expect(statSync(leftover).isDirectory()).toBe(true);
    } finally {
      if (leftover) cleanupFixture(leftover);
    }
  });

  it('finds unlanded work on a server branch under another name', () => {
    const text = run(['PEWORK-55']);
    for (const branch of ['task/salvage-pework-55-x', 'recovery/pework-55-x', 'task/pework_55-x', 'task/pework-55b']) {
      expect(section(text, 1)).toContain(`origin: ${branch}\n`);
    }
    expect(section(text, 3)).toContain('batched: PEWORK-55');
    expect(section(text, 3)).toMatch(/batched: PEWORK-55\n +on origin\/task\/pework-batch-a\n/);
    expect(text).toContain('RESULT: prior work found');
  });

  it('matches branch names whatever their case', () => {
    expect(section(run(['PEWORK-33']), 1)).toContain('origin: task/PEWORK-33-upper\n');
  });

  it('searches remote-tracking branches that the server no longer has or has moved', () => {
    const local = section(run(['PEWORK-66']), 3);
    expect(local).toMatch(/tracking origin\/task\/pework-66-gone \(no longer on the server\)\n/);
    expect(local).toMatch(/tracking origin\/task\/pework-66-moved \(the server now has a different tip\)\n/);
    expect(local).toMatch(/deleted work for PEWORK-66\n +on origin\/task\/unrelated-name\n/);
    git(caller, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    try {
      expect(section(run(['PEWORK-66']), 3)).toContain('origin/task/pework-66-gone (server not visible)');
    } finally {
      git(caller, 'remote', 'set-url', 'origin', origin);
    }
  });

  it('compares branches whose names differ only by case separately', () => {
    const remote = section(run(['PEWORK-44']), 1);
    expect(remote).toMatch(/task\/pework-44-A\n.*landed twin\n +on main by patch identity/);
    expect(remote).toMatch(/task\/pework-44-a\n.*open twin\n +no matching patch identity on main: 1 of 1/);
  });

  it('marks the result incomplete when history cannot be walked', () => {
    const cut = join(root, 'cut');
    git(root, 'init', '-b', 'main', cut);
    const first = commit(cut, 'a.txt', 'zero');
    commit(cut, 'b.txt', 'one');
    git(cut, 'checkout', '-b', 'task/pework-88-cut');
    const second = commit(cut, 'c.txt', 'two');
    commit(cut, 'd.txt', 'three for PEWORK-88');
    git(cut, 'checkout', 'main');
    for (const oid of [first, second]) rmSync(objectFile(join(cut, '.git'), oid), { force: true });
    const result = run(['PEWORK-88'], { cwd: cut }).trim().split('\n').at(-1);
    expect(result).toContain('commits on main not checked');
    expect(result).toContain('unlanded commits not checked');
    expect(result).toContain('patch status not checked');
  });

  it('marks the result incomplete when a remote lists branches but cannot send them', () => {
    const server = join(root, 'damaged.git');
    const source = join(root, 'damaged-source');
    const reader = join(root, 'damaged-reader');
    git(root, 'init', '--bare', '-b', 'main', server);
    git(root, 'init', '-b', 'main', source);
    commit(source, 'x.txt', 'x');
    git(source, 'push', server, 'main');
    git(root, 'init', '-b', 'main', reader);
    git(reader, 'remote', 'add', 'origin', server);
    rmSync(objectFile(server, git(source, 'rev-parse', 'HEAD:x.txt')), { force: true });
    const text = run(['PEWORK-88'], { cwd: reader });
    expect(text.trim().split('\n').at(-1)).toContain('origin commits not fetched');
  });

  it('redacts credentials in commit text', () => {
    git(caller, 'checkout', '-b', 'task/secret', 'main');
    commit(caller, 'secret.txt', 'PEWORK-22 from https://someone:hunter2@example.invalid/x');
    git(caller, 'checkout', 'main');
    const text = run(['PEWORK-22']);
    expect(text).toContain('https://***@example.invalid/x');
    expect(text).not.toContain('hunter2');
  });

  it('does not let a partial clone fetch objects into itself', () => {
    const file = join(root, 'partial-ticket.txt');
    writeFileSync(file, `candidate ${ids.open}\n`);
    const before = snapshot(partial);
    expect(run(['PEWORK-12', '--ticket-file', file], { cwd: partial })).toContain(`${ids.open}: reachable`);
    expect(snapshot(partial)).toEqual(before);
  });

  it('says so when the ticket file cannot be read', () => {
    const text = run(['PEWORK-99', '--ticket-file', join(root, 'absent.txt')]);
    expect(section(text, 4)).toContain('not checked: could not read the ticket file');
    expect(text).toContain('RESULT: prior-work status unknown for PEWORK-99.');
    expect(text).toContain('INCOMPLETE');
    expect(text).not.toContain('RESULT: no prior work seen for PEWORK-99.');
  });

  it('leaves the caller, its object store and the remote untouched and removes its temporary repository', () => {
    // A file the server will send that this clone already has: it must not even be re-timestamped.
    writeFileSync(join(root, 'twin.txt'), 'unlanded attempt\n');
    git(untouched, 'hash-object', '-w', join(root, 'twin.txt'));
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

// PEWORK-1792: history and object formats this clone or this git cannot answer for must read as unknown, never as absent.
const sha256Supported =
  spawnSync('git', ['init', '--bare', '--quiet', '--object-format=sha256', join(root, 'probe.git')], { env }).status ===
  0;

describe('a repository or git that cannot answer', () => {
  /** An origin whose commit naming PEWORK-77 lies below two later ones, and its author clone. */
  function fixture(name, init = []) {
    const bare = join(root, `${name}.git`);
    const work = join(root, `${name}-work`);
    git(root, 'init', '--bare', '-b', 'main', ...init, bare);
    git(root, 'clone', bare, work);
    git(work, 'checkout', '-b', 'main');
    const named = commit(work, 'named.txt', 'fix: old (PEWORK-77)');
    commit(work, 'one.txt', 'later one');
    commit(work, 'two.txt', 'later two');
    git(work, 'push', 'origin', 'main');
    return { bare, work, named };
  }

  const ticket = (name, text) => {
    const path = join(root, `${name}.ticket.txt`);
    writeTicketText(path, text);
    return path;
  };

  const expectUnknown = (text, number) => {
    expect(text).toContain(`RESULT: prior-work status unknown for PEWORK-${number}. INCOMPLETE (`);
    expect(text).toContain('absence is not proof');
    expect(text).not.toMatch(/RESULT: no (prior|unlanded) work seen/);
  };

  it.each(['77', '78'])('does not claim absence of PEWORK-%s from a shallow clone', (number) => {
    const { bare, named } = fixture(`shallow-${number}`);
    const clone = join(root, `shallow-${number}-clone`);
    git(root, 'clone', '--depth', '1', pathToFileURL(bare).href, clone);

    const text = run([`PEWORK-${number}`, '--ticket-file', ticket(`shallow-${number}`, named)], { cwd: clone });

    expectUnknown(text, number);
    expect(section(text, 2)).toContain('not checked');
  });

  it.skipIf(!sha256Supported)('reports a SHA-256 repository as unknown', () => {
    const { bare } = fixture('sha256', ['--object-format=sha256']);
    const clone = join(root, 'sha256-clone');
    git(root, 'clone', bare, clone);

    expectUnknown(run(['PEWORK-77'], { cwd: clone }), '77');
  });

  // The ticket scanner stops at 40 hex digits; changing that belongs to the script's owner.
  it.fails.skipIf(!sha256Supported)('names a 64-digit commit id from the ticket instead of dropping it', () => {
    const { bare, named } = fixture('sha256-id', ['--object-format=sha256']);
    const clone = join(root, 'sha256-id-clone');
    git(root, 'clone', bare, clone);

    const text = run(['PEWORK-77', '--ticket-file', ticket('sha256-id', named)], { cwd: clone });

    expect(section(text, 4)).toContain(named);
  });

  // An older git refuses these with exit 129; each stands for a version floor the script depends on.
  it.each([
    ['fetch --stdin', (args) => args.includes('fetch') && args.includes('--stdin')],
    ['worktree list -z', (args) => args[0] === 'worktree' && args.includes('-z')],
  ])('does not claim absence when git lacks %s', (_, refused) => {
    const { bare } = fixture(`old-git-${_.split(' ')[0]}`);
    const clone = join(root, `old-git-${_.split(' ')[0]}-clone`);
    git(root, 'clone', bare, clone);
    let refusals = 0;
    const spawn = (command, args, options) => {
      if (!refused(args)) return spawnSync(command, args, options);
      refusals += 1;
      return { status: 129, stdout: '', stderr: 'error: unknown option\n' };
    };

    const text = inspect({ cwd: clone, number: '78', ticketFile: null, environment: env, spawn });

    expect(refusals).toBeGreaterThan(0);
    expectUnknown(text, '78');
  });
});
