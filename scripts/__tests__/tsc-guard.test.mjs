import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

/**
 * This file's budget, and the reason it is not Vitest's default 5s.
 *
 * Like the other spawn-heavy suites here, this one is bounded by what it launches rather
 * than by anything it computes: `tscRun` below is a `spawnSync` of the real `tsc` binary,
 * and the tests that matter most — the ones proving the guard refuses `--noCheck` and
 * still reaches a real compiler — cannot be faked, because a fake compiler exiting 0 is
 * exactly what they exist to catch.
 *
 * A Windows full-gate run took 23s for a real-bin `--noCheck` probe. 30s leaves
 * headroom for that measured cost. Unlike the sibling suites, this work also GROWS —
 * the slow test runs `tsc -b` over this repository, so every file added to the project
 * makes it slower, and a budget set today is a budget that erodes.
 *
 * What is deliberately NOT claimed: any contention factor. A full 266-file run was
 * measured against the sibling suites and came out FASTER per test than the small-file
 * run, so "a full run is N times slower" is not a thing this suite can currently support.
 *
 * A BUDGET, not a threshold: it cannot turn a failing assertion green, it only decides
 * how long a test may run before the harness reports it, and no assertion below changed.
 * Its cost is that a genuinely hung compiler takes 30s to be reported.
 *
 * `scripts/__tests__/suite-budgets.test.mjs` is the tripwire for this line, and it
 * DERIVES which suites in that directory need a budget rather than being told — which is
 * how this file came to be included after being missed once.
 */
vi.setConfig({ testTimeout: 30_000 });

/**
 * The guard is only as good as its own installation, so these tests check two
 * different things and both matter:
 *
 *  1. the RULES — which invocations are refused — with no process and no
 *     project, so the decision table is testable in milliseconds;
 *  2. the INSTALLATION — that the file `npx tsc` actually resolves to is the
 *     guard and not npm's plain symlink.
 *
 * (2) is the one that cannot be asserted by reading the source. npm deletes the
 * link on `rebuild`, `update`, `dedupe`, `prune` and `audit fix` without
 * re-running `prepare`, so the guard can be absent while everything in the tree
 * still looks correct. A test that only covered the rules would stay green
 * through exactly that, and the trap would be silently reopened.
 */

const GUARD = join(import.meta.dirname, '..', 'tsc-guard.mjs');
const INSTALLER = join(import.meta.dirname, '..', 'install-tsc-guard.mjs');
const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

/**
 * The bin directory that would actually answer `tsc` from inside this checkout.
 *
 * Walks ancestors the way npm does rather than assuming `node_modules` is right
 * here, because most worktrees in this repository have no `node_modules` of
 * their own and resolve the parent checkout's instead. Asserting on a path that
 * does not exist in a worktree would fail the test for a reason that has nothing
 * to do with the guard.
 */
