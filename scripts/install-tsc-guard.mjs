/**
 * Installs the tsc guard into `node_modules/.bin`, so a typecheck that checks
 * nothing cannot report success.
 * -----------------------------------------------------------------------
 * Runs from `npm install` through the `prepare` script, alongside
 * `install-git-hooks.js`. Idempotent, safe to run by hand, and deliberately
 * unable to fail an install — a tarball build outside a git checkout, or a
 * production install with no TypeScript, prints a line and exits 0.
 *
 * WHAT IT DOES
 * ------------
 * On POSIX, `node_modules/.bin/tsc` is a symlink; this replaces it with a
 * symlink to `scripts/tsc-guard.mjs`. On Windows, npm creates `.cmd` and
 * `.ps1` launchers instead. This replaces them and adds the extensionless bin
 * marker `npm exec` searches for, with all three dispatching to that reviewed
 * file. The guard refuses to run without build mode and hands
 * off to the real compiler when build mode is present.
 *
 * WHY A LINK OR THIN LAUNCHER, NOT A GENERATED GUARD
 * --------------------------------------
 * A generated copy of the decision logic would be a second implementation of
 * the rules, and this repository has already been bitten by exactly that shape
 * (`e2e/global-setup.ts` records a deleted unreachable branch as "a second code
 * path a reader has to verify"). Every launcher executes the real, reviewed
 * file; none duplicates its decision logic.
 *
 * WHY `prepare` IS NOT ENOUGH ON ITS OWN
 * --------------------------------------
 * npm links bins from inside `reify`, and for a direct dependency it always
 * passes `force: true` to `linkGently`, which `rm`s whatever is sitting at the
 * bin path. So a command that reifies can delete this link, and only `install`
 * and `ci` re-run `prepare` afterwards.
 *
 * `npm rebuild` is the one measured end to end: the link flips back to npm's
 * plain symlink, and `npm install` puts the guard back. `update`, `dedupe`,
 * `prune` and `audit fix` all call the same code path and are expected to behave
 * the same way, but they were NOT each measured — an audit found `dedupe` and
 * `prune` did not actually clobber, so treat the enumeration as the risk surface
 * rather than as a list of observations. It does not matter which of them is
 * right, because the shim cannot be made un-removeable inside `node_modules` and
 * the answer does not depend on the answer.
 *
 * WHY A BORROWED BIN DIRECTORY IS NEVER WRITTEN
 * ---------------------------------------------
 * A linked `node_modules`, or a linked `node_modules/.bin`, belongs to the
 * checkout it points into. Writing a launcher through the link would change the
 * compiler of a checkout this run does not own, so only its launcher is read:
 * it counts as installed when it already runs this same guard, and otherwise the
 * outcome says whose directory it is.
 *
 * A shim cannot be made un-removeable inside node_modules, so this does not
 * pretend otherwise. The defence is that the absence is LOUD rather than
 * invisible: `scripts/__tests__/tsc-guard.test.mjs` resolves the same launcher
 * npm would resolve and fails when it is the wrong target, so a worktree whose
 * guard was clobbered reports a red test rather than a false green. That is the
 * same stance `install-git-hooks.js` takes on a missing hook — a gate that
 * cannot run must not let a commit through.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isIndependentHumanProfile, readProfile } from './lib/protection-profile.mjs';

/** The repo root, from this file's own location — never `process.cwd()`. */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** Where npm puts the executable it links for every bin field. */
const BIN_DIR = path.join(REPO_ROOT, 'node_modules', '.bin');

const IS_WINDOWS = process.platform === 'win32';
const LINK = path.join(BIN_DIR, IS_WINDOWS ? 'tsc.cmd' : 'tsc');
const POWERSHELL_LINK = path.join(BIN_DIR, 'tsc.ps1');
const NODE_LINK = path.join(BIN_DIR, 'tsc');
const TEMP_LINK = path.join(BIN_DIR, IS_WINDOWS ? '.tsc-guard.tmp.cmd' : '.tsc-guard.tmp');
const TEMP_POWERSHELL_LINK = path.join(BIN_DIR, '.tsc-guard.tmp.ps1');
const TEMP_NODE_LINK = path.join(BIN_DIR, '.tsc-guard.tmp');
const TARGET = path.join(REPO_ROOT, 'scripts', 'tsc-guard.mjs');

