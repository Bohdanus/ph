import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decide, failureExcerpt, main, parseArgs } from '../mirror-ff.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ok = { clean: true, head: B, target: B, mirrorMain: A, mirrorIsAncestor: true, onOrigin: true };

describe('decide', () => {
  it('pushes a fast-forward from a clean checkout at the target', () => {
    expect(decide(ok)).toEqual({ action: 'push', reason: 'fast-forward' });
  });

  it('does nothing when the mirror is already there', () => {
    expect(decide({ ...ok, mirrorMain: B }).action).toBe('noop');
  });

  it('refuses a dirty tree, because the hook would test uncommitted files', () => {
    expect(decide({ ...ok, clean: false })).toMatchObject({
      action: 'refuse',
      reason: expect.stringContaining('not clean'),
    });
  });

  it('refuses when HEAD is not the target, naming both', () => {
    const decision = decide({ ...ok, head: A });
    expect(decision.action).toBe('refuse');
    expect(decision.reason).toContain('aaaaaaaaa');
    expect(decision.reason).toContain('bbbbbbbbb');
  });

  it('refuses when the mirror holds commits the target lacks', () => {
    expect(decide({ ...ok, mirrorIsAncestor: false })).toMatchObject({
      action: 'refuse',
      reason: expect.stringContaining('land them on origin first'),
    });
  });

  it('refuses a target that origin does not contain, so a local unpushed commit never reaches the mirror', () => {
    expect(decide({ ...ok, onOrigin: false })).toMatchObject({
      action: 'refuse',
      reason: expect.stringContaining('not contained in origin/main'),
    });
  });

  it('refuses a short or missing target and a remote without main', () => {
    expect(decide({ ...ok, target: 'abc123' }).action).toBe('refuse');
    expect(decide({ ...ok, mirrorMain: null }).action).toBe('refuse');
  });
});

describe('failureExcerpt', () => {
  it('keeps the lines that name a failure and drops the rest, colour codes included', () => {
    const output = [
      'lots of progress',
      ' \u001b[41m FAIL \u001b[49m src/a.test.ts > does a thing',
      'AssertionError: expected 1 to be 2',
      'more progress',
      'error: failed to push some refs',
    ].join('\n');
    expect(failureExcerpt(output)).toBe(
      [
        'FAIL  src/a.test.ts > does a thing',
        'AssertionError: expected 1 to be 2',
        'error: failed to push some refs',
      ].join('\n')
    );
  });

  it('de-duplicates and bounds the excerpt', () => {
    const output = Array.from({ length: 100 }, (_, i) => `FAIL test ${i % 40}`).join('\n');
    expect(failureExcerpt(output).split('\n')).toHaveLength(25);
  });

  it('is empty when nothing matches', () => {
    expect(failureExcerpt('all good\n')).toBe('');
  });
});

describe('parseArgs', () => {
  it('reads the options and refuses what it does not know', () => {
    expect(parseArgs(['--sha', A, '--remote', 'm', '--dry-run'])).toEqual({ sha: A, remote: 'm', dryRun: true });
    expect(() => parseArgs(['--force'])).toThrow(/unknown argument/);
    expect(() => parseArgs(['--remote', 'a b'])).toThrow(/plain remote name/);
    expect(() => parseArgs(['--remote', 'origin'])).toThrow(/origin is canonical/);
  });
});

/** A fake git keyed by the leading subcommand words; records every call. */
function fakeGit({
  status = '',
  head = B,
  origin = B,
  mirror = A,
  ancestor = true,
  onOrigin = true,
  push = { status: 0, stdout: '', stderr: '' },
  mirrorTree = 't1',
  targetTree = 't1',
} = {}) {
  const calls = [];
  const git = (args, env) => {
    calls.push({ args, env });
    const [cmd, a1, a2] = args;
    const reply = (stdout = '', code = 0) => ({ status: code, stdout, stderr: '' });
    if (cmd === 'fetch') return reply();
    if (cmd === 'status') return reply(status);
    if (cmd === 'push') return push;
    if (cmd === 'merge-base') return reply('', (args.at(-1) === 'origin/main' ? onOrigin : ancestor) ? 0 : 1);
    if (cmd === 'rev-parse') {
      const ref = args.at(-1);
      if (ref === 'HEAD') return reply(`${head}\n`);
      if (ref === 'origin/main') return reply(`${origin}\n`);
      if (ref === 'mirror/main') return mirror === null ? reply('', 1) : reply(`${mirror}\n`);
      if (ref === 'mirror/main^{tree}') return reply(`${mirrorTree}\n`);
      if (ref.endsWith('^{tree}')) return reply(`${targetTree}\n`);
    }
    return reply('', 1);
  };
  return { git, calls };
}

const readyGuard = {
  lease: async () => ({ ok: true, release: async () => {} }),
  waitForCi: async () => ({ outcome: 'READY' }),
};

