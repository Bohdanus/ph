import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { thawCheckout } from '../lib/landing/converge.mjs';
import { main, verifyRecoveryLanding } from '../recovery-land.mjs';

vi.setConfig({ testTimeout: 60_000 });

const SCRIPT_DIR = resolve(import.meta.dirname, '..');
const CHAT = '123e4567-e89b-12d3-a456-426614174000';
const ACTOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TICKET = 'PEWORK-123';
const BRANCH = 'task/original-reviewed';
const digest = (value) => createHash('sha256').update(value).digest('hex');
const roots = [];

function fixture({ staleAttempt = false, unavailableHeld = false, raceAfterCas = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-recovery-land-')));
  const old = join(root, 'old');
  const recovery = join(root, 'recovery');
  roots.push({ root, recovery });
  const origin = join(root, 'origin.git');
  const mirror = join(root, 'mirror.git');
  const source = join(root, 'adopted-source');
  const adapter = join(root, 'fixture-authority.mjs');
  const home = join(root, 'home');
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: join(root, 'empty-global'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    PH_LOCK_DIR: join(root, 'locks'),
    PH_LOCK_MAX_WAIT: '5s',
    AGENT_BOARD_DIR: join(root, 'board'),
    PH_LANDING_FENCE_ADAPTER: adapter,
  };
  const run = (cwd, command, args, extraEnv = {}) =>
    spawnSync(command, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 45_000 });
  const ok = (result) => {
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + '\n' + result.stdout).toBe(0);
    return result.stdout.trim();
  };
  const git = (cwd, ...args) => ok(run(cwd, 'git', args));
  const node = (cwd, script, args = [], extraEnv = {}) =>
    run(cwd, process.execPath, [join(SCRIPT_DIR, script), ...args], extraEnv);
  git(root, 'init', '-q', '--template=', '-b', 'main', old);
  git(old, 'config', 'user.name', 'Fixture');
  git(old, 'config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(old, '.husky'));
  copyFileSync(join(SCRIPT_DIR, '..', '.husky', 'reference-transaction'), join(old, '.husky', 'reference-transaction'));
  writeFileSync(join(old, '.gitignore'), '.kilo/\n.vite/\n');
  writeFileSync(join(old, 'AGENTS.md'), 'fixture\n');
  writeFileSync(join(old, 'photo.txt'), 'base\n');
  git(old, 'add', '.');
  git(old, 'commit', '-qm', 'base');
  const base = git(old, 'rev-parse', 'HEAD');
  for (const endpoint of [origin, mirror]) {
    git(root, 'init', '-q', '--bare', '--template=', endpoint);
    git(old, 'push', '-q', endpoint, 'main');
  }
  git(old, 'switch', '-qc', BRANCH);
  writeFileSync(join(old, 'feature.txt'), 'reviewed feature\n');
  git(old, 'add', 'feature.txt');
  git(old, 'commit', '-qm', 'reviewed candidate');
  const incoming = git(old, 'rev-parse', 'HEAD');
  const tree = git(old, 'rev-parse', 'HEAD^{tree}');
  git(old, 'push', '-q', origin, BRANCH);
  git(old, 'switch', '-q', 'main');

  // Preserve all three classes of uncommitted changes plus an actual operation
  // marker. No command in the recovery clone should use this Git directory.
  writeFileSync(join(old, 'photo.txt'), 'staged\n');
  git(old, 'add', 'photo.txt');
  writeFileSync(join(old, 'photo.txt'), 'unstaged\n');
  writeFileSync(join(old, 'untracked.txt'), 'untracked\n');
  writeFileSync(join(old, '.git', 'MERGE_HEAD'), incoming + '\n');
  const oldSnapshot = () => ({
    main: git(old, 'rev-parse', 'refs/heads/main'),
    branch: git(old, 'rev-parse', 'refs/heads/' + BRANCH),
    index: readFileSync(join(old, '.git', 'index')),
    files: ['photo.txt', 'untracked.txt', '.git/MERGE_HEAD'].map((file) => readFileSync(join(old, file))),
    status: git(old, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'),
  });
  const preserved = oldSnapshot();

  git(root, 'clone', '-q', '--no-local', '--single-branch', '--branch', 'main', '--template=', origin, recovery);
  git(recovery, 'remote', 'add', 'mirror', mirror);
  git(recovery, 'config', 'user.name', 'Recovery Fixture');
  git(recovery, 'config', 'user.email', 'recovery@example.invalid');
  git(recovery, 'fetch', '-q', 'origin', 'refs/heads/' + BRANCH + ':refs/heads/' + BRANCH);
  ok(node(recovery, 'install-git-hooks.js'));
  git(recovery, 'worktree', 'add', '-q', source, BRANCH);
  const adopted = JSON.parse(
    ok(
      node(recovery, 'task-start.mjs', [
        '--adopt',
        source,
        '--host',
        'codex',
        '--chat',
        CHAT,
        '--deps',
        'none',
        '--json',
      ])
    )
  );
  expect(adopted).toMatchObject({ ok: true, adopted: true, branch: BRANCH, baseSha: incoming });
  const snapshot = {
    item: { code: TICKET, state: 'In progress', owner: ACTOR, attempt: staleAttempt ? 2 : 1 },
    events: [
      {
        id: 7,
        event: 'transition',
        fromState: 'Proposed',
        toState: 'Claimed',
        toOwner: ACTOR,
        actor: ACTOR,
      },
    ],
  };
  writeFileSync(
    adapter,
    `import assert from 'node:assert/strict';
export function createLandingAuthority(context) {
  assert.deepEqual(context, ${JSON.stringify({ ticket: TICKET, chatId: CHAT, branch: BRANCH })});
  const claim = ${JSON.stringify({ ticket: TICKET, actor: ACTOR, attempt: 1, claimEventId: 7, incoming, expectedCandidate: incoming, repositoryRoot: base })};
  let reads = 0;
  return {
    loadClaim: async (request) => {
      assert.deepEqual(request, ${JSON.stringify({ branch: BRANCH, incoming, chatId: CHAT })});
      return claim;
    },
    held: async () => ${JSON.stringify(unavailableHeld ? null : [])},
    read: async (ticket) => {
      assert.equal(ticket, ${JSON.stringify(TICKET)});
      const snapshot = ${JSON.stringify(snapshot)};
      if (++reads > 1 && ${raceAfterCas}) snapshot.item.attempt++;
      return snapshot;
    }
  };
}`
  );

  const options = {
    'main-sha': base,
    'incoming-sha': incoming,
    'tree-sha': tree,
    branch: BRANCH,
    chat: CHAT,
    ticket: TICKET,
    'source-worktree': source,
    'origin-digest': digest(origin),
    'mirror-digest': digest(mirror),
  };
  const land = (changes = {}, extraEnv = {}, flags = []) =>
    node(
      recovery,
      'recovery-land.mjs',
      [
        '--confirm-paid-actor',
        ...flags,
        ...Object.entries({ ...options, ...changes }).flatMap(([key, value]) => ['--' + key, value]),
      ],
      extraEnv
    );
  const assertPreserved = (remoteTip = base) => {
    expect(oldSnapshot()).toEqual(preserved);
    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remoteTip);
    expect(git(mirror, 'rev-parse', 'refs/heads/main')).toBe(base);
    expect(git(source, 'rev-parse', 'HEAD')).toBe(incoming);
    expect(git(source, '--no-optional-locks', 'status', '--porcelain=v1')).toBe('');
  };
  return { root, old, source, recovery, origin, mirror, base, incoming, tree, env, git, run, land, assertPreserved };
}

