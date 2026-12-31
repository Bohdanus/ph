import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { mainRemotes } from '../king-landed.mjs';
import { cardCommitsOf } from '../lib/reconcile-report.mjs';

vi.setConfig({ testTimeout: 60_000 });
vi.setConfig({ hookTimeout: 60_000 });

const SCRIPT = resolve('scripts/king-landed.mjs');
const root = mkdtempSync(join(tmpdir(), 'king-landed-test-'));
const origin = join(root, 'origin.git');
const mirror = join(root, 'mirror.git');
const caller = join(root, 'caller');
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: root,
  // A file that does not exist: Git for Windows cannot read the null device as a config file.
  GIT_CONFIG_GLOBAL: join(root, 'no-gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'landed author',
  GIT_AUTHOR_EMAIL: 'landed@example.invalid',
  GIT_COMMITTER_NAME: 'landed author',
  GIT_COMMITTER_EMAIL: 'landed@example.invalid',
};

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();

function commit(cwd, ...paragraphs) {
  git(cwd, 'commit', '--allow-empty', ...paragraphs.flatMap((text) => ['-m', text]));
}

/** One commit on a new branch cut from main, leaving main checked out. */
function branch(name, ...paragraphs) {
  git(caller, 'checkout', '-b', name, 'main');
  commit(caller, ...paragraphs);
  git(caller, 'checkout', 'main');
}

/** A clone of origin with the mirror configured as this repository configures it. */
function clone(name) {
  const path = join(root, name);
  git(root, 'clone', origin, path);
  git(path, 'remote', 'add', 'mirror', mirror);
  git(path, 'fetch', 'mirror');
  return path;
}

function run(args, cwd = caller) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
  expect(result.stdout).not.toContain('pickup_skip');
  return result;
}

/** The result word and the status of each searched place. */
function statuses(number, cwd) {
  const { stdout, status, stderr } = run([`PEWORK-${number}`], cwd);
  expect(stderr).toBe('');
  const read = (start) => new RegExp(`^${start}[^\\n]*?: (contained|possible|none|unknown)`, 'm').exec(stdout)?.[1];
  const found = {
    result: read(`PEWORK-${number}`),
    canonical: read('  canonical '),
    mirror: read('  mirror '),
    local: read('  local '),
    others: read('  other refs'),
  };
  expect(status).toBe(found.result === 'unknown' ? 3 : 0);
  return { ...found, stdout };
}

const all = (word) => ({
  result: word,
  canonical: word,
  mirror: word,
  local: word,
  others: word,
});

