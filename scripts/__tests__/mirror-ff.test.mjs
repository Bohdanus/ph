import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decide, main, parseArgs } from '../mirror-ff.mjs';
import { OUTCOME } from '../lib/publication-guard.mjs';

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

describe('parseArgs', () => {
  it('reads the options and refuses what it does not know', () => {
    expect(parseArgs(['--sha', A, '--remote', 'mirror', '--dry-run'])).toEqual({
      sha: A,
      remote: 'mirror',
      dryRun: true,
    });
    expect(() => parseArgs(['--remote', 'm'])).toThrow(/can only be mirror/);
    expect(() => parseArgs(['--force'])).toThrow(/unknown argument/);
    expect(() => parseArgs(['--remote', 'a b'])).toThrow(/plain remote name/);
    expect(() => parseArgs(['--remote', 'origin'])).toThrow(/origin is canonical/);
  });
});

/** A fake git keyed by the leading subcommand words; records every call. */
function fakeGit({ status = '', head = B, origin = B, mirror = A, ancestor = true, onOrigin = true } = {}) {
  const calls = [];
  const git = (args) => {
    calls.push({ args });
    const [cmd] = args;
    const reply = (stdout = '', code = 0) => ({ status: code, stdout, stderr: '' });
    if (cmd === 'fetch') return reply();
    if (cmd === 'remote') return reply(`${args.at(-1)}-url\n`);
    if (cmd === 'ls-remote' && args[1] === '--get-url') return reply(`${args.at(-1)}\n`);
    if (cmd === 'ls-remote' && args[1] === '--exit-code') {
      return reply(`${args[3] === 'origin-url' ? (onOrigin ? origin : A) : mirror}\trefs/heads/main\n`);
    }
    if (cmd === 'status') return reply(status);
    if (cmd === 'merge-base') {
      const isOriginCheck = args[2] === B && args[3] === A;
      return reply('', (isOriginCheck ? onOrigin : ancestor) ? 0 : 1);
    }
    if (cmd === 'rev-parse') {
      const ref = args.at(-1);
      if (ref === 'HEAD') return reply(`${head}\n`);
      if (ref === 'origin/main') return reply(`${origin}\n`);
      if (ref === 'mirror/main') return mirror === null ? reply('', 1) : reply(`${mirror}\n`);
    }
    return reply('', 1);
  };
  return { git, calls };
}

const published = () =>
  vi.fn(async (sha) => ({
    outcome: OUTCOME.PUBLISHED,
    sha,
    priorMirrorSha: A,
    pushes: { origin: 0, mirror: 1 },
    reason: '',
  }));

describe('main', () => {
  let lines;
  beforeEach(() => {
    lines = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (lines.push(String(chunk).trim()), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (lines.push(String(chunk).trim()), true));
  });
  afterEach(() => vi.restoreAllMocks());

  it('hands the exact sha to the publisher and never pushes itself (PEWORK-410)', async () => {
    const { git, calls } = fakeGit();
    const publish = published();
    expect(await main([], git, { publish })).toBe(0);
    expect(publish.mock.calls).toEqual([[B, { requireOrigin: true }]]);
    expect(calls.some((call) => call.args[0] === 'push')).toBe(false);
    expect(lines.join('\n')).toContain('PUBLISHED');
    expect(lines).toContain(`pre-push mirror/main: ${A}`);
  });

  it('never publishes on --dry-run, from a dirty tree, or from the wrong head', async () => {
    for (const [argv, setup] of [
      [['--dry-run'], {}],
      [[], { status: ' M file' }],
      [[], { head: A }],
    ]) {
      const { git } = fakeGit(setup);
      const publish = published();
      await main(argv, git, { publish });
      expect(publish).not.toHaveBeenCalled();
    }
  });

  it('never publishes a --sha that origin does not contain', async () => {
    const { git } = fakeGit({ onOrigin: false });
    const publish = published();
    expect(await main(['--sha', B], git, { publish })).toBe(1);
    expect(lines[0]).toMatch(/^refused: .*not contained in origin\/main/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('exits 1 with a refusal when the mirror is not an ancestor', async () => {
    const { git } = fakeGit({ ancestor: false });
    const publish = published();
    expect(await main([], git, { publish })).toBe(1);
    expect(lines[0]).toMatch(/^refused: .*not an ancestor/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses a no-op if the push endpoint moves during its fetch', async () => {
    const { git } = fakeGit({ mirror: B });
    const movingGit = (args) => {
      if (args[0] === 'fetch' && args.includes('mirror-url')) moved = true;
      if (moved && args[0] === 'ls-remote' && args[1] === '--exit-code' && args[3] === 'mirror-url') {
        return { status: 0, stdout: A + '\trefs/heads/main\n', stderr: '' };
      }
      return git(args);
    };
    let moved = false;
    const publish = published();
    expect(await main([], movingGit, { publish })).toBe(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns a verified no-op without starting a publication', async () => {
    const { git } = fakeGit({ mirror: B });
    const publish = published();
    expect(await main([], git, { publish })).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    expect(lines[0]).toBe(`mirror/main already at ${B.slice(0, 9)}`);
  });

  it.each([
    [OUTCOME.BUSY, 75],
    [OUTCOME.DEFERRED, 75],
    [OUTCOME.MIRROR_PENDING, 75],
    [OUTCOME.RECONCILE, 1],
  ])('passes a %s publisher outcome on as exit %i', async (outcome, exit) => {
    const { git } = fakeGit();
    const publish = async (sha) => ({ outcome, sha, reason: 'why', pushes: { origin: 0, mirror: 0 } });
    expect(await main([], git, { publish })).toBe(exit);
    expect(lines.join('\n')).toContain(outcome);
  });

  it('reports a publisher error and exits 1', async () => {
    const { git } = fakeGit();
    const publish = async () => {
      throw new Error('the push gate failed with exit 1');
    };
    expect(await main([], git, { publish })).toBe(1);
    expect(lines.join('\n')).toContain('publish-main: the push gate failed');
  });
});