afterEach(() => {
  for (const { root, recovery } of roots.splice(0)) {
    try {
      thawCheckout({ cwd: recovery, gitDir: join(recovery, '.git') });
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32')('fenced recovery landing in an independent clone', () => {
  it('uses the ordinary protected CAS only after explicit confirmation on an unmanaged runtime', () => {
    const repo = fixture();
    const noAdapter = { PH_LANDING_FENCE_ADAPTER: '' };
    const defaultResult = repo.land({}, noAdapter);
    expect(defaultResult.status).toBe(2);
    expect(defaultResult.stderr).toContain('approved landing authority');
    expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    const result = repo.land({}, noAdapter, ['--confirm-ordinary-recovery']);
    expect(result.status, result.stderr + '\n' + result.stdout).toBe(0);
    expect(result.stdout).toContain('[main-landing:cas]');
    expect(result.stdout).not.toContain('[main-landing:fence]');
    const landed = repo.git(repo.recovery, 'rev-parse', 'refs/heads/main');
    expect(repo.git(repo.recovery, 'rev-list', '--parents', '-n', '1', landed)).toBe(
      [landed, repo.base, repo.incoming].join(' ')
    );
    expect(repo.git(repo.recovery, 'rev-parse', landed + '^{tree}')).toBe(repo.tree);
    repo.assertPreserved();
  });

  it('never downgrades a managed runtime even with explicit ordinary confirmation', () => {
    const repo = fixture();
    const result = repo.land({}, { PH_LANDING_REQUIRE_FENCE: '1', PH_LANDING_FENCE_ADAPTER: '' }, [
      '--confirm-ordinary-recovery',
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('runtime requires the managed landing fence');
    expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    repo.assertPreserved();
  });

  it('lands the exact reviewed two-parent/tree commit without touching old main or either remote', () => {
    const repo = fixture();
    const direct = repo.run(repo.recovery, 'git', ['update-ref', 'refs/heads/main', repo.incoming, repo.base]);
    expect(direct.status).not.toBe(0);
    expect(direct.stderr).toContain('main protection: direct updates');
    expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    const result = repo.land();
    expect(result.status, result.stderr + '\n' + result.stdout).toBe(0);
    expect(result.stdout).toContain('[main-landing:fence] {"status":"confirmed"');
    const landed = repo.git(repo.recovery, 'rev-parse', 'refs/heads/main');
    expect(repo.git(repo.recovery, 'rev-list', '--parents', '-n', '1', landed)).toBe(
      [landed, repo.base, repo.incoming].join(' ')
    );
    expect(repo.git(repo.recovery, 'rev-parse', landed + '^{tree}')).toBe(repo.tree);
    expect(repo.git(repo.recovery, 'show', '-s', '--format=%B', landed)).toContain('Branch: ' + BRANCH);
    expect(repo.git(repo.recovery, '--no-optional-locks', 'status', '--porcelain=v1')).toBe('');
    repo.assertPreserved();
  });

  it('refuses mismatched handoff pins before CAS', () => {
    const repo = fixture();
    for (const [changes, reason] of [
      [{ 'main-sha': 'f'.repeat(40) }, /local main differs/],
      [{ 'incoming-sha': 'f'.repeat(40) }, /adopted source does not match/],
      [{ 'tree-sha': 'f'.repeat(40) }, /adopted source does not match/],
      [{ branch: 'task/renamed' }, /adopted source does not match/],
      [{ chat: '223e4567-e89b-12d3-a456-426614174000' }, /source owner does not match/],
      [{ 'origin-digest': 'f'.repeat(64) }, /approved origin endpoint changed/],
    ]) {
      const result = repo.land(changes);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toMatch(reason);
      expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
      repo.assertPreserved();
    }
  });

  it('distinguishes a different endpoint whose path ends with a space', () => {
    const repo = fixture();
    const otherOrigin = repo.origin + ' ';
    repo.git(repo.root, 'clone', '-q', '--bare', '--no-local', '--branch', 'main', repo.origin, otherOrigin);
    repo.git(repo.recovery, 'remote', 'set-url', 'origin', otherOrigin);
    expect(repo.git(otherOrigin, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    const result = repo.land();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('approved origin endpoint changed');
    expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    repo.assertPreserved();
  });

  it.each(['url', 'pushurl'])('refuses multiple origin %s records before landing', (key) => {
    const repo = fixture();
    if (key === 'pushurl') repo.git(repo.recovery, 'config', '--add', 'remote.origin.pushurl', repo.origin);
    repo.git(repo.recovery, 'config', '--add', 'remote.origin.' + key, repo.mirror);
    const result = repo.land();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('approved origin endpoint changed');
    expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    repo.assertPreserved();
  });

  it('refuses a live canonical base advance even when local main still matches the old review', () => {
    const repo = fixture();
    // Only the disposable bare endpoint is advanced; the old clone is not used.
    const advance = join(repo.root, 'advance');
    repo.git(repo.root, 'clone', '-q', '--no-local', '--branch', 'main', repo.origin, advance);
    repo.git(advance, 'config', 'user.name', 'Other fixture');
    repo.git(advance, 'config', 'user.email', 'other@example.invalid');
    repo.git(advance, 'commit', '--allow-empty', '-qm', 'published meanwhile');
    repo.git(advance, 'push', '-q', 'origin', 'main');
    const moved = repo.git(advance, 'rev-parse', 'HEAD');
    const result = repo.land();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('canonical main moved');
    expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    repo.assertPreserved(moved);
  });

  it.each([
    [{ staleAttempt: true }, /stale-attempt/],
    [{ unavailableHeld: true }, /ancestry-unavailable/],
  ])('preserves refusals at the actual attempt-fence boundary %j', (fixtureOptions, reason) => {
    const repo = fixture(fixtureOptions);
    const result = repo.land();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toMatch(reason);
    expect(repo.git(repo.recovery, 'rev-parse', 'refs/heads/main')).toBe(repo.base);
    repo.assertPreserved();
  });

  it('preserves a landed commit if the authority changes before confirmation', () => {
    const repo = fixture({ raceAfterCas: true });
    const result = repo.land();
    expect(result.status, result.stderr + '\n' + result.stdout).toBe(2);
    expect(result.stdout).toContain('[main-landing:fence]');
    expect(result.stderr).toContain('Landing may have occurred');
    const landed = repo.git(repo.recovery, 'rev-parse', 'refs/heads/main');
    expect(landed).not.toBe(repo.base);
    expect(repo.git(repo.recovery, 'rev-parse', landed + '^{tree}')).toBe(repo.tree);
    repo.assertPreserved();
  });

  it('refuses inherited routing to the dirty old clone', () => {
    const repo = fixture();
    const result = repo.land({}, { GIT_DIR: join(repo.old, '.git') });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('clean repository-routing environment');
    repo.assertPreserved();
  });

  const pins = {
    mainSha: 'a'.repeat(40),
    incomingSha: 'b'.repeat(40),
    treeSha: 'c'.repeat(40),
    ticket: TICKET,
    chat: CHAT,
    branch: BRANCH,
    originDigest: 'a'.repeat(64),
    mirrorDigest: 'b'.repeat(64),
    sourceWorktree: join(tmpdir(), 'ph-recovery-no-source'),
    ordinary: true,
  };
  const noClone = join(tmpdir(), 'ph-recovery-no-clone');
  const routing = /clean repository-routing environment/;
  const pinned = /Full reviewed base, incoming and tree pins/;
  const original = /original ticket and native chat/;
  const branch = /original non-main branch/;
  const digests = /Distinct approved origin and mirror/;
  const authority = /absolute approved landing authority/;

  it.each([
    ['a routing variable', {}, { GIT_DIR: '.' }, routing],
    ['an inherited landing token', {}, { PH_LANDING_TOKEN: 'x' }, routing],
    ['an injected config key', {}, { GIT_CONFIG_KEY_0: 'core.hooksPath' }, routing],
    ['a short base pin', { mainSha: 'a'.repeat(7) }, {}, pinned],
    ['a ref as the incoming pin', { incomingSha: 'HEAD' }, {}, pinned],
    ['no tree pin', { treeSha: undefined }, {}, pinned],
    ['another ticket prefix', { ticket: 'PE-1' }, {}, original],
    ['a chat name', { chat: 'claude' }, {}, original],
    ['no branch', { branch: '' }, {}, branch],
    ['main as the branch', { branch: 'main' }, {}, branch],
    ['an option as the branch', { branch: '--force' }, {}, branch],
    ['a short digest', { originDigest: 'abc' }, {}, digests],
    ['one digest for both endpoints', { mirrorDigest: 'a'.repeat(64) }, {}, digests],
    ['a relative source', { sourceWorktree: 'source' }, {}, /Absolute adopted source/],
    ['ordinary mode on a managed runtime', {}, { PH_LANDING_REQUIRE_FENCE: '1' }, /requires the managed landing fence/],
    ['a ticketed landing with no authority', { ordinary: false }, {}, authority],
    ['a relative authority', { ordinary: false }, { PH_LANDING_FENCE_ADAPTER: 'authority.mjs' }, authority],
  ])('refuses %s from the arguments alone', (_name, changes, env, reason) => {
    expect(() => verifyRecoveryLanding({ ...pins, ...changes }, { cwd: noClone, env })).toThrow(reason);
  });

  it('reaches the filesystem with well-formed arguments, so each argument refusal is its own', () => {
    expect(() => verifyRecoveryLanding(pins, { cwd: noClone, env: {} })).toThrow(/ENOENT/);
  });

  it('needs the paid actor confirmation before it reads anything', () => {
    expect(() => main([], { cwd: noClone, env: {} })).toThrow(/confirmed paid actor/);
  });

  it('refuses a clone or adopted source that is not what the review saw', () => {
    const repo = fixture();
    const { git, recovery, source, base, incoming, tree } = repo;
    const gitDir = join(recovery, '.git');
    const sourceGitDir = git(source, 'rev-parse', '--absolute-git-dir');
    const reviewed = {
      ...pins,
      mainSha: base,
      incomingSha: incoming,
      treeSha: tree,
      originDigest: digest(repo.origin),
      mirrorDigest: digest(repo.mirror),
      sourceWorktree: source,
    };
    const verify = (changes = {}, cwd = recovery) =>
      verifyRecoveryLanding({ ...reviewed, ...changes }, { cwd, env: repo.env });
    expect(verify()).toMatchObject({ root: recovery });
    const refuses = (reason, { arrange = () => {}, changes, cwd, restore = () => {} }) => {
      const extra = arrange();
      expect(() => verify({ ...changes, ...extra }, cwd), String(reason)).toThrow(reason);
      restore();
    };
    const independent = /independent, registered main clone/;
    const mismatch = /adopted source does not match/;
    const unfinished = /preserve unfinished work/;

    refuses(independent, { cwd: source });
    refuses(independent, {
      arrange: () => void git(recovery, 'config', 'core.worktree', repo.root),
      restore: () => git(recovery, 'config', '--unset', 'core.worktree'),
    });
    for (const [key, value] of [
      ['ph.mainWorktreePath', recovery],
      ['ph.mainWorktreeGitDir', gitDir],
    ])
      refuses(independent, {
        arrange: () => void git(recovery, 'config', key, repo.root),
        restore: () => git(recovery, 'config', key, value),
      });
    const alternates = join(gitDir, 'objects', 'info', 'alternates');
    refuses(independent, {
      arrange: () => writeFileSync(alternates, join(repo.old, '.git', 'objects') + '\n'),
      restore: () => rmSync(alternates),
    });
    const shallow = join(gitDir, 'shallow');
    refuses(independent, {
      arrange: () => writeFileSync(shallow, base + '\n'),
      restore: () => rmSync(shallow),
    });
    const objects = join(gitDir, 'objects');
    const moved = join(repo.root, 'moved-objects');
    refuses(independent, {
      arrange: () => {
        renameSync(objects, moved);
        symlinkSync(moved, objects);
      },
      restore: () => {
        rmSync(objects);
        renameSync(moved, objects);
      },
    });
    refuses(/local main differs/, {
      arrange: () => void git(recovery, 'switch', '-qc', 'aside'),
      restore: () => git(recovery, 'switch', '-q', 'main'),
    });
    refuses(/branch validation failed/, { changes: { branch: 'task/bad..name' } });
    const inside = join(source, 'inside');
    refuses(mismatch, {
      arrange: () => {
        mkdirSync(inside);
        return { sourceWorktree: inside };
      },
      restore: () => rmSync(inside, { recursive: true }),
    });
    // The same branch, commit and tree, in a worktree that shares another repository's objects and refs.
    const other = join(repo.root, 'other-clone');
    const foreign = join(repo.root, 'foreign-source');
    refuses(mismatch, {
      arrange: () => {
        git(repo.root, 'clone', '-q', '--no-local', '--template=', '--branch', BRANCH, repo.origin, other);
        git(other, 'switch', '-qc', 'aside');
        git(other, 'worktree', 'add', '-q', foreign, BRANCH);
        return { sourceWorktree: foreign };
      },
    });
    const merge = join(sourceGitDir, 'MERGE_HEAD');
    refuses(unfinished, {
      arrange: () => writeFileSync(merge, base + '\n'),
      restore: () => rmSync(merge),
    });
    const stray = join(source, 'stray.txt');
    refuses(unfinished, {
      arrange: () => writeFileSync(stray, 'unreviewed\n'),
      restore: () => rmSync(stray),
    });
    refuses(/reviewed ancestry failed/, {
      arrange: () => {
        const orphan = git(source, 'commit-tree', tree, '-m', 'unrelated history');
        git(source, 'reset', '-q', '--hard', orphan);
        return { incomingSha: orphan };
      },
      restore: () => git(source, 'reset', '-q', '--hard', incoming),
    });
    refuses(/approved mirror endpoint changed/, {
      arrange: () => void git(recovery, 'config', 'remote.mirror.pushurl', repo.origin),
      restore: () => git(recovery, 'config', '--unset', 'remote.mirror.pushurl'),
    });
    const twoLines = repo.origin + '\n' + repo.mirror;
    refuses(/approved origin endpoint changed/, {
      arrange: () => {
        git(recovery, 'config', 'remote.origin.url', twoLines);
        return { originDigest: digest(twoLines) };
      },
      restore: () => git(recovery, 'config', 'remote.origin.url', repo.origin),
    });
    const gone = join(repo.root, 'gone.git');
    refuses(/live canonical main read failed/, {
      arrange: () => {
        git(recovery, 'config', 'remote.origin.url', gone);
        return { originDigest: digest(gone) };
      },
      restore: () => git(recovery, 'config', 'remote.origin.url', repo.origin),
    });

    expect(verify()).toMatchObject({ root: recovery });
    repo.assertPreserved();
  });
});