beforeAll(() => {
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'init', '--bare', '-b', 'main', mirror);
  git(root, 'clone', origin, caller);
  git(caller, 'remote', 'add', 'mirror', mirror);
  git(caller, 'checkout', '-b', 'main');
  commit(caller, 'initial');
  commit(caller, 'tidy', 'Ticket: PEWORK-50x\nTicket: see PEWORK-50\nTicket PEWORK-50');
  commit(caller, 'tidy more', 'Ticket: PEWORK-60, PEWORK-61');
  commit(caller, 'fix: bind the recovery receipt to its input', 'PEWORK-1925: bind exact note bytes.');
  commit(caller, 'docs: unrelated to PEWORK-1926');
  writeFileSync(join(caller, 'undone.txt'), 'undone\n');
  git(caller, 'add', 'undone.txt');
  commit(caller, 'feat: undone later (PEWORK-70)');
  git(caller, 'revert', '--no-edit', 'HEAD');
  commit(caller, 'fix: the longer number (PEWORK-410)', 'Ticket: PEWORK-410');
  git(caller, 'push', 'origin', 'main');
  git(caller, 'push', 'mirror', 'main');
  git(caller, 'fetch', '--all');

  branch('side', 'wip', 'Ticket: PEWORK-80');
  branch('side-evidence', 'one candidate', 'Earlier PEWORK-1927 attempt retained this.');
  branch('pushed', 'feat: on a server branch (PEWORK-81)');
  git(caller, 'push', 'origin', 'pushed:task/elsewhere');
  git(caller, 'branch', '-D', 'pushed');
  branch('task/pework-90-untagged', 'no code in this message');
  git(caller, 'branch', 'task/pework-91-empty', 'main');
  git(caller, 'worktree', 'add', '--detach', join(root, 'detached'), 'main');
  commit(join(root, 'detached'), 'detached work (PEWORK-82)');
  // Landed on the local main and published nowhere.
  commit(caller, 'feat: unpublished (PEWORK-100)');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('king:landed', () => {
  it('is the script the picker names', () => {
    const { scripts } = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
    expect(scripts['king:landed']).toBe('node scripts/king-landed.mjs');
  });

  it('never matches PEWORK-41 against PEWORK-410', () => {
    expect(statuses(41)).toMatchObject(all('none'));
    const { stdout, ...longer } = statuses(410);
    expect(longer).toEqual({ ...all('contained'), others: 'none' });
    expect(stdout).toContain('[trailer] fix: the longer number (PEWORK-410)');
    expect(stdout.split('\n').filter((line) => line.startsWith('Stop: '))).toEqual([
      expect.stringContaining('fenced (owner, state, attempt) transition in docs/SUPABASE-WORKFLOW.md'),
    ]);
  });

  it('counts a comma-separated Ticket trailer and no malformed one', () => {
    expect(statuses(50)).toMatchObject(all('none'));
    expect(statuses(60)).toMatchObject({
      result: 'contained',
      canonical: 'contained',
    });
    expect(statuses(61)).toMatchObject({
      result: 'contained',
      canonical: 'contained',
    });
  });

  it('shows a body-only commit on the actual mains without treating the mention as delivery', () => {
    const ref = git(caller, 'log', '--grep=bind the recovery receipt', '-1', '--format=%H', 'main');
    const { stdout, ...result } = statuses(1925);
    expect(result).toEqual(all('none'));
    expect(stdout).toContain('Ambiguous mentions (check King evidence for attribution)');
    expect(stdout).toContain(`${ref} [origin/main, mirror/main, main] fix: bind the recovery receipt to its input`);
    expect(stdout).toContain('check the full PEWORK-1925 card for exact candidate or delivery receipts');
    expect(stdout).not.toContain('nothing here names it');
    expect(stdout).not.toMatch(/^Stop:/m);
  });

  it('shows negated or malformed mentions and keeps absent hits distinct', () => {
    for (const number of [50, 1926]) {
      const { stdout, ...result } = statuses(number);
      expect(result).toEqual(all('none'));
      expect(stdout).toContain('Ambiguous mentions');
    }
    expect(statuses(99999).stdout).not.toContain('Ambiguous mentions');
  });

  it('keeps ambiguous work from other refs and caps terminal output', () => {
    const side = statuses(1927);
    expect(side).toMatchObject(all('none'));
    expect(side.stdout).toContain('[other refs] one candidate');
    const added = clone('many-mentions');
    for (let n = 0; n < 7; n++) commit(added, `case ${n}`, 'Consider PEWORK-1928 next.');
    const { stdout, ...result } = statuses(1928, added);
    expect(result).toEqual(all('none'));
    expect(stdout.match(/\[main\] case /g)).toHaveLength(5);
    expect(stdout).toContain('More search matches may exist.');
  });

  it('calls a candidate that is only on a branch or worktree possible, not contained', () => {
    const mains = {
      result: 'possible',
      canonical: 'none',
      mirror: 'none',
      local: 'none',
      others: 'possible',
    };
    for (const number of [80, 81, 82, 90]) expect(statuses(number), `PEWORK-${number}`).toMatchObject(mains);
    expect(statuses(90).stdout).toContain('branch task/pework-90-untagged');
    expect(statuses(91)).toMatchObject(all('none'));
  });

  it('shows the local main apart from the remotes', () => {
    expect(statuses(100).stdout).toMatch(/^Stop: this is written but not seen on canonical main,/m);
    expect(statuses(410).stdout).toMatch(/^Stop: this looks already delivered,/m);
    expect(statuses(100)).toMatchObject({
      result: 'contained',
      canonical: 'none',
      mirror: 'none',
      local: 'contained',
      others: 'none',
    });
  });

  it('does not call a reverted commit contained', () => {
    const reverted = statuses(70);
    expect(reverted).toMatchObject({
      result: 'possible',
      canonical: 'possible',
      mirror: 'possible',
    });
    expect(reverted.stdout).toContain(', reverted by ');
    expect(reverted.stdout).not.toMatch(/^Stop:/m);
  });

  it('says unknown, never none, for a main ref it does not have', () => {
    const bare = join(root, 'no-mirror');
    git(root, 'clone', origin, bare);
    expect(statuses(999, bare)).toMatchObject({
      result: 'unknown',
      canonical: 'none',
      mirror: 'unknown',
      local: 'none',
    });
    expect(statuses(410, bare)).toMatchObject({
      result: 'contained',
      mirror: 'unknown',
    });

    const untracked = clone('no-origin-main');
    git(untracked, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(statuses(999, untracked)).toMatchObject({
      result: 'unknown',
      canonical: 'unknown',
      mirror: 'none',
    });
  });

  it('says unknown for everything in a shallow clone', () => {
    const shallow = join(root, 'shallow');
    git(root, 'clone', '--depth', '1', pathToFileURL(origin).href, shallow);
    git(shallow, 'remote', 'add', 'mirror', pathToFileURL(mirror).href);
    git(shallow, 'fetch', '--depth', '1', 'mirror');
    for (const number of [50, 410]) expect(statuses(number, shallow)).toMatchObject(all('unknown'));
  });

  it('refuses anything but one PEWORK code', () => {
    for (const args of [[], ['PEWORK-0'], ['PEWORK-12a'], ['PEDEC-12'], ['--all'], ['PEWORK-1', 'PEWORK-2']]) {
      const { status, stdout, stderr } = run(args);
      expect({ status, stdout }, args.join(' ')).toEqual({
        status: 2,
        stdout: '',
      });
      expect(stderr).toContain('usage: npm run king:landed -- PEWORK-<n>');
    }
    expect(run(['pework-410']).stdout).toMatch(/^PEWORK-410: contained\n/);
  });

  it('writes nothing in the repository', () => {
    const directory = join(caller, '.git');
    const snapshot = () =>
      readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return `${path} ${createHash('sha256').update(readFileSync(path)).digest('hex')} ${statSync(path).mtimeMs}`;
        })
        .sort();
    writeFileSync(join(caller, 'untracked.txt'), 'kept\n');
    const before = snapshot();
    for (const number of [41, 90, 410]) run([`PEWORK-${number}`]);
    expect(snapshot()).toEqual(before);
  });

  it('knows the two repositories by URL before trusting a remote name', () => {
    const listing = (...remotes) => remotes.map(([name, url]) => `${name}\t${url} (fetch)`).join('\n');
    const canonical = 'git@github.com:drguz69/lightshopy.com.git';
    const secondary = 'https://github.com/Bohdanus/ph';
    expect(mainRemotes(listing(['upstream', canonical], ['origin', canonical], ['mirror', secondary]))).toEqual({
      canonical: 'origin',
      mirror: 'mirror',
    });
    // A clone of the mirror calls it origin; that must not make it canonical.
    expect(mainRemotes(listing(['origin', secondary]))).toEqual({
      canonical: null,
      mirror: 'origin',
    });
    expect(mainRemotes(`lightshop\t${canonical} (fetch) [blob:none]`)).toEqual({
      canonical: 'lightshop',
      mirror: null,
    });
    expect(mainRemotes(listing(['origin', '/tmp/origin.git']))).toEqual({
      canonical: 'origin',
      mirror: null,
    });
  });
});

