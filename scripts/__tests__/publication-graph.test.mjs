import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60000 });

import { createGit, gitAncestry } from '../delivery-receipt.mjs';
import { publicationGraphEnv } from '../lib/publication-git-graph.mjs';
import { publishMain } from '../publish-main.mjs';
import { runCli as checkPush } from '../publication-push-check.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ph-publication-graph-'));
  roots.push(root);
  const cwd = path.join(root, 'work');
  const env = publicationGraphEnv({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'),
  });
  writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  const git = (args, dir = cwd, real = false) => {
    const result = spawnSync('git', args, {
      cwd: dir,
      env: real
        ? env
        : Object.fromEntries(
            Object.entries(env).filter(([key]) => !['GIT_NO_REPLACE_OBJECTS', 'GIT_GRAFT_FILE'].includes(key))
          ),
      encoding: 'utf8',
    });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  // Initialize through the parent directory so the fixture has no dependency on the current checkout.
  git(['init', '-q', '-b', 'main', cwd], root, true);
  git(['config', 'user.name', 'Fixture'], cwd, true);
  git(['config', 'user.email', 'fixture@example.invalid'], cwd, true);
  git(['commit', '-q', '--allow-empty', '-m', 'base'], cwd, true);
  const base = git(['rev-parse', 'HEAD'], cwd, true);
  const tree = git(['rev-parse', 'HEAD^{tree}'], cwd, true);
  const candidate = git(['commit-tree', tree, '-m', 'independent candidate'], cwd, true);
  const forged = git(['commit-tree', tree, '-p', candidate, '-m', 'forged parent'], cwd, true);
  for (const remote of ['origin', 'mirror']) {
    const bare = path.join(root, remote);
    git(['init', '-q', '--bare', bare], root, true);
    git(['remote', 'add', remote, bare], cwd, true);
    git(['push', '-q', remote, 'main'], cwd, true);
  }
  return { cwd, env, git, base, candidate, forged };
}

it('removes case variants of protected environment keys', () => {
  const env = publicationGraphEnv({ git_no_replace_objects: '0', Git_Graft_File: '/tmp/grafts', OTHER: 'kept' });
  expect(env).toEqual({ OTHER: 'kept', GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '' });
});

it.each(['replace', 'graft'])('rejects forged %s ancestry during delivery classification', async (kind) => {
  const { cwd, env, git, base, candidate, forged } = fixture();
  if (kind === 'replace') git(['replace', base, forged], cwd, true);
  else writeFileSync(path.join(cwd, '.git/info/grafts'), `${base} ${candidate}\n`);
  // The unprotected Git graph falsely says the candidate was delivered.
  expect(git(['merge-base', '--is-ancestor', candidate, base])).toBe('');
  const receiptAncestry = gitAncestry(createGit({ cwd, environment: env }));
  expect(receiptAncestry(candidate, base)).toBe(false);
  expect(receiptAncestry(candidate, forged)).toBe(true);
  expect(receiptAncestry('f'.repeat(40), base)).toBeNull();
  await expect(
    publishMain(candidate, {
      cwd,
      env: Object.fromEntries(
        Object.entries(env).filter(([key]) => !['GIT_NO_REPLACE_OBJECTS', 'GIT_GRAFT_FILE'].includes(key))
      ),
      dependencies: {
        tmpSpace: () => ({ ok: true }),
        guard: { lease: async () => ({ ok: true, release: async () => {} }) },
        gate: async () => {
          throw new Error('unexpected gate');
        },
      },
    })
  ).rejects.toThrow(/origin\/main is not an ancestor/);
  expect(
    checkPush([], {
      cwd,
      input: '',
      write: () => {},
      check: ({ gitResult }) => {
        expect(gitResult(['merge-base', '--is-ancestor', candidate, base]).status).toBe(1);
        return { kind: 'other' };
      },
    })
  ).toBe(3);
  expect(git(['rev-parse', 'refs/heads/main'], cwd, true)).toBe(base);
});