/** The real compiler. Its absence is the "no TypeScript installed" case. */
const REAL_COMPILER = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function windowsLaunchers(target) {
  const relativeTarget = path.relative(BIN_DIR, target).split(path.sep).join('\\');
  return {
    node: [
      "const { spawnSync } = require('node:child_process');",
      "const path = require('node:path');",
      `const target = path.resolve(__dirname, ${JSON.stringify(relativeTarget)});`,
      "const result = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit' });",
      'if (result.error) { process.stderr.write(`${result.error.message}\\n`); process.exit(1); }',
      'process.exit(result.status ?? 1);',
      '',
    ].join('\r\n'),
    cmd: [
      '@ECHO off',
      'SETLOCAL',
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'IF NOT EXIST "%NODE_EXE%" SET "NODE_EXE=node"',
      `"%NODE_EXE%" "%~dp0\\${relativeTarget}" %*`,
      'EXIT /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    powershell: [
      '$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent',
      `$target = Join-Path $basedir '${relativeTarget}'`,
      "$node = if (Test-Path (Join-Path $basedir 'node.exe')) { Join-Path $basedir 'node.exe' } else { 'node' }",
      '& $node $target @args',
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n'),
  };
}

/** How a checkout with a borrowed bin directory gets one, and so a guard, of its own. */
const BORROWED_REMEDY = 'remove the node_modules (or node_modules/.bin) link itself and run npm ci in this worktree';

/**
 * Whether `node_modules/.bin` is this checkout's own directory.
 *
 * Compared as strings after resolving links: a helper that resolved both sides
 * would follow a linked `.bin` twice and call it owned.
 */
function ownsBinDir() {
  return realpathSync(BIN_DIR) === path.join(realpathSync(REPO_ROOT), 'node_modules', '.bin');
}

/** Whether another checkout's launcher already runs a guard identical to this one. Reads only. */
function borrowedLauncherRunsThisGuard() {
  try {
    const guard = readFileSync(TARGET, 'utf8');
    if (IS_WINDOWS) {
      const backing = path.resolve(realpathSync(BIN_DIR), '..', '..', 'scripts', 'tsc-guard.mjs');
      return alreadyGuarded() && readFileSync(backing, 'utf8') === guard;
    }
    return lstatSync(LINK).isSymbolicLink() && readFileSync(LINK, 'utf8') === guard;
  } catch {
    return false;
  }
}

/**
 * Whether the platform's launcher already invokes the guard.
 *
 * POSIX compares the symlink target. Windows compares its generated launchers
 * byte-for-byte, including the extensionless bin marker npm exec checks.
 */
function alreadyGuarded() {
  if (IS_WINDOWS) {
    const expected = windowsLaunchers(TARGET);
    try {
      return (
        readFileSync(NODE_LINK, 'utf8') === expected.node &&
        readFileSync(LINK, 'utf8') === expected.cmd &&
        readFileSync(POWERSHELL_LINK, 'utf8') === expected.powershell
      );
    } catch {
      return false;
    }
  }
  try {
    if (!lstatSync(LINK).isSymbolicLink()) return false;
    return path.resolve(BIN_DIR, readlinkSync(LINK)) === TARGET;
  } catch {
    return false;
  }
}

/**
 * Whether the link resolves to a FILE, following it.
 *
 * `isFile()` rather than `existsSync`, because a directory called `tsc` also
 * satisfies `existsSync` and would read as installed. The predicate is copied
 * from npm's own: `libnpmexec` decides a bin exists with `stat().isFile()`, so
 * a DANGLING link is invisible to `npx` and it reaches the registry for a
 * package named `tsc` — worse than either a working guard or an honest absence.
 */
function resolvesToAFile() {
  try {
    return (
      statSync(LINK).isFile() && (!IS_WINDOWS || (statSync(POWERSHELL_LINK).isFile() && statSync(NODE_LINK).isFile()))
    );
  } catch {
    return false;
  }
}

function replaceWindowsLaunchers(target) {
  const launchers = windowsLaunchers(target);
  rmSync(TEMP_LINK, { force: true });
  rmSync(TEMP_POWERSHELL_LINK, { force: true });
  rmSync(TEMP_NODE_LINK, { force: true });
  writeFileSync(TEMP_LINK, launchers.cmd);
  writeFileSync(TEMP_POWERSHELL_LINK, launchers.powershell);
  writeFileSync(TEMP_NODE_LINK, launchers.node);
  renameSync(TEMP_LINK, LINK);
  renameSync(TEMP_POWERSHELL_LINK, POWERSHELL_LINK);
  renameSync(TEMP_NODE_LINK, NODE_LINK);
}

export function install() {
  if (!existsSync(TARGET)) {
    return { installed: false, reason: 'scripts/tsc-guard.mjs is not in this checkout' };
  }
  if (!existsSync(REAL_COMPILER)) {
    // A production install, or one that has not run yet. There is no `tsc` to
    // guard, and inventing a bin entry for a missing compiler would break it.
    return { installed: false, reason: 'TypeScript is not installed here' };
  }
  if (!existsSync(BIN_DIR)) {
    return { installed: false, reason: 'node_modules/.bin does not exist here' };
  }
  if (!ownsBinDir()) {
    if (borrowedLauncherRunsThisGuard()) return { installed: true, changed: false };
    return {
      installed: false,
      reason:
        `node_modules/.bin belongs to another checkout (${realpathSync(BIN_DIR)}) and was left untouched; ` +
        BORROWED_REMEDY,
    };
  }
  if (alreadyGuarded() && resolvesToAFile()) {
    return { installed: true, changed: false };
  }

  if (IS_WINDOWS) {
    replaceWindowsLaunchers(TARGET);
    return { installed: true, changed: true };
  }

  // Built at a temporary name and renamed into place, NOT removed and recreated.
  // An `rm` followed by a `symlink` has a window in which a failure leaves the
  // checkout with no `tsc` at all, which `npx` answers by fetching a package
  // named `tsc` from the registry.
  rmSync(TEMP_LINK, { force: true });
  symlinkSync(path.relative(BIN_DIR, TARGET), TEMP_LINK);
  renameSync(TEMP_LINK, LINK);
  chmodSync(TARGET, 0o755);

  if (!resolvesToAFile()) {
    // A link that does not resolve is worse than none: `npx` decides a bin
    // exists with `stat().isFile()`, so it would skip this and reach the
    // registry. Put npm's own link back rather than leaving either hole.
    rmSync(TEMP_LINK, { force: true });
    restoreNpmLink();
    return { installed: false, reason: "the link did not resolve, so npm's own link was restored" };
  }
  return { installed: true, changed: true };
}

/**
 * Puts npm's compiler launcher back if the guard launcher cannot be installed.
 */
function restoreNpmLink() {
  const npmTarget = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(npmTarget)) return;
  if (IS_WINDOWS) {
    replaceWindowsLaunchers(npmTarget);
    return;
  }
  rmSync(LINK, { force: true });
  symlinkSync(path.relative(BIN_DIR, npmTarget), LINK);
}

