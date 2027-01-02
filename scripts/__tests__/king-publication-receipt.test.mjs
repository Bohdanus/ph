import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createGit } from '../delivery-receipt.mjs';
import { main, parseArgs } from '../king-publication-receipt.mjs';

vi.setConfig({ testTimeout: 60_000 });
vi.setConfig({ hookTimeout: 60_000 });

const root = mkdtempSync(join(tmpdir(), 'king-publication-receipt-test-'));
const caller = join(root, 'caller');
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: root,
  // A file that does not exist: Git for Windows cannot read the null device as a config file.
  GIT_CONFIG_GLOBAL: join(root, 'no-gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'receipt author',
  GIT_AUTHOR_EMAIL: 'receipt@example.invalid',
  GIT_COMMITTER_NAME: 'receipt author',
  GIT_COMMITTER_EMAIL: 'receipt@example.invalid',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
const commit = (files, message) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(caller, name), text);
  git(caller, 'add', '-A');
  git(caller, 'commit', '-qm', message);
  return git(caller, 'rev-parse', 'HEAD');
};
const push = (remote, sha) => git(caller, 'push', '-qf', remote, `${sha}:refs/heads/main`);
const ISSUER = '11111111-1111-4111-8111-111111111111';

const GITHUB_URLS = {
  origin: 'git@github.com:drguz69/lightshopy.com.git',
  mirror: 'https://github.com/Bohdanus/ph.git',
};

/** Real git against the local bare remotes, which `remote -v` reports under `urls`. */
function reporting(urls) {
  const real = createGit({ cwd: caller, environment: env });
  const stdout = Object.entries(urls)
    .map(([name, url]) => `${name}\t${url} (fetch)`)
    .join('\n');
  return (args) => (args[0] === 'remote' ? { status: 0, stdout } : real(args));
}

function record(candidate, paths = ['feature.txt'], git_ = reporting(GITHUB_URLS), ticket = 'PEWORK-7') {
  const out = [];
  const err = [];
  const argv = ['--ticket', ticket, '--attempt', '2', '--candidate', candidate, '--recorded-by', ISSUER];
  argv.push('--rework-event', '41', '--replaces', '0');
  for (const path of paths) argv.push('--path', path);
  const code = main(argv, {
    git: git_,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

let base;
let candidate;
let later;
let reverted;

beforeAll(() => {
  for (const name of ['origin', 'mirror']) git(root, 'init', '-q', '--bare', '-b', 'main', `${name}.git`);
  git(root, 'init', '-q', '-b', 'main', 'caller');
  for (const name of ['origin', 'mirror']) git(caller, 'remote', 'add', name, join(root, `${name}.git`));
  base = commit({ 'other.txt': 'base\n' }, 'base');
  candidate = commit({ 'feature.txt': 'feature\n' }, 'feature');
  later = commit({ 'other.txt': 'unrelated\n' }, 'unrelated follow-up');
  reverted = commit({ 'feature.txt': 'reverted\n' }, 'revert the feature');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the publication receipt statement', () => {
  it('is printed when both mains contain the candidate and keep its paths', () => {
    push('origin', later);
    push('mirror', candidate);
    const result = record(candidate);
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toMatch(/^-- Replaces the earlier receipts of PEWORK-7: --path must list every path/);
    expect(result.out).toContain(
      `values ('PEWORK-7', 2, 'published', '${candidate}', '${later}', '${candidate}',\n` +
        `  array['feature.txt'], '${ISSUER}', 41, 0);`
    );
  });

  it('is refused when a remote is not the GitHub repository, even though its name and refs fit', () => {
    push('origin', later);
    push('mirror', later);
    const real = createGit({ cwd: caller, environment: env });
    expect(record(candidate, undefined, real)).toMatchObject({ code: 1, out: '' });
    for (const url of [
      join(root, 'drguz69', 'lightshopy.com.git'),
      'file:///srv/drguz69/lightshopy.com.git',
      'git@github.com.example.net:drguz69/lightshopy.com.git',
      'https://example.net/github.com/drguz69/lightshopy.com',
      GITHUB_URLS.mirror,
    ]) {
      const result = record(candidate, undefined, reporting({ ...GITHUB_URLS, origin: url }));
      expect(result, url).toMatchObject({ code: 1, out: '' });
    }
    expect(record(candidate, undefined, reporting({ ...GITHUB_URLS, mirror: join(root, 'mirror.git') })).err).toContain(
      'remote mirror is not the github.com repository'
    );
  });

  it('is refused for a mirror-only, origin-only or unpublished candidate', () => {
    for (const [origin, mirror] of [
      [base, candidate],
      [candidate, base],
      [base, base],
    ]) {
      push('origin', origin);
      push('mirror', mirror);
      const result = record(candidate);
      expect(result.code).toBe(1);
      expect(result.out).toBe('');
      expect(result.err).toContain('not verified on both mains');
    }
  });

  it('is refused when a path is missing from the candidate or was reverted on either main', () => {
    push('origin', later);
    push('mirror', later);
    expect(record(candidate, ['feature.txt', 'absent.txt']).err).toContain('no such path: absent.txt');
    push('mirror', reverted);
    const result = record(candidate);
    expect(result).toMatchObject({ code: 1, out: '' });
    expect(result.err).toContain('reverted or superseded');
  });

  it('is refused for a candidate this clone does not have', () => {
    push('origin', later);
    push('mirror', later);
    expect(record('a'.repeat(40))).toMatchObject({ code: 1, out: '' });
  });

  it('accepts no argument that could change the printed statement', () => {
    const read = ['--rework-event', '0', '--replaces', '12'];
    const card = ['--ticket', 'PEWORK-7', '--attempt', '0', '--candidate', 'a'.repeat(40), '--recorded-by', ISSUER];
    const good = [...card, ...read];
    expect(parseArgs([...good, '--path', 'src/components/[id]/a b.tsx'])).not.toBeNull();
    for (const path of ["a'b", '../x', 'a/./b', '-x', 'a/', '/etc/x', 'a\nb', 'a\\b'])
      expect(parseArgs([...good, '--path', path]), path).toBeNull();
    expect(parseArgs(good)).toBeNull();
    // A statement cannot be printed without what was read from King first.
    for (const partial of [[], read.slice(0, 2), read.slice(2)])
      expect(parseArgs([...card, ...partial, '--path', 'a']), partial.join(' ')).toBeNull();
    for (const value of ['-1', '1.5', '01', '1)', 'now()'])
      expect(parseArgs([...card, '--rework-event', value, '--replaces', '0', '--path', 'a']), value).toBeNull();
    expect(parseArgs([...good, '--ticket', 'PEWORK-8', '--path', 'a'])).toBeNull();
    expect(main(['--ticket', 'PEWORK-7'], { err: () => {} })).toBe(2);
  });
});
