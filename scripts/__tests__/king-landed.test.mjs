import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { mainRemotes } from '../king-landed.mjs';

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

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();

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
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: 'utf8' });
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

const all = (word) => ({ result: word, canonical: word, mirror: word, local: word, others: word });

beforeAll(() => {
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'init', '--bare', '-b', 'main', mirror);
  git(root, 'clone', origin, caller);
  git(caller, 'remote', 'add', 'mirror', mirror);
  git(caller, 'checkout', '-b', 'main');
  commit(caller, 'initial');
  commit(caller, 'tidy', 'Ticket: PEWORK-50x\nTicket: see PEWORK-50\nTicket PEWORK-50');
  commit(caller, 'tidy more', 'Ticket: PEWORK-60, PEWORK-61');
  writeFileSync(join(caller, 'undone.txt'), 'undone\n');
  git(caller, 'add', 'undone.txt');
  commit(caller, 'feat: undone later (PEWORK-70)');
  git(caller, 'revert', '--no-edit', 'HEAD');
  commit(caller, 'fix: the longer number (PEWORK-410)', 'Ticket: PEWORK-410');
  git(caller, 'push', 'origin', 'main');
  git(caller, 'push', 'mirror', 'main');
  git(caller, 'fetch', '--all');

  branch('side', 'wip', 'Ticket: PEWORK-80');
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
    expect(statuses(60)).toMatchObject({ result: 'contained', canonical: 'contained' });
    expect(statuses(61)).toMatchObject({ result: 'contained', canonical: 'contained' });
  });

  it('calls a candidate that is only on a branch or worktree possible, not contained', () => {
    const mains = { result: 'possible', canonical: 'none', mirror: 'none', local: 'none', others: 'possible' };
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
    expect(reverted).toMatchObject({ result: 'possible', canonical: 'possible', mirror: 'possible' });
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
    expect(statuses(410, bare)).toMatchObject({ result: 'contained', mirror: 'unknown' });

    const untracked = clone('no-origin-main');
    git(untracked, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(statuses(999, untracked)).toMatchObject({ result: 'unknown', canonical: 'unknown', mirror: 'none' });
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
      expect({ status, stdout }, args.join(' ')).toEqual({ status: 2, stdout: '' });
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
    expect(mainRemotes(listing(['origin', secondary]))).toEqual({ canonical: null, mirror: 'origin' });
    expect(mainRemotes(`lightshop\t${canonical} (fetch) [blob:none]`)).toEqual({
      canonical: 'lightshop',
      mirror: null,
    });
    expect(mainRemotes(listing(['origin', '/tmp/origin.git']))).toEqual({ canonical: 'origin', mirror: null });
  });
});