/**
 * Prints the outcome instead of asserting success.
 *
 * An install that prints nothing about a guard it could not install reads as an
 * install that had no guard requirement, which is the same silent absence this
 * whole mechanism exists to end.
 */
function main() {
  if (process.argv.includes('--restore-strict')) {
    try {
      const result = install();
      if (!result.installed && existsSync(REAL_COMPILER)) throw new Error(result.reason);
      return;
    } catch (error) {
      process.stderr.write('tsc-guard: could not restore guard: ' + error.message + '\n');
      process.exitCode = 1;
      return;
    }
  }
  // Keep the normal compiler launcher in an operator-provisioned standalone clone.
  try {
    const checkout = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: REPO_ROOT, encoding: 'utf8' });
    if (checkout.status === 0 && isIndependentHumanProfile(readProfile(REPO_ROOT))) {
      if (alreadyGuarded()) {
        if (!ownsBinDir()) {
          process.stdout.write(
            `tsc-guard: node_modules/.bin belongs to another checkout and was left untouched; ${BORROWED_REMEDY}\n`
          );
          return;
        }
        restoreNpmLink();
      }
      process.stdout.write('tsc-guard: using the normal compiler for standalone human profile\n');
      return;
    }
  } catch (error) {
    process.stderr.write('tsc-guard: cannot validate protection profile: ' + error.message + '\n');
    process.exitCode = 1;
    return;
  }
  let result;
  try {
    result = install();
  } catch (error) {
    // Deliberately swallowed. A prepare script that throws fails `npm install`
    // for everyone, including the case where the tree is mid-merge and the guard
    // file is temporarily absent. The test is what makes the absence loud.
    process.stdout.write(`tsc-guard: skipped (${error.message})\n`);
    return;
  }
  if (result.installed) {
    if (result.changed) process.stdout.write('tsc-guard: node_modules/.bin/tsc now refuses non-build-mode tsc\n');
    return;
  }
  process.stdout.write(`tsc-guard: not installed — ${result.reason}\n`);
}

/**
 * Whether this file was executed rather than imported.
 *
 * Realpaths on both sides, because the tests import `install` from a module URL
 * that Vitest rewrites to `http://localhost/…` while `process.argv[1]` is a real
 * path on disk. `scripts/__tests__/e2e-run.test.mjs` records the same trap.
 */
function invokedAsCommand() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsCommand()) {
  main();
}