/** An origin, a mirror and a clone of their own, so these histories disturb no other case. */
function world(name) {
  const bare = (kind) => {
    const path = join(root, `${name}-${kind}.git`);
    git(root, 'init', '--bare', '-b', 'main', path);
    return path;
  };
  const [from, to] = [bare('origin'), bare('mirror')];
  const path = join(root, `${name}-caller`);
  git(root, 'clone', from, path);
  git(path, 'remote', 'add', 'mirror', to);
  git(path, 'checkout', '-b', 'main');
  commit(path, 'initial');
  const publish = () => {
    git(path, 'push', 'origin', 'main');
    git(path, 'push', 'mirror', 'main');
    git(path, 'fetch', '--all');
  };
  const change = (file, subject) => {
    writeFileSync(join(path, file), `${file}\n`);
    git(path, 'add', file);
    commit(path, subject);
    return git(path, 'rev-parse', 'HEAD');
  };
  const revert = (...args) => {
    git(path, 'revert', '--no-edit', ...args);
    return git(path, 'rev-parse', 'HEAD');
  };
  /** A branch with one change, merged back with a merge commit of the given subject. */
  const merged = (file, subject, mergeSubject) => {
    git(path, 'checkout', '-b', `work-${file}`);
    const inner = change(file, subject);
    git(path, 'checkout', 'main');
    git(path, 'merge', '--no-ff', '-m', mergeSubject, `work-${file}`);
    const merge = git(path, 'rev-parse', 'HEAD');
    git(path, 'branch', '-D', `work-${file}`);
    return { inner, merge };
  };
  return { path, publish, change, revert, merged };
}

