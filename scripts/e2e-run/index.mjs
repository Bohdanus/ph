import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { closeSync, ftruncateSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';

import { reservePort, resolvePort } from './port.mjs';
import { acquireE2ELocks } from './lock.mjs';
import { SuiteExclusionError, suiteExclusionRequired } from '../lib/ph-lock/suite-exclusion.mjs';
import { AMBIGUOUS_DARWIN_PROCESS_GROUP, DARWIN_GROUP_IDENTITY_REQUIRED } from '../lib/ph-lock/index.mjs';
import { createProcessGroupIdentity, processGroupIdentityArgument } from '../lib/ph-lock/group-identity.mjs';
import { isCi } from '../lib/ci-flag.mjs';
import { runOutputPaths, resolvePlaywrightCli } from './output.mjs';
import { drainProcessGroup, signalProcessTree } from './process-tree.mjs';
import { assertSupportedPlatform } from '../lib/platform.mjs';
import { faultPoint } from '../lib/fault-injection.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const PREFIX = '[e2e-run]';

const RUN_RECORD = path.join(REPO_ROOT, '.kilo', 'e2e-last-run.json');
const MAX_DIAGNOSTIC = 500;

/**
 * The output directory the runner was told to use, or null when no flag was given. Options end at `--`. Only one flag
 * with a plain value names a directory; anything else is recorded as unknown rather than guessed.
 */
function readOutputFlag(args, cwd) {
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  const values = [];
  options.forEach((arg, index) => {
    if (arg === '--output') values.push(options[index + 1]);
    else if (arg.startsWith('--output=')) values.push(arg.slice('--output='.length));
  });
  if (values.length === 0) return null;
  if (values.length > 1) return { dir: null, unknown: 'repeated --output' };
  const [value] = values;
  if (!value || value.startsWith('-')) return { dir: null, unknown: '--output has no plain value' };
  return { dir: path.resolve(cwd, value), unknown: null };
}

function isHelpRequest(args) {
  const positional = args.slice(0, args.indexOf('--') === -1 ? undefined : args.indexOf('--'));
  return ['--help', '-h', '--version', '-v'].some((flag) => positional.includes(flag));
}

export function assertOwnServer(env) {
  if (env.PLAYWRIGHT_REUSE_EXISTING_SERVER) {
    throw new Error(
      `PLAYWRIGHT_REUSE_EXISTING_SERVER=${JSON.stringify(env.PLAYWRIGHT_REUSE_EXISTING_SERVER)} is no longer ` +
        'supported. playwright.config.ts now sets reuseExistingServer: false with no way to turn it on, because a ' +
        'run that attaches to a server it did not start tests the wrong checkout and reports green. Unset the ' +
        'variable; this run will start its own server on a port of its own.'
    );
  }
  if (env.PLAYWRIGHT_BASE_URL && env.E2E_ALLOW_REMOTE !== '1') {
    throw new Error(
      `PLAYWRIGHT_BASE_URL=${env.PLAYWRIGHT_BASE_URL} points the tests at a server this run did not start, which ` +
        'is the one thing that must never happen here. If you mean to test a deployed build, say so explicitly ' +
        'with E2E_ALLOW_REMOTE=1 — the run logs that it did, so a report can never claim the branch was verified ' +
        'against its own checkout when it was not.'
    );
  }
  return env.PLAYWRIGHT_BASE_URL ? 'E2E_ALLOW_REMOTE=1: this run tests a REMOTE build, not this checkout' : null;
}

export async function runPlaywright(args, options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? REPO_ROOT;
  const cli = options.cli ?? resolvePlaywrightCli();
  const quiet = options.quiet ?? false;
  const lock = options.lock ?? null;
  const gate = path.resolve(import.meta.dirname, '../lib/ph-lock/gated-command.mjs');
  const stdio = quiet ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'inherit', 'inherit'];
  const groupIdentityToken = process.platform === 'win32' ? null : createProcessGroupIdentity();
  const child = spawn(
    process.execPath,
    [
      gate,
      ...(groupIdentityToken ? [processGroupIdentityArgument(groupIdentityToken)] : []),
      '--',
      process.execPath,
      cli,
      ...args,
    ],
    {
      cwd,
      env: groupIdentityToken ? { ...env, PH_DRAIN_GROUP_ON_EXIT: '1' } : env,
      stdio,
      detached: process.platform !== 'win32',
      windowsHide: true,
    }
  );
  child.stdin?.on('error', () => {});

  let signalled = 0;
  let terminationRequested = false;
  let terminationSignal = null;
  let killTimer = null;
  let terminationDeadlineMs = 0;
  let lockLost = false;
  let unsubscribeLockLost = null;
  const forward = (signal, name) => () => {
    signalled += 1;
    if (signalled === 1) {
      terminationRequested = true;
      terminationSignal = signal;
      terminationDeadlineMs = Date.now() + 5_000;
      if (!signalProcessTree(child, signal)) {
        console.error(PREFIX + ' could not signal the full Playwright process tree; a descendant may survive.');
      }
      killTimer = setTimeout(() => {
        if (!signalProcessTree(child, 'SIGKILL')) {
          console.error(PREFIX + ' could not force-stop the full Playwright process tree after the grace period.');
        }
      }, 5_000);
      killTimer.unref?.();
      return;
    }
    console.error(PREFIX + ' ' + name + ' again: force-stopping the Playwright process group.');
    terminationRequested = true;
    clearTimeout(killTimer);
    if (!signalProcessTree(child, 'SIGKILL')) {
      console.error(PREFIX + ' could not force-stop the full Playwright process tree.');
    }
  };
  const onSigint = forward('SIGINT', 'interrupted');
  const onSigterm = forward('SIGTERM', 'terminated');
  const onSighup = forward('SIGHUP', 'hung up');
  const cleanup = () => {
    clearTimeout(killTimer);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('SIGHUP', onSighup);
    const unsubscribe = unsubscribeLockLost;
    unsubscribeLockLost = null;
    if (Array.isArray(unsubscribe)) {
      for (const remove of unsubscribe) if (typeof remove === 'function') remove();
    } else if (typeof unsubscribe === 'function') {
      unsubscribe();
    }
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  process.on('SIGHUP', onSighup);

  const captured = quiet ? [] : null;
  if (quiet) {
    child.stdout.on('data', (chunk) => captured.push(chunk));
    child.stderr.on('data', (chunk) => captured.push(chunk));
  }

  const completion = new Promise((resolve, reject) => {
    // No force-kill here when the group leader exits. The leader is the gate, and on Linux it
    // dies on the first SIGTERM while Playwright, one process below it in the same group, is
    // still writing its report and stopping its web server. Killing the group at that moment
    // turned the grace period into a no-op and orphaned the server. Descendants that ignore
    // SIGTERM are still force-stopped: `killTimer` fires at the end of the grace period, and
    // they hold the output pipes open, so `close` cannot fire before it does.
    child.on('error', (error) => {
      cleanup();
      if (quiet && captured.length > 0) process.stderr.write(Buffer.concat(captured));
      reject(error);
    });
    child.on('close', async (code, signal) => {
      // A stop was requested: stay until the whole group is gone, or force-stop it at the end of
      // the grace period. Handlers stay installed meanwhile so a second signal still forces it.
      if (terminationRequested) await drainProcessGroup(child, { deadlineMs: terminationDeadlineMs });
      cleanup();
      const exitCode = lockLost
        ? 1
        : terminationRequested
          ? 128 + (constants.signals[terminationSignal] ?? 0)
          : signal
            ? 128 + (constants.signals[signal] ?? 0)
            : (code ?? 1);
      if (quiet && exitCode !== 0) {
        const output = Buffer.concat(captured);
        if (output.length > 0) process.stderr.write(output);
      }
      resolve(exitCode);
    });
  });
  completion.catch(() => {});

  unsubscribeLockLost = lock?.onLost?.((reason) => {
    lockLost = true;
    console.error(PREFIX + ' lock lost (' + reason + '); stopping the Playwright process tree');
    forward('SIGTERM', 'lock loss')();
  });

  const lockHandles = Array.isArray(lock?.handles)
    ? lock.handles.filter((handle) => handle?.protected)
    : lock?.protected
      ? [lock]
      : [];
  let startProtected = lockHandles.length > 0;
  let registrationFailure = null;
  let registrationError = null;
  if (child.pid && lockHandles.length > 0) {
    faultPoint('before-group-register');
    try {
      const results = await Promise.all(
        lockHandles.map((handle) =>
          typeof handle.registerGroup === 'function' ? handle.registerGroup(child.pid, groupIdentityToken) : false
        )
      );
      if (results.some((registered) => registered !== true)) {
        registrationFailure =
          'process-group registration failed: one or more lock keepers did not confirm the Playwright process group';
      }
    } catch (error) {
      registrationError = error;
      registrationFailure = error instanceof Error ? error.message : String(error);
    }
  }

  if (registrationFailure) {
    if (registrationError?.code === DARWIN_GROUP_IDENTITY_REQUIRED) {
      child.stdin.end();
      await completion;
      try {
        await lock?.release?.();
      } catch (error) {
        console.error(
          PREFIX + ' could not release the incomplete lock: ' + (error instanceof Error ? error.message : String(error))
        );
      }
      throw registrationError;
    }
    startProtected = false;
    console.error(PREFIX + ' UNPROTECTED: ' + registrationFailure + '; starting the suite without the queue');
    try {
      const released = await lock?.release?.();
      if (released === false) {
        child.stdin.end();
        await completion;
        throw new Error('process-group release could not be verified; refusing the unprotected fallback');
      }
    } catch (error) {
      child.stdin.end();
      await completion;
      console.error(
        PREFIX + ' could not release the incomplete lock: ' + (error instanceof Error ? error.message : String(error))
      );
      throw error;
    }
    if (env && typeof env === 'object') {
      env.PH_E2E_LOCK_HELD = '0';
      env.PH_HEAVY_HELD = '0';
    }
    try {
      await options.onUnprotected?.(registrationFailure);
    } catch (error) {
      console.error(
        PREFIX + ' could not record unprotected fallback: ' + (error instanceof Error ? error.message : String(error))
      );
    }
  }

  try {
    if (terminationRequested) child.stdin.end();
    else child.stdin.end(startProtected ? 'START\n' : 'START UNPROTECTED\n');
  } catch (error) {
    cleanup();
    signalProcessTree(child, 'SIGTERM');
    throw error;
  }
  faultPoint('mid-suite');
  return completion;
}

/**
 * This run's record at the shared `target`. A run records its outcome after it has given the slots back, when a newer
 * run may already have started. So each run puts a new file at the path and later rewrites that file through its own
 * descriptor: once a newer run has replaced it, those writes no longer reach the path. There is no read-then-write.
 */
function openRunRecord(target) {
  let fd = null;
  const attempt = (write) => {
    try {
      write();
      return true;
    } catch (error) {
      console.error(`${PREFIX} could not record the run: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  const rewrite = (record) => {
    const data = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
    ftruncateSync(fd, 0);
    for (let at = 0; at < data.length;) at += writeSync(fd, data, at, data.length - at, at);
  };
  return {
    create: (record) => {
      const staged = `${target}.${process.pid}.tmp`;
      const created = attempt(() => {
        mkdirSync(path.dirname(target), { recursive: true });
        fd = openSync(staged, 'w');
        rewrite(record);
        try {
          renameSync(staged, target);
        } catch {
          // Windows refuses to rename over a file that another run still holds open.
          rmSync(target, { force: true });
          renameSync(staged, target);
        }
      });
      // A half-made record is not this run's record: drop it, so a later update writes nowhere.
      if (!created && fd !== null) {
        attempt(() => closeSync(fd));
        fd = null;
        attempt(() => rmSync(staged, { force: true }));
      }
      return created;
    },
    update: (record) =>
      attempt(() => {
        if (fd !== null) rewrite(record);
      }),
    close: () =>
      attempt(() => {
        if (fd !== null) closeSync(fd);
        fd = null;
      }),
  };
}

export async function run(argv, options = {}) {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line) => console.log(line));
  const ci = isCi(env);
  const spawnSuite = options.runPlaywright ?? runPlaywright;
  const allocateRunPort = options.reservePort ?? reservePort;
  const runRecordPath = options.runRecordPath ?? RUN_RECORD;

  const separatorIndex = argv.indexOf('--');
  const wrapperArgs = argv.slice(0, separatorIndex === -1 ? undefined : separatorIndex);
  const forwardedArgs = wrapperArgs.filter((arg) => !['--no-lock', '--quiet', '--verbose'].includes(arg));
  if (separatorIndex !== -1) forwardedArgs.push(...argv.slice(separatorIndex));
  const quiet = wrapperArgs.includes('--quiet') || (!wrapperArgs.includes('--verbose') && env.E2E_QUIET !== '0');
  const playwrightArgv = ['test', ...forwardedArgs];

  if (isHelpRequest(playwrightArgv)) return spawnSuite(playwrightArgv, { ...options, env, quiet: false });

  const remote = assertOwnServer(env);
  if (remote) log(`${PREFIX} WARNING: ${remote}`);
  if (quiet) log(`${PREFIX} quiet: suite output is captured and only shown on failure`);

  const childEnv = { ...env };
  if (!ci) {
    const { port, reason } = resolvePort(env, ci);
    if (port === 'allocate') {
      const reserved = await allocateRunPort();
      childEnv.PLAYWRIGHT_PORT = String(reserved.port);
      const retryCount = reserved.attempt - 1;
      const retrySummary = retryCount > 0 ? `, ${retryCount} retr${retryCount === 1 ? 'y' : 'ies'}` : '';
      log(`${PREFIX} port ${reserved.port} (${reason}${retrySummary})`);
    } else {
      log(`${PREFIX} port: unchanged, ${reason}`);
    }
    childEnv.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE = path.join(REPO_ROOT, 'test-results', '.last-run.json');
  }

  // A local run may not skip the queue: the `suite` slot is what stops a second e2e run, or a full unit-test run,
  // from starting beside this one on a machine that cannot hold both. (CI owns its machine and takes no queue.)
  const suiteRequired = suiteExclusionRequired(env, options.platform);
  if (suiteRequired && (env.E2E_SKIP_LOCK === '1' || wrapperArgs.includes('--no-lock'))) {
    throw new SuiteExclusionError(
      `REFUSED: ${env.E2E_SKIP_LOCK === '1' ? 'E2E_SKIP_LOCK=1' : '--no-lock'} is not available on this machine.\n` +
        'The e2e queue is what keeps two e2e runs, or an e2e run and a full unit-test run, from overlapping in memory. ' +
        'Run `npm run test:e2e -- <specs>` and let it queue; start other work while it waits.'
    );
  }

  const skipReason = ci
    ? 'CI'
    : env.E2E_SKIP_LOCK === '1'
      ? 'E2E_SKIP_LOCK=1'
      : wrapperArgs.includes('--no-lock')
        ? '--no-lock'
        : null;
  let lock = null;
  let lockSetupReason = null;
  if (skipReason === 'CI') {
    log(`${PREFIX} CI: strict CI mode; the e2e and heavy queues are not used.`);
  } else if (skipReason) {
    log(`${PREFIX} ${skipReason}: not queueing; the run is recorded as unprotected.`);
  } else {
    try {
      const acquireLocks = options.acquireE2ELocks ?? acquireE2ELocks;
      lock =
        options.lock ??
        (await acquireLocks({
          perlPath: options.perlPath,
          env,
          cwd: REPO_ROOT,
          command: 'npm run test:e2e',
          log,
          onWait: ({ className, waitedMs, holders }) => {
            const held = holders.map((holder) => holder.cmd ?? holder.id).join(', ') || 'another process';
            log(`${PREFIX} waiting for ${className} after ${Math.round(waitedMs / 1000)}s (held by ${held})`);
          },
        }));
    } catch (error) {
      if (error?.code === AMBIGUOUS_DARWIN_PROCESS_GROUP || error?.code === DARWIN_GROUP_IDENTITY_REQUIRED) throw error;
      lockSetupReason = error instanceof Error ? error.message : String(error);
      log(`${PREFIX} UNPROTECTED: lock setup failed (${lockSetupReason}); running without the queue`);
    }
  }

  if (suiteRequired && !skipReason && lock?.forClass?.('suite')?.status !== 'locked' && !options.lock) {
    await lock?.release?.({ drainGroup: process.platform !== 'win32' });
    throw new SuiteExclusionError(
      `REFUSED: the suite slot could not be held (${lockSetupReason ?? lock?.reason ?? 'lock unavailable'}), ` +
        'so this e2e run was not started. Fix the lock directory (perl, a local filesystem) and run it again.'
    );
  }

  const classState = (className) => {
    if (skipReason) return { status: 'skipped', reason: skipReason };
    const handle = lock?.forClass?.(className);
    if (handle) return { status: handle.status, reason: handle.reason ?? null };
    return { status: lock?.status ?? 'unprotected', reason: lock?.reason ?? lockSetupReason ?? null };
  };
  let lockInfo = {
    status: skipReason ? 'skipped' : (lock?.status ?? 'unprotected'),
    reason: skipReason ?? lock?.reason ?? lockSetupReason ?? null,
    classes: { suite: classState('suite'), e2e: classState('e2e'), heavy: classState('heavy') },
  };
  childEnv.PH_E2E_LOCK_HELD = lockInfo.classes.e2e.status === 'locked' ? '1' : '0';
  childEnv.PH_HEAVY_HELD = lockInfo.classes.heavy.status === 'locked' ? '1' : '0';

  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  const paths = runOutputPaths(REPO_ROOT, runId);
  const outputFlag = readOutputFlag(playwrightArgv, options.cwd ?? REPO_ROOT);
  let outputDir = outputFlag?.dir ?? null;
  if (!ci) {
    if (!outputFlag) {
      // Before `--`: Playwright does not read options after it.
      const end = playwrightArgv.indexOf('--');
      playwrightArgv.splice(end === -1 ? playwrightArgv.length : end, 0, '--output', paths.outputDir);
      outputDir = paths.outputDir;
      log(`${PREFIX} output: ${path.relative(REPO_ROOT, paths.outputDir)}`);
    } else {
      log(`${PREFIX} output: as given on the command line`);
    }
  }

  let runRecord = {
    runId,
    pid: process.pid,
    port: childEnv.PLAYWRIGHT_PORT ?? null,
    baseUrl:
      env.PLAYWRIGHT_BASE_URL ?? (childEnv.PLAYWRIGHT_PORT ? `http://127.0.0.1:${childEnv.PLAYWRIGHT_PORT}` : null),
    remote: Boolean(remote),
    outputDir,
    ...(outputFlag?.unknown && { outputDirUnknown: outputFlag.unknown }),
    queued: lock?.protected ?? false,
    lock: lockInfo,
    startedAt: new Date().toISOString(),
  };
  const recordFile = openRunRecord(runRecordPath);
  if (recordFile.create(runRecord)) {
    log(
      `${PREFIX} run and lock status recorded in ${runRecordPath === RUN_RECORD ? path.relative(REPO_ROOT, runRecordPath) : runRecordPath}`
    );
  }

  let groupRegistrationFailed = false;
  const recordUnprotectedFallback = (reason) => {
    groupRegistrationFailed = true;
    const fallbackReason = 'process-group-registration-failed: ' + reason;
    lockInfo = {
      status: 'unprotected',
      reason: fallbackReason,
      classes: {
        suite: { status: 'unprotected', reason: fallbackReason },
        e2e: { status: 'unprotected', reason: fallbackReason },
        heavy: { status: 'unprotected', reason: fallbackReason },
      },
    };
    runRecord = { ...runRecord, queued: false, lock: lockInfo };
    recordFile.update(runRecord);
    log(PREFIX + ' run is unprotected because process-group registration failed');
  };
  lock?.onLost?.((reason) => {
    lockInfo = {
      ...lockInfo,
      status: 'lost',
      reason,
      classes: { suite: classState('suite'), e2e: classState('e2e'), heavy: classState('heavy') },
    };
    runRecord = { ...runRecord, lock: lockInfo, lockLostAt: new Date().toISOString() };
    recordFile.update(runRecord);
    log(PREFIX + ' lock lost (' + reason + '); the suite is stopping and the run record was updated');
  });

  let code;
  // The first thing that made the run reject. The record is closed either way, and a rejected run has no exit code.
  let failure = null;
  let releaseError = null;
  const diagnostic = (error) => String(error instanceof Error ? error.message : error).slice(0, MAX_DIAGNOSTIC);
  try {
    code = await spawnSuite(playwrightArgv, {
      ...options,
      env: childEnv,
      quiet,
      lock,
      onUnprotected: recordUnprotectedFallback,
    });
    if (!groupRegistrationFailed) {
      lockInfo = {
        ...lockInfo,
        status: lock?.status ?? (skipReason ? 'skipped' : 'unprotected'),
        reason: lock?.reason ?? skipReason ?? lockSetupReason ?? null,
        classes: { suite: classState('suite'), e2e: classState('e2e'), heavy: classState('heavy') },
      };
    }
  } catch (error) {
    failure = { message: diagnostic(error) };
    throw error;
  } finally {
    try {
      const released = await lock?.release?.({ drainGroup: process.platform !== 'win32' });
      if (released === false) {
        code = 1;
        log(PREFIX + ' could not verify process-group drainage; preserving the heavy-slot blocker');
      }
    } catch (error) {
      if (!failure) {
        failure = { message: diagnostic(error) };
        throw error;
      }
      // The runner's error stays the one the caller sees.
      releaseError = diagnostic(error);
      log(`${PREFIX} releasing the lock failed too: ${releaseError}`);
    } finally {
      recordFile.update({
        ...runRecord,
        lock: lockInfo,
        exitCode: failure ? null : code,
        ...(failure && { error: failure.message }),
        ...(releaseError && { releaseError }),
        finishedAt: new Date().toISOString(),
      });
      recordFile.close();
    }
  }
  return code;
}
const HELP = [
  `${PREFIX} node scripts/e2e-run.mjs [playwright args...]`,
  '',
  '  Every argument is forwarded to Playwright verbatim, after the `test` subcommand:',
  '    npm run test:e2e -- e2e/sidebar-flyout.spec.ts',
  '    npm run test:e2e -- --retries=1 e2e/undo-redo.spec.ts',
  '',
  '  THE GUARANTEE: this run starts its own dev server, on a port it picks, and records',
  '  that port. Server reuse is impossible - playwright.config.ts sets',
  '  reuseExistingServer: false with no way to turn it on, and the server is started with',
  '  --strictPort, so a busy port is a startup failure rather than a silent attach to',
  '  another checkout. PLAYWRIGHT_BASE_URL and PLAYWRIGHT_REUSE_EXISTING_SERVER are refused.',
  '',
  '  THE QUEUE: the run takes kernel-released suite, e2e and heavy slots from the clone’s shared',
  '  ph-locks directory and the machine-wide ~/.ph-locks one. The suite slot is what keeps a full unit-test run and an e2e run from',
  '  overlapping on this machine, so on a local run it cannot be skipped or timed out of: a run',
  '  that cannot hold it is refused, not started. CI owns its machine and takes no queue.',
  '',
  '  Quiet output is the default. --verbose (or E2E_QUIET=0) streams suite output;',
  '  --quiet (or E2E_QUIET=1) explicitly captures it, replaying only on failure.',
  '  This keeps a green run from flooding the terminal with minutes of list-reporter',
  '  lines - the same batching strategy the commit and push gates use.',
  '',
  '  Environment: PH_LOCK_MAX_HOLD, PH_HEAVY_SLOTS, E2E_QUIET=0|1, E2E_ALLOW_REMOTE=1.',
  '  (E2E_SKIP_LOCK and --no-lock apply to CI only; a local run refuses them.)',
].join('\n');

export async function main(argv) {
  assertSupportedPlatform();
  try {
    return await run(argv);
  } catch (error) {
    console.error(`${PREFIX} ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function invokedAsThisFile() {
  if (!process.argv[1]) return false;
  const resolve = (value) => {
    try {
      return realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };
  return resolve(process.argv[1]) === resolve(path.join(import.meta.dirname, 'cli.mjs'));
}

if (invokedAsThisFile()) {
  const argv = process.argv.slice(2);
  if (argv.includes('--e2e-run-help')) {
    console.log(HELP);
    process.exitCode = 0;
  } else {
    process.exitCode = await main(argv);
  }
}