function resolveBinDir() {
  let dir = REPO_ROOT;
  for (;;) {
    const candidate = join(dir, 'node_modules', '.bin');
    if (existsSync(join(candidate, process.platform === 'win32' ? 'tsc.cmd' : 'tsc'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const BIN_DIR = resolveBinDir();
const TSC_BIN = BIN_DIR ? join(BIN_DIR, process.platform === 'win32' ? 'tsc.cmd' : 'tsc') : null;
const TSC_POWERSHELL_BIN = BIN_DIR ? join(BIN_DIR, 'tsc.ps1') : null;
const TSC_NODE_BIN = BIN_DIR ? join(BIN_DIR, 'tsc') : null;

/**
 * The checkout that OWNS the resolved bin directory.
 *
 * Not always this one. When a worktree has no `node_modules` of its own the
 * ancestor walk lands in the parent checkout, and then the guard that will
 * actually run, the compiler it delegates to, and the file `npx` resolves are
 * all the PARENT's. Comparing this checkout's guard against the parent's bin
 * entry fails on two files that are both correct — a review found exactly that,
 * red in 36 of this repository's 59 worktrees, every one of which has a working
 * guard. So expectations are derived from the OWNER, not from here.
 */
const OWNER_ROOT = BIN_DIR ? resolve(realpathSync(BIN_DIR), '..', '..') : null;
const OWNER_GUARD = OWNER_ROOT ? join(OWNER_ROOT, 'scripts', 'tsc-guard.mjs') : null;

/** The real compiler, reached past the guard on purpose, by two tests. */
const REAL_COMPILER = OWNER_ROOT ? join(OWNER_ROOT, 'node_modules', 'typescript', 'bin', 'tsc') : null;

/**
 * Whether the resolved bin directory belongs to THIS checkout.
 *
 * `resolveBinDir` walks up, because most worktrees here have no `node_modules`
 * of their own and resolve the parent checkout's — which is the correct answer
 * for every read-only assertion, since it is the link npm and npx would use.
 *
 * It is the WRONG answer for anything that writes. A test that plants a broken
 * link at an ancestor's `.bin/tsc` edits a checkout this session does not own,
 * and the repair cannot reach it either: `install()` resolves its own REPO_ROOT,
 * so a worktree's installer will not repair the parent's bin. That happened
 * here — a momentarily-dangling worktree link sent `resolveBinDir` walking, the
 * test planted into the shared main checkout, and main was left with no working
 * `tsc` at all until an install repaired it.
 */
function checkoutOwnsBinDir(repoRoot, binDir) {
  if (!binDir) return false;
  const physicalRepoRoot = realpathSync(repoRoot);
  const physicalBinDir = realpathSync(binDir);
  return physicalBinDir.startsWith(`${physicalRepoRoot}${sep}`);
}

const OWNS_BIN_DIR = checkoutOwnsBinDir(REPO_ROOT, BIN_DIR);

function runBin(args) {
  if (process.platform === 'win32') {
    return spawnSync(TSC_BIN, args, { encoding: 'utf8', cwd: REPO_ROOT, shell: true });
  }
  return spawnSync(process.execPath, [TSC_BIN, ...args], { encoding: 'utf8', cwd: REPO_ROOT });
}

function runNodeBin(args) {
  return spawnSync(process.execPath, [TSC_NODE_BIN, ...args], { encoding: 'utf8', cwd: REPO_ROOT });
}

describe('the tsc guard: which invocations it refuses', () => {
  it('refuses the invocation that type-checks nothing', async () => {
    const { decide } = await import(GUARD);
    // The whole reason this exists: no arguments, and the --noEmit spelling an
    // agent reaches for. Both read as a typecheck and check zero files.
    for (const argv of [[], ['--noEmit'], ['-p', 'tsconfig.json'], ['--pretty', 'false']]) {
      expect(decide(argv).action, `tsc ${argv.join(' ')} must not be allowed to report a pass`).toBe('reject');
    }
  });

  it('allows build mode in every spelling, anywhere in the argument list', async () => {
    const { decide, isBuildMode } = await import(GUARD);
    // `-b` last, because `tsc -b --listFiles` is what CI runs and `tsc --build`
    // is the long form; a guard that only tested argv[0] would refuse both.
    for (const argv of [
      ['-b'],
      ['--build'],
      ['-b', '--listFiles'],
      ['--listFiles', '-b'],
      ['-b', 'tsconfig.app.json'],
    ]) {
      expect(isBuildMode(argv), `tsc ${argv.join(' ')} is the authoritative check`).toBe(true);
      expect(decide(argv).action).toBe('delegate');
    }
  });

  it('allows build mode however TypeScript spells it, which is case-insensitively', async () => {
    const { decide, isBuildMode } = await import(GUARD);
    // A review found `-b`/`--build` asserted as "the only two spellings", which
    // is false: TypeScript matches its own options case-insensitively, and the
    // real compiler exits 0 on `tsc -B` and on `--Build`. The guard was refusing
    // real build commands - the opposite failure, but a failure.
    for (const flag of ['-b', '-B', '--build', '--Build', '--BUILD']) {
      expect(isBuildMode([flag, 'tsconfig.node.json']), `tsc ${flag} is a real build`).toBe(true);
      expect(decide([flag, 'tsconfig.node.json']).action).toBe('delegate');
    }
  });

  it('still allows the flags that print something, so the documented evidence still reproduces', async () => {
    const { decide } = await import(GUARD);
    // `docs/TESTING.md` quotes `--showConfig` as the proof that the root project
    // is empty. A guard that blocked it would make that evidence unreproducible
    // and teach the wrong lesson; none of these type-check a file, and all of
    // them print, so none can be mistaken for a green result.
    for (const argv of [['--showConfig', '-p', 'tsconfig.json'], ['--help'], ['--version'], ['-v']]) {
      expect(decide(argv).action, `tsc ${argv.join(' ')} prints, it does not check`).toBe('delegate');
    }
  });

  it('refuses --noCheck, which is a build that type-checks nothing', async () => {
    const { decide } = await import(GUARD);
    // Found by a review, and the same shape as the `--all` hole one level down:
    // `--noCheck` is a BUILD-mode flag, so it can never reach the inspection
    // whitelist, and `tsc -b --noCheck` exits 0 having checked nothing. The
    // real-compiler control for it is the test below.
    for (const argv of [
      ['-b', '--noCheck'],
      ['--build', '--noCheck'],
      ['-b', '--force', '--noCheck'],
    ]) {
      expect(decide(argv).action, `tsc ${argv.join(' ')} must not report a pass it never checked`).toBe('reject');
    }
  });

  it('refuses --noCheck in every spelling the compiler accepts (PEWORK-1825)', async () => {
    const { decide } = await import(GUARD);
    // TypeScript drops one or two leading dashes and lowercases the rest before it looks an option up, so each
    // of these switches checking off exactly as `--noCheck` does.
    for (const flag of ['--nocheck', '--NOCHECK', '--NoCheck', '-noCheck', '-nocheck']) {
      expect(decide(['-b', flag]).action, `tsc -b ${flag} checks nothing`).toBe('reject');
      expect(decide([flag, '--build']).action, `tsc ${flag} --build checks nothing`).toBe('reject');
    }
  });

  it('refuses a response file, whose options the guard cannot see (PEWORK-1825)', async () => {
    const { decide } = await import(GUARD);
    // TypeScript reads more arguments from `@file` wherever it appears, so one can carry `--noCheck`.
    for (const argv of [
      ['-b', '@args.txt'],
      ['@args.txt', '-b'],
      ['--build', 'tsconfig.app.json', '@args.txt'],
      ['--version', '@args.txt'],
    ]) {
      expect(decide(argv).action, `tsc ${argv.join(' ')} can hide any flag`).toBe('reject');
    }
  });

  it('refuses --all, which reads like "show options" and type-checks nothing', async () => {
    const { decide } = await import(GUARD);
    // Added because a review found this whitelisted on the strength of its name:
    // `tsc --all` prints nineteen kilobytes of compiler options and exits 0
    // having checked no file, which is the guard's own threat model reached
    // through the guard. `tsc -b --all` is TS5094, so nothing real is lost.
    expect(decide(['--all']).action, 'exits 0 and checks nothing, so it must not be a way through').toBe('reject');
    expect(decide(['--all', '--watch']).action).toBe('reject');
  });

  it('names a command that works, so a refusal is a redirect', async () => {
    const { run } = await import(GUARD);
    const err = [];
    const codes = [];
    const result = run(['--noEmit'], { err: { write: (chunk) => err.push(chunk) }, exit: (code) => codes.push(code) });
    expect(result.delegated).toBe(false);
    expect(codes, 'a refusal must fail the command, not warn and continue').toEqual([1]);
    const text = err.join('');
    expect(text, 'it says the whole run checked nothing').toMatch(/ZERO files/);
    expect(text, 'it names the authoritative command').toContain('npm run tsc');
    expect(text, 'and the narrow one, so nothing legitimate is lost').toContain('npx tsc -b tsconfig.app.json');
  });
});

describe('the tsc guard: it is actually installed', () => {
  it('finds a bin directory, and says plainly when it cannot', () => {
    // Not a skip: a checkout with no `node_modules` anywhere above it has no
    // `tsc` to guard, and every test below would be measuring nothing. Failing
    // here names that as the reason, which a silent skip would not. An earlier
    // version's comment promised to "skip" while the assertion failed, which is
    // the gap this wording closes.
    expect(
      BIN_DIR,
      'no node_modules/.bin/tsc in this checkout or any ancestor — run `npm install`, and the tests below are meaningless until you do'
    ).not.toBeNull();
  });

  it('is the file npx tsc resolves to, not the plain npm symlink', () => {
    // THE tripwire. This is the assertion that turns "the guard was silently
    // removed by npm rebuild" from a red herring into a red test.
    //
    // Compared against the OWNER's guard, not this checkout's: in a worktree
    // with no `node_modules` those are two different, both-correct files, and
    // comparing them made this red in 36 of 59 worktrees.
    if (process.platform === 'win32') {
      expect(readFileSync(TSC_BIN, 'utf8')).toContain('..\\..\\scripts\\tsc-guard.mjs');
      expect(readFileSync(TSC_POWERSHELL_BIN, 'utf8')).toContain('..\\..\\scripts\\tsc-guard.mjs');
      expect(readFileSync(TSC_NODE_BIN, 'utf8')).toContain('tsc-guard.mjs');
      expect(runNodeBin(['--noEmit']).status).not.toBe(0);
    } else {
      expect(lstatSync(TSC_BIN).isSymbolicLink(), 'the guard is a link into scripts/, not a generated copy').toBe(true);
      expect(realpathSync(TSC_BIN), 'and it points at the reviewed guard, byte for byte').toBe(
        realpathSync(OWNER_GUARD)
      );
    }
  });

  it('exits non-zero and says why, so a zero-file check cannot read as a pass', () => {
    const result = runBin([]);
    expect(result.status, 'a bare tsc must fail rather than exit 0 on nothing').not.toBe(0);
    expect(result.stderr).toMatch(/ZERO files/);
    expect(result.stderr, 'and it names the command that works instead').toContain('npm run tsc');
  });

  it('refuses --noEmit through the real bin, which is the spelling agents use', () => {
    const result = runBin(['--noEmit']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/refusing to run without build mode/);
  });

  it('refuses --all, and refuses it because the real compiler really does exit 0', () => {
    // The end-to-end version of the decision-table test above, and the control
    // that keeps the rule honest. It runs the REAL compiler — deliberately past
    // the guard, which is the only way to observe it — over a throwaway project
    // holding a genuine type error. If a future TypeScript makes `--all` really
    // type-check, this goes red and the rule above can be relaxed with evidence
    // rather than on a reading of the flag's name.
    const dir = mkdtempSync(join(tmpdir(), 'tsc-all-probe-'));
    try {
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { noEmit: true, strict: true }, include: ['bad.ts'] })
      );
      writeFileSync(join(dir, 'bad.ts'), 'export const bad: number = "not a number";\n');

      const real = spawnSync(process.execPath, [REAL_COMPILER, '--all', '-p', dir], { encoding: 'utf8' });
      expect(real.status, 'the real compiler exits 0 on a broken project, which is the hole').toBe(0);
      expect(real.stdout + real.stderr, 'and never mentions the error, so it checked nothing').not.toMatch(/TS\d+/);

      // And the guard, asked the same question, says no.
      expect(runBin(['--all']).status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Three compiler subprocesses can exceed the default timeout under full-suite worker contention.
  it('refuses --noCheck through the real bin, proven against a planted type error', () => {
    // The end-to-end control for the decision-table rule above, and the reason
    // that rule exists: `-b --noCheck` is a REAL build-mode invocation, so the
    // decision table is the only thing standing between it and a caller. Without
    // a real error to check, "it refuses" and "it checked nothing anyway" look
    // identical, which is the whole failure being guarded against.
    const dir = mkdtempSync(join(tmpdir(), 'tsc-nocheck-probe-'));
    try {
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { noEmit: true, strict: true }, include: ['bad.ts'] })
      );
      writeFileSync(join(dir, 'bad.ts'), 'export const bad: number = "not a number";\n');

      const real = spawnSync(process.execPath, [REAL_COMPILER, '-b', '--noCheck', dir], { encoding: 'utf8' });
      expect(real.status, 'the real compiler exits 0 on a broken project, which is the hole').toBe(0);
      expect(real.stdout + real.stderr, 'and never mentions the error, so it checked nothing').not.toMatch(/TS\d+/);

      // The same project, asked properly, does fail - so the error is real.
      const honest = spawnSync(process.execPath, [REAL_COMPILER, '-b', dir], { encoding: 'utf8' });
      expect(honest.status, 'and the same build without --noCheck catches it').not.toBe(0);

      // And the guard, asked the --noCheck question, says no.
      expect(runBin(['-b', '--noCheck']).status).not.toBe(0);

      for (const flag of ['--nocheck', '-NOCHECK']) {
        const variant = spawnSync(process.execPath, [REAL_COMPILER, '-b', flag, dir], { encoding: 'utf8' });
        expect(variant.status, `the real compiler accepts ${flag} and checks nothing`).toBe(0);
        const guarded = runBin(['-b', flag, dir]);
        expect(guarded.status, `so the guard refuses ${flag}`).not.toBe(0);
        expect(guarded.stderr).toMatch(/refusing to run without build mode/);
      }

      const response = `@${join(dir, 'args.txt')}`;
      writeFileSync(join(dir, 'args.txt'), '--noCheck\n');
      const hidden = spawnSync(process.execPath, [REAL_COMPILER, '-b', response, dir], { encoding: 'utf8' });
      expect(hidden.status, 'the real compiler takes --noCheck from a response file').toBe(0);
      const refused = runBin(['-b', response, dir]);
      expect(refused.status, 'so the guard refuses the response file').not.toBe(0);
      expect(refused.stderr).toMatch(/response file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('still reaches the real compiler in build mode', () => {
    // Delegation is the half that must not regress: a guard that refused
    // everything would pass every test above while making the repository
    // untypecheckable. `--help` under build mode prints the compiler's own
    // version banner, so this proves the hand-off end to end without running a
    // full typecheck.
    const result = runBin(['-b', '--help']);
    expect(result.status, 'build mode is handed off, not blocked').toBe(0);
    expect(result.stdout, 'and it is the REAL compiler answering').toMatch(/The TypeScript Compiler/);
  });

  it('still type-checks a real project in build mode', () => {
    // The narrow escape hatch, proven rather than asserted in prose. The node
    // project is two config files, so this is a genuine end-to-end typecheck in
    // well under a second.
    const result = runBin(['-b', 'tsconfig.node.json']);
    expect(result.status, 'npx tsc -b <project> remains a real check').toBe(0);
  });

  it('propagates a real failure, so the delegation above is not a rubber stamp', () => {
    // The non-vacuity control for the two tests above. A guard that spawned the
    // compiler and then always exited 0 would pass every delegation assertion in
    // this file while turning every typecheck into a green lie — the exact shape
    // of the bug, one level down. Asking the real compiler about a project that
    // does not exist is a failure it must produce on its own.
    const result = runBin(['-b', 'tsconfig.does-not-exist.json']);
    expect(result.status, 'a failing build must stay failing through the guard').not.toBe(0);
    // TypeScript writes its diagnostics to stdout, not stderr — checked here
    // rather than assumed, because asserting on stderr alone passed 13 of 14
    // tests and failed here for a reason that had nothing to do with the guard.
    expect(result.stdout + result.stderr, "and it is the real compiler's error, not the guard's").toMatch(/TS5083/);
  });
});

describe('the tsc guard installer', () => {
  /**
   * The precondition every writing test shares.
   *
   * A test that plants a link at an ancestor's `.bin/tsc` edits a checkout this
   * session does not own, and the repair cannot follow: `install()` resolves its
   * own REPO_ROOT. Resolve physical paths before allowing writes; a shared
   * ancestor link is not owned and its writing tests must return without editing
   * somebody else's checkout. The separate ownership test pins that skip path.
   */
  function requireOwnership() {
    if (OWNS_BIN_DIR) return true;
    // A symlinked node_modules may expose a shared bin entry. Its existence does
    // not make this checkout the owner, so leave the shared checkout untouched.
    return false;
  }

  it('does not treat shared symlinked node_modules as owned', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'tsc-guard-owner-'));
    const ownedBinDir = join(repoRoot, 'node_modules', '.bin');
    const sharedRepoRoot = mkdtempSync(join(tmpdir(), 'tsc-guard-shared-repo-'));
    const sharedModules = mkdtempSync(join(tmpdir(), 'tsc-guard-shared-modules-'));
    try {
      mkdirSync(ownedBinDir, { recursive: true });
      expect(checkoutOwnsBinDir(repoRoot, ownedBinDir)).toBe(true);

      mkdirSync(join(sharedModules, '.bin'));
      symlinkSync(
        sharedModules,
        join(sharedRepoRoot, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );

      expect(checkoutOwnsBinDir(sharedRepoRoot, join(sharedRepoRoot, 'node_modules', '.bin'))).toBe(false);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(sharedRepoRoot, { recursive: true, force: true });
      rmSync(sharedModules, { recursive: true, force: true });
    }
  });

  it('is idempotent, so `npm install` can be run any number of times', async () => {
    if (!requireOwnership()) return;
    const { install } = await import(INSTALLER);
    const first = install();
    expect(first.installed, 'the guard must install in a checkout that has TypeScript').toBe(true);
    const second = install();
    expect(second).toEqual({ installed: true, changed: false });
  });

  it('repairs npm plain symlink, which is the whole documented recovery path', async () => {
    // The review's blocking finding. `alreadyGuarded()` is the only predicate
    // between "npm clobbered the link" and "`npm install` repairs it", and a
    // mutation that made it answer `true` unconditionally left every test in
    // this file green while the installer silently refused to fix anything. A
    // green suite over a broken recovery path is worse than no test at all: it
    // tells an agent the repair works when it does not.
    //
    // The planted link RESOLVES and is npm's own - the exact state `npm rebuild`
    // leaves. The dangling test below covers a different link that
    // `alreadyGuarded` rejects for a different reason, which is why it never
    // reached this branch.
    if (!requireOwnership()) return;
    const { install } = await import(INSTALLER);
    try {
      rmSync(TSC_BIN, { force: true });
      if (process.platform === 'win32') {
        rmSync(TSC_POWERSHELL_BIN, { force: true });
        writeFileSync(
          TSC_NODE_BIN,
          "const { spawnSync } = require('node:child_process');\n" +
            "const result = spawnSync(process.execPath, [require('node:path').resolve(__dirname, '..', 'typescript', 'bin', 'tsc'), ...process.argv.slice(2)], { stdio: 'inherit' });\n" +
            'process.exit(result.status ?? 1);\n'
        );
        writeFileSync(TSC_BIN, '@ECHO off\r\nnode "%~dp0\\..\\typescript\\bin\\tsc" %*\r\n');
        writeFileSync(
          TSC_POWERSHELL_BIN,
          '$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent\r\n' +
            "& node (Join-Path $basedir '..\\typescript\\bin\\tsc') @args\r\nexit $LASTEXITCODE\r\n"
        );
        expect(readFileSync(TSC_BIN, 'utf8')).toContain('..\\typescript\\bin\\tsc');
      } else {
        symlinkSync('../typescript/bin/tsc', TSC_BIN);
        expect(realpathSync(TSC_BIN), 'the planted link is a real, working, plain npm symlink').toBe(
          realpathSync(REAL_COMPILER)
        );
      }
      expect(install(), 'so the installer must not report nothing to do').toEqual({ installed: true, changed: true });
      if (process.platform === 'win32') {
        expect(readFileSync(TSC_NODE_BIN, 'utf8')).toContain('tsc-guard.mjs');
        expect(readFileSync(TSC_BIN, 'utf8')).toContain('..\\..\\scripts\\tsc-guard.mjs');
        expect(readFileSync(TSC_POWERSHELL_BIN, 'utf8')).toContain('..\\..\\scripts\\tsc-guard.mjs');
      } else {
        expect(realpathSync(TSC_BIN), 'and it must actually put the guard back').toBe(realpathSync(OWNER_GUARD));
      }
    } finally {
      install();
    }
  });

  it('replaces a broken launcher rather than leaving one npm would skip', async () => {
    // Planted for real. An earlier version of this test called `install()` on a
    // healthy link, so it never reached the branch it was named for and
    // survived a mutant that deleted that branch outright.
    //
    // A dangling link is the failure worth pinning: `npx` decides a bin exists
    // with `stat().isFile()`, so a link that does not resolve is invisible to
    // it and it reaches for a package named `tsc` on the registry.
    //
    // What this does NOT cover, stated rather than hidden: the installer's own
    // `!resolvesToAFile()` branch, which fires when a link IT just wrote fails
    // to resolve. A correct relative target cannot produce that, so it is a
    // defensive last resort with no reachable trigger from a test.
    if (!requireOwnership()) return;
    const { install } = await import(INSTALLER);
    try {
      rmSync(TSC_BIN, { force: true });
      if (process.platform === 'win32') {
        rmSync(TSC_POWERSHELL_BIN, { force: true });
        writeFileSync(
          TSC_NODE_BIN,
          "const target = require('node:path').resolve(__dirname, '..', 'scripts', 'missing-guard.mjs');\n" +
            "require('node:child_process').spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit' });\n"
        );
        writeFileSync(TSC_BIN, '@ECHO off\r\nnode "%~dp0\\..\\scripts\\missing-guard.mjs" %*\r\n');
        writeFileSync(
          TSC_POWERSHELL_BIN,
          '$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent\r\n' +
            "& node (Join-Path $basedir '..\\scripts\\missing-guard.mjs') @args\r\nexit $LASTEXITCODE\r\n"
        );
      } else {
        symlinkSync('../scripts/tsc-guard.mjs', TSC_BIN);
        expect(
          existsSync(TSC_BIN),
          "the planted link does not resolve, and existsSync follows symlinks, so this is npm's own answer"
        ).toBe(false);
      }

      install();

      if (process.platform === 'win32') {
        expect(readFileSync(TSC_NODE_BIN, 'utf8')).toContain('tsc-guard.mjs');
        expect(readFileSync(TSC_BIN, 'utf8')).toContain('..\\..\\scripts\\tsc-guard.mjs');
        expect(readFileSync(TSC_POWERSHELL_BIN, 'utf8')).toContain('..\\..\\scripts\\tsc-guard.mjs');
        expect(runBin(['--noEmit']).status).not.toBe(0);
      } else {
        expect(realpathSync(TSC_BIN), 'and the installer leaves a link that resolves, to the guard').toBe(
          realpathSync(OWNER_GUARD)
        );
      }
    } finally {
      // Repaired even when the assertions above fail. Without this a red run
      // leaves the checkout's own `tsc` dangling and the next run fails in five
      // unrelated places, which reads as a broken guard rather than as one test
      // asserting a deliberately broken link.
      install();
    }
  });

  it('is wired into prepare, so an install is what installs it', async () => {
    const { readFileSync } = await import('node:fs');
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(manifest.scripts.prepare).toContain('install-tsc-guard.mjs');
  });
});

/**
 * A linked `node_modules` or `node_modules/.bin` belongs to the checkout it points into. Every checkout here is a
 * copy of the installer and the guard under one temporary directory, so nothing these tests run can reach a real one.
 */
describe('the tsc guard installer in a checkout that borrows its bin directory (PEWORK-1825)', () => {
  const NPM_LINK = '../typescript/bin/tsc';
  const REMEDY = 'remove the node_modules (or node_modules/.bin) link itself and run npm ci in this worktree';

  function copyInstaller(root, name) {
    const dir = join(root, name);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    cpSync(join(REPO_ROOT, 'scripts', 'lib'), join(dir, 'scripts', 'lib'), { recursive: true });
    for (const file of ['tsc-guard.mjs', 'install-tsc-guard.mjs']) {
      cpSync(join(REPO_ROOT, 'scripts', file), join(dir, 'scripts', file));
    }
    return dir;
  }

  function addCompiler(dir) {
    mkdirSync(join(dir, 'node_modules', 'typescript', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'typescript', 'bin', 'tsc'), 'process.exit(0);\n');
  }

  /** An owner with npm's plain launcher, and a borrower of either the whole `node_modules` or only `.bin`. */
  function borrowedPair(shape) {
    // `.native` expands a Windows 8.3 temporary directory (RUNNER~1): a human profile's hooks path is compared as text
    // with the one built from Git's long spelling.
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tsc-guard-borrow-')));
    const owner = copyInstaller(root, 'owner');
    const borrower = copyInstaller(root, 'borrower');
    addCompiler(owner);
    mkdirSync(join(owner, 'node_modules', '.bin'));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    if (shape === 'node_modules') {
      symlinkSync(join(owner, 'node_modules'), join(borrower, 'node_modules'), linkType);
    } else {
      addCompiler(borrower);
      symlinkSync(join(owner, 'node_modules', '.bin'), join(borrower, 'node_modules', '.bin'), linkType);
    }
    return { root, owner, borrower, bin: join(owner, 'node_modules', '.bin') };
  }

  const launcher = (bin) => join(bin, process.platform === 'win32' ? 'tsc.cmd' : 'tsc');

  function plantNpmLauncher(bin) {
    if (process.platform === 'win32') writeFileSync(launcher(bin), '@ECHO off\r\nnode plain %*\r\n');
    else symlinkSync(NPM_LINK, launcher(bin));
  }

  /** The launcher itself, not what it resolves to: a replaced entry has a new inode. */
  function snapshot(bin) {
    const file = launcher(bin);
    return {
      entries: readdirSync(bin).sort(),
      inode: lstatSync(file, { bigint: true }).ino,
      content: lstatSync(file).isSymbolicLink() ? readlinkSync(file) : readFileSync(file, 'utf8'),
    };
  }

  function runInstaller(dir, ...args) {
    return spawnSync(process.execPath, [join(dir, 'scripts', 'install-tsc-guard.mjs'), ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
  }

  for (const shape of ['node_modules', '.bin']) {
    it(`leaves the owner's plain launcher alone when ${shape} is borrowed, and says so`, () => {
      const { root, borrower, bin } = borrowedPair(shape);
      try {
        plantNpmLauncher(bin);
        const before = snapshot(bin);

        const prepare = runInstaller(borrower);
        expect(prepare.status, prepare.stderr).toBe(0);
        expect(prepare.stdout).toMatch(/not installed .*belongs to another checkout/);
        expect(prepare.stdout, 'and it says how to get a guard here').toContain(REMEDY);
        expect(snapshot(bin)).toEqual(before);

        const strict = runInstaller(borrower, '--restore-strict');
        expect(strict.status, 'strict mode must not be reported as restored').toBe(1);
        expect(strict.stderr).toMatch(/belongs to another checkout/);
        expect(strict.stderr).toContain(REMEDY);
        expect(snapshot(bin)).toEqual(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it(`accepts the owner's guard when ${shape} is borrowed, only if it is this guard`, () => {
      const { root, owner, borrower, bin } = borrowedPair(shape);
      try {
        plantNpmLauncher(bin);
        const installed = runInstaller(owner);
        expect(installed.status, installed.stderr).toBe(0);
        const before = snapshot(bin);

        const strict = runInstaller(borrower, '--restore-strict');
        expect(strict.status, strict.stderr).toBe(0);
        expect(snapshot(bin)).toEqual(before);

        appendFileSync(join(owner, 'scripts', 'tsc-guard.mjs'), '// a different guard\n');
        expect(runInstaller(borrower, '--restore-strict').status, 'another guard is not this one').toBe(1);
        expect(snapshot(bin)).toEqual(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it(`does not take the owner's guard out for a standalone human profile that borrows ${shape}`, () => {
      const { root, owner, borrower, bin } = borrowedPair(shape);
      try {
        plantNpmLauncher(bin);
        expect(runInstaller(owner).status).toBe(0);
        const before = snapshot(bin);
        makeHumanClone(borrower);

        const prepare = runInstaller(borrower);
        expect(prepare.status, prepare.stderr).toBe(0);
        expect(prepare.stdout).toMatch(/belongs to another checkout/);
        expect(prepare.stdout).toContain(REMEDY);
        expect(snapshot(bin)).toEqual(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  function makeHumanClone(dir) {
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
    };
    git('init', '-b', 'main', '.');
    const gitDir = join(dir, '.git');
    const hooksDir = join(gitDir, 'ph-human-empty-hooks');
    mkdirSync(hooksDir);
    writeFileSync(
      join(gitDir, 'ph-protection-profile.json'),
      JSON.stringify({ mode: 'human', humanGuard: 2, gitDir, commonDir: gitDir, hooksDir })
    );
    git('config', 'ph.humanClone', 'true');
    git('config', 'core.hooksPath', hooksDir);
  }
});