describe('king:landed when work was undone', () => {
  it('does not count a merge whose named fix was reverted', () => {
    const w = world('fix-reverted');
    const { inner } = w.merged('a', 'fix: thing (PEWORK-900)', 'Merge the thing into main (PEWORK-900)');
    w.revert(inner);
    w.publish();

    expect(statuses(900, w.path)).toMatchObject({
      result: 'possible',
      canonical: 'possible',
      local: 'possible',
    });
  });

  it('does not count a commit whose merge was reverted', () => {
    const w = world('merge-reverted');
    const { merge } = w.merged('a', 'fix: thing (PEWORK-901)', 'Merge the thing into main');
    w.revert('-m', '1', merge);
    w.publish();

    expect(statuses(901, w.path)).toMatchObject({
      result: 'possible',
      canonical: 'possible',
    });
  });

  it('is not held up by a merge of main into the ticket branch', () => {
    const w = world('synced');
    git(w.path, 'checkout', '-b', 'work');
    const fix = w.change('a', 'fix: thing (PEWORK-907)');
    git(w.path, 'checkout', 'main');
    commit(w.path, 'other work');
    git(w.path, 'checkout', 'work');
    git(w.path, 'merge', '--no-ff', '-m', 'Merge main into task/pework-907-thing', 'main');
    git(w.path, 'checkout', 'main');
    git(w.path, 'merge', '--no-ff', '-m', 'Merge the thing into main', 'work');
    w.revert(fix);
    w.publish();

    expect(statuses(907, w.path)).toMatchObject({
      result: 'possible',
      canonical: 'possible',
    });
  });

  it('counts a ticket merge as undone when the fix it brought, naming no ticket, was reverted', () => {
    const w = world('untagged');
    const { inner } = w.merged('a', 'fix: thing', 'Merge the thing into main (PEWORK-908)');
    expect(statuses(908, w.path).local).toBe('contained');
    w.revert(inner);
    w.publish();

    expect(statuses(908, w.path)).toMatchObject({
      result: 'possible',
      canonical: 'possible',
    });
  });

  it('does not read a feature merge about a main menu as a sync of main', () => {
    const w = world('menu');
    const { inner } = w.merged('a', 'fix: menu', 'Merge the main menu fix into main (PEWORK-910)');
    w.revert(inner);
    w.publish();

    expect(statuses(910, w.path)).toMatchObject({
      result: 'possible',
      canonical: 'possible',
    });
  });

  it('counts a branch that reverted a first attempt and then did the work again', () => {
    const w = world('retried');
    git(w.path, 'checkout', '-b', 'work');
    w.revert(w.change('a', 'fix: thing (PEWORK-911)'));
    w.change('b', 'fix: thing, another way');
    git(w.path, 'checkout', 'main');
    git(w.path, 'merge', '--no-ff', '-m', 'Merge the thing into main (PEWORK-911)', 'work');
    w.publish();

    expect(statuses(911, w.path).result).toBe('contained');
  });

  it('counts hand-written work whose subject starts with Reapply', () => {
    const w = world('handwritten');
    w.change('a', 'Reapply the filter preview (PEWORK-909)');
    w.publish();

    expect(statuses(909, w.path).result).toBe('contained');
  });

  it('cannot tell once the revert was itself reverted, and counts a new commit that lands it again', () => {
    const w = world('reapplied');
    const fix = w.change('a', 'fix: thing (PEWORK-902)');
    w.revert(w.revert(fix));
    w.publish();

    const found = statuses(902, w.path);
    expect(found).toMatchObject({ result: 'unknown', canonical: 'unknown' });
    expect(found.stdout).toContain('a revert of it was itself reverted');
    // A branch named for the ticket does not turn "cannot tell" into "not delivered".
    git(w.path, 'checkout', '-b', 'task/pework-902-again');
    commit(w.path, 'more');
    git(w.path, 'checkout', 'main');
    expect(statuses(902, w.path).result).toBe('unknown');
    // The reconcile report keeps reading such work as possibly landed, not as reverted.
    const run = (args) => {
      const done = spawnSync('git', args, {
        cwd: w.path,
        env,
        encoding: 'utf8',
      });
      return { status: done.status, stdout: done.stdout };
    };
    const [seen] = cardCommitsOf('PEWORK-902', run, 'refs/heads/main').commits;
    expect(seen).toMatchObject({ contested: true });
    expect(seen.revertedBy).toBeUndefined();

    w.change('b', 'fix: thing, again (PEWORK-902)');
    w.publish();
    expect(statuses(902, w.path).result).toBe('contained');
  });

  it('leaves out a local main that is behind the revert on the remotes', () => {
    const w = world('stale');
    const fix = w.change('a', 'fix: thing (PEWORK-903)');
    w.revert(fix);
    w.publish();
    git(w.path, 'reset', '--hard', fix);

    const found = statuses(903, w.path);
    expect(found).toMatchObject({
      result: 'possible',
      canonical: 'possible',
      local: 'contained',
    });
    expect(found.stdout).toMatch(/local main @\w+: contained \[behind another main: not counted\]/);
  });

  it('is not held back by a local main that stopped at the revert of work since landed again', () => {
    const w = world('relanded');
    const undone = w.revert(w.change('a', 'fix: thing (PEWORK-906)'));
    w.publish();
    w.change('b', 'fix: thing, again (PEWORK-906)');
    w.publish();
    git(w.path, 'reset', '--hard', undone);

    expect(statuses(906, w.path)).toMatchObject({
      result: 'contained',
      canonical: 'contained',
      local: 'possible',
    });
  });

  it('takes an unpublished revert over remotes that are behind it', () => {
    const w = world('ahead');
    const fix = w.change('a', 'fix: thing (PEWORK-904)');
    w.publish();
    w.revert(fix);

    expect(statuses(904, w.path)).toMatchObject({
      result: 'possible',
      canonical: 'contained',
      local: 'possible',
    });
  });

  it('does not call it delivered while diverged mains disagree', () => {
    const w = world('diverged');
    const fix = w.change('a', 'fix: thing (PEWORK-905)');
    w.revert(fix);
    w.publish();
    git(w.path, 'reset', '--hard', fix);
    commit(w.path, 'local work');

    expect(statuses(905, w.path)).toMatchObject({
      result: 'possible',
      canonical: 'possible',
      local: 'contained',
    });
  });
});