describe('main', () => {
  let lines;
  beforeEach(() => {
    lines = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (lines.push(String(chunk).trim()), true));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());

  it('pushes the exact sha with a keepalive and reports identical trees in one line', async () => {
    const { git, calls } = fakeGit();
    expect(await main([], git, { guard: readyGuard })).toBe(0);
    const push = calls.find((call) => call.args[0] === 'push');
    expect(push.args).toEqual(['push', 'mirror', `${B}:refs/heads/main`]);
    expect(push.env.GIT_SSH_COMMAND).toContain('ServerAliveInterval');
    expect(lines).toEqual([`mirror/main ${A.slice(0, 9)}..${B.slice(0, 9)} pushed; trees identical`]);
  });

  it('never pushes on --dry-run, from a dirty tree, or from the wrong head', async () => {
    for (const [argv, setup] of [
      [['--dry-run'], {}],
      [[], { status: ' M file' }],
      [[], { head: A }],
    ]) {
      const { git, calls } = fakeGit(setup);
      await main(argv, git, { guard: readyGuard });
      expect(calls.some((call) => call.args[0] === 'push')).toBe(false);
    }
  });

  it('never pushes a --sha that origin does not contain', async () => {
    const { git, calls } = fakeGit({ onOrigin: false });
    expect(await main(['--sha', B], git, { guard: readyGuard })).toBe(1);
    expect(lines[0]).toMatch(/^refused: .*not contained in origin\/main/);
    expect(calls.some((call) => call.args[0] === 'push')).toBe(false);
  });

  it('exits 1 with a refusal when the mirror is not an ancestor', async () => {
    const { git } = fakeGit({ ancestor: false });
    expect(await main([], git, { guard: readyGuard })).toBe(1);
    expect(lines[0]).toMatch(/^refused: .*not an ancestor/);
  });

  it('prints only the failing lines when the push hook fails', async () => {
    const noise = `${'progress\n'.repeat(500)} FAIL src/x.test.ts > broke\nerror: failed to push some refs\n`;
    const { git } = fakeGit({ push: { status: 1, stdout: noise, stderr: '' } });
    expect(await main([], git, { guard: readyGuard })).toBe(1);
    expect(lines.join('\n')).toContain('FAIL src/x.test.ts > broke');
    expect(lines.join('\n')).not.toContain('progress');
  });

  it('fails when the trees differ after the push', async () => {
    const { git } = fakeGit({ mirrorTree: 't1', targetTree: 't2' });
    expect(await main([], git, { guard: readyGuard })).toBe(1);
    expect(lines.at(-1)).toContain('DIFFER');
  });

  it('says it is already there without pushing', async () => {
    const { git, calls } = fakeGit({ mirror: B });
    expect(await main([], git, { guard: readyGuard })).toBe(0);
    expect(lines[0]).toBe(`mirror/main already at ${B.slice(0, 9)}`);
    expect(calls.some((call) => call.args[0] === 'push')).toBe(false);
  });
  describe('publication guard (PEWORK-268)', () => {
    const pushes = (calls) => calls.filter((call) => call.args[0] === 'push').length;

    it('another publication holds the lease: BUSY, exit 75, no CI read, no push', async () => {
      const { git, calls } = fakeGit();
      const guard = {
        lease: async () => ({ ok: false, reason: 'another publication request holds the lease' }),
        waitForCi: vi.fn(),
      };
      expect(await main([], git, { guard })).toBe(75);
      expect(guard.waitForCi).not.toHaveBeenCalled();
      expect(pushes(calls)).toBe(0);
      expect(lines.join('\n')).toMatch(/BUSY/);
    });

    it('CI busy, unregistered or unreadable: DEFERRED, exit 75, no push, lease released', async () => {
      const { git, calls } = fakeGit();
      const release = vi.fn(async () => {});
      const guard = {
        lease: async () => ({ ok: true, release }),
        waitForCi: async () => ({ outcome: 'DEFERRED', reason: 'CI was not proven idle' }),
      };
      expect(await main([], git, { guard })).toBe(75);
      expect(pushes(calls)).toBe(0);
      expect(release).toHaveBeenCalledTimes(1);
      expect(lines.join('\n')).toMatch(/DEFERRED/);
    });

    it('already delivered: exit 0 without leasing or reading CI (no guard work at all)', async () => {
      const { git, calls } = fakeGit({ mirror: B });
      const guard = { lease: vi.fn(), waitForCi: vi.fn() };
      expect(await main([], git, { guard })).toBe(0);
      expect(guard.lease).not.toHaveBeenCalled();
      expect(guard.waitForCi).not.toHaveBeenCalled();
      expect(pushes(calls)).toBe(0);
    });

    it('the mirror moves during the CI wait: DEFERRED, never a stale push', async () => {
      let tip = A;
      const { git: inner, calls } = fakeGit();
      const git = (args, env) =>
        args[0] === 'rev-parse' && args.at(-1) === 'mirror/main'
          ? { status: 0, stdout: `${tip}\n`, stderr: '' }
          : inner(args, env);
      const guard = {
        lease: async () => ({ ok: true, release: async () => {} }),
        waitForCi: async () => {
          tip = 'c'.repeat(40);
          return { outcome: 'READY' };
        },
      };
      expect(await main([], git, { guard })).toBe(75);
      expect(calls.filter((call) => call.args[0] === 'push')).toEqual([]);
    });
  });
});
