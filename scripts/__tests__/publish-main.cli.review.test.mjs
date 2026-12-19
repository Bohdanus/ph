import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPublicationGuard, OUTCOME } from '../lib/publication-guard.mjs';

vi.setConfig({ testTimeout: 120000 });

/**
 * PEWORK-410 review: what the command line itself returns. BUSY is exit 75 with nothing run, a refusal is exit 1 with
 * the message on stderr, and a low temp space is exit 73 before the lease.
 *
 * Safety: the child process runs in a disposable repository that has NO remote at all, with the SSH command pointed at
 * /usr/bin/false, so no case can reach a network or a real remote. The BUSY case never gets past the lease; the others stop
 * at the first read of the push URLs, which the repository cannot list.
 */

// Like publish-main-ssh.test.mjs: vitest runs from the repository root.
const CLI = path.resolve('scripts/publish-main.mjs');
const roots = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

function createRepository() {
  const root = mkdtempSync(path.join(tmpdir(), 'ph-publish-cli-review-'));
  roots.push(root);
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const work = path.join(root, 'work');
  for (const dir of [home, tmp, work]) mkdirSync(dir);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmp,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: '/usr/bin/false',
    // The real child reads the real disk: a zero floor keeps these cases about the exit codes, not the host's free space.
    PH_PUBLISH_TMP_FLOOR_BYTES: '0',
  };
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: work,
      env,
      encoding: 'utf8',
    });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'candidate');
  const candidate = git('rev-parse', 'HEAD');
  expect(git('remote')).toBe('');
  const run = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: work, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  return { root, work, candidate, run, git, commonDir: path.join(work, '.git') };
}

describe.skipIf(process.platform === 'win32')('publish-main command line: exit codes and where the words go', () => {
  it('another publication holding the lease is BUSY: exit 75, one stdout line naming the holder, nothing on stderr, nothing run', async () => {
    const repo = createRepository();
    const holderCandidate = 'f'.repeat(40);
    const held = await createPublicationGuard({ gitCommonDir: repo.commonDir }).lease(holderCandidate);
    expect(held.ok).toBe(true);
    try {
      const refsBefore = repo.git('for-each-ref');
      const cli = repo.run(['--sha', repo.candidate]);

      expect(cli.status).toBe(75);
      expect(cli.stderr).toBe('');
      expect(cli.stdout.trim().split('\n')).toEqual([
        `${OUTCOME.BUSY}: another publication request (pid ${process.pid}, candidate ${holderCandidate.slice(0, 9)}) holds the lease (candidate ${repo.candidate.slice(0, 9)}; pushes: none)`,
      ]);
      // No gate, no proof, no ref was touched, and the holder's lease is still the holder's.
      expect(repo.git('for-each-ref')).toBe(refsBefore);
      expect(readdirSync(repo.commonDir).filter((name) => /^ph-publication-batch/.test(name))).toEqual([]);
      expect(existsSync(path.join(repo.commonDir, 'ph-publication.lock'))).toBe(true);
    } finally {
      await held.release();
    }
    expect(existsSync(path.join(repo.commonDir, 'ph-publication.lock'))).toBe(false);
  });

  it('a lease held under another candidate is BUSY for this one too (a duplicate for any candidate waits)', async () => {
    const repo = createRepository();
    const held = await createPublicationGuard({ gitCommonDir: repo.commonDir }).lease(repo.candidate);
    try {
      const cli = repo.run(['--sha', repo.candidate.toUpperCase()]);
      expect(cli.status).toBe(75);
      expect(cli.stdout).toContain(
        `BUSY: another publication request (pid ${process.pid}, candidate ${repo.candidate.slice(0, 9)})`
      );
    } finally {
      await held.release();
    }
  });

  it.each([
    ['no arguments', []],
    ['a short sha', ['--sha', 'abc123']],
    ['a sha with a trailing digit too many', ['--sha', `${'c'.repeat(40)}c`]],
    ['an unknown flag', ['--sha', 'c'.repeat(40), '--force']],
    ['--wait-sec without --until-delivered', ['--sha', 'c'.repeat(40), '--wait-sec', '60']],
  ])('%s: exit 1, the usage on stderr, nothing on stdout, no lease taken', (_label, args) => {
    const repo = createRepository();
    const cli = repo.run(args);
    expect(cli.status).toBe(1);
    expect(cli.stdout).toBe('');
    expect(cli.stderr).toMatch(
      /^publish-main: usage: node scripts\/publish-main\.mjs --sha <full-reviewed-commit-sha>/
    );
    expect(existsSync(path.join(repo.commonDir, 'ph-publication.lock'))).toBe(false);
  });

  it('a refused publication (a repository with no push URL to publish to) is exit 1, a one-line error on stderr, the lease released', () => {
    const repo = createRepository();
    const cli = repo.run(['--sha', repo.candidate]);
    expect(cli.status).toBe(1);
    expect(cli.stdout).toBe('');
    expect(cli.stderr.trim().split('\n')).toEqual(['publish-main: could not list the push URLs of origin']);
    expect(existsSync(path.join(repo.commonDir, 'ph-publication.lock'))).toBe(false);
  });

  it('a candidate that is not a commit of this repository is exit 1, and the lease it took is released', () => {
    const repo = createRepository();
    const cli = repo.run(['--sha', 'd'.repeat(40)]);
    expect(cli.status).toBe(1);
    expect(cli.stdout).toBe('');
    expect(cli.stderr).toMatch(/^publish-main: /);
    expect(existsSync(path.join(repo.commonDir, 'ph-publication.lock'))).toBe(false);
  });

  it('too little temp space is TMP-SPACE-LOW, exit 73, refused before the lease is taken', () => {
    const repo = createRepository();
    // A floor no disk has: the free space can only be below it.
    const cli = repo.run(['--sha', repo.candidate], { PH_PUBLISH_TMP_FLOOR_BYTES: String(Number.MAX_SAFE_INTEGER) });
    expect(cli.status).toBe(73);
    expect(cli.stderr).toBe('');
    const lines = cli.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      new RegExp(`^TMP-SPACE-LOW: .* \\(candidate ${repo.candidate.slice(0, 9)}; pushes: none\\)$`)
    );
    expect(existsSync(path.join(repo.commonDir, 'ph-publication.lock'))).toBe(false);
  });

  it('a malformed floor override is refused with exit 1, not read as "no floor"', () => {
    const repo = createRepository();
    const cli = repo.run(['--sha', repo.candidate], { PH_PUBLISH_TMP_FLOOR_BYTES: '12MB' });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain('PH_PUBLISH_TMP_FLOOR_BYTES must be a non-negative integer number of bytes');
  });

  it('an empty floor override means the default floor, not an error', () => {
    const repo = createRepository();
    const cli = repo.run(['--sha', repo.candidate], { PH_PUBLISH_TMP_FLOOR_BYTES: '' });
    // Whatever the host's free space, an empty override is never reported as malformed.
    expect(cli.stderr).not.toContain('must be a non-negative integer');
  });
});
