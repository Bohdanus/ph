import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  assertOwnServer,
  isPortFree,
  reservePort,
  resolvePort,
  run as runUnderTest,
  runOutputPaths,
  runPlaywright,
} from '../e2e-run.mjs';
import { signalProcessTree } from '../e2e-run/process-tree.mjs';
import { acquire, AMBIGUOUS_DARWIN_PROCESS_GROUP, listHolders } from '../lib/ph-lock/index.mjs';
import { isCi } from '../lib/ci-flag.mjs';

/**
 * This file's budget, and the reason it is not Vitest's default 5s.
 *
 * These are not unit tests. Almost every one of them builds its state by
 * `spawnSync`-ing `scripts/agent-board.mjs` and its assertions by reading the
 * result back out of a child process, so what a test costs here is dominated by
 * process spawns rather than by anything being computed. A cold board call is
 * ~60-80ms from a shell, and this file's slowest test spends eight of them.
 *
 * The default is not merely tight for that, it is SMALLER THAN THE WORK ALREADY
 * MEASURED IN THIS FILE. What a span costs here is process spawns, and spawns cost
 * whatever the machine is doing, so the figure below is an OBSERVATION OF ONE RUN
 * and not a property of the file: measured across three isolated runs on an
 * otherwise idle machine, the slowest span here was 7.1s and the slowest in
 * `agent-board.test.mjs` was 4.5s; measured again on a busier day with 93
 * worktrees live, the same two were 4.9s and 2.9s. Nothing about the tests
 * changed. So treat any single number in this paragraph as "this low, sometimes
 * higher", and read the HEADROOM rather than the figure — 30s against the worst
 * span this file has been seen to take is between 6x and 4x, and that margin is
 * the actual property, because it is what has to survive a loaded machine.
 *
 * A budget below a test's own measured cost is not a flake waiting to happen; it
 * is a coin flip. And it loses on a busy machine rather than on a slow test: run
 * at the pre-fix commit on a loaded machine, the failures were not the five
 * recorded below but a DIFFERENT test in a sibling file, which is what a
 * population of marginal tests looks like rather than five specific ones.
 *
 * What is deliberately NOT claimed here: any contention factor. A full 266-file
 * run was measured against these same tests and came out FASTER per test than the
 * three-file run (median 0.45x, max 1.1x, n=48), so "a full run is N times
 * slower" is not a claim this suite can support, and a number of that shape would
 * be a guess wearing a measurement's clothes. The headroom below is stated for
 * what it is: room for a machine several times more loaded than the one these
 * figures were taken on, and nothing more.
 *
 * This is a BUDGET, not a threshold. It cannot turn a failing assertion green: it
 * only decides how long a test may run before the harness reports it, and every
 * assertion below is unchanged. Its cost is that a genuinely hung test now takes
 * 30s to be reported instead of 5s, which is bounded and is the price of tests
 * that are allowed to spawn processes.
 *
 * A per-test `it(name, fn, timeout)` argument still wins over this, which is how
 * the two tests in `worktree-inventory.test.mjs` that read git in every worktree
 * keep their declared `60_000`. This file declares none of its own, so 30s is
 * what every test in it gets; a test that ever needs longer should say so on
 * itself rather than by raising this.
 *
 * The budget is scoped to THIS file, which was checked rather than assumed: a 7s
 * body in a sibling file with no declaration still died at the 5s default while
 * running in the same run as this one. So raising it here buys nothing outside
 * here, and cannot be quietly masking a slow test somewhere else.
 */
vi.setConfig({ testTimeout: 30_000 });

/**
 * The sentinel is exported by the module rather than repeated here, so a rename in
 * the implementation moves this file's expectation with it instead of leaving two
 * strings to drift.
 */

/**
 * Built from `import.meta.dirname`, never from `import.meta.url`: Vitest gives this
 * module an `http://localhost/…` URL, whose `pathname` is `/agent-board.mjs` and
 * does not exist on disk. The sibling board test carries the same note, and the
 * failure mode is a spawn that exits 1 for a reason unrelated to the test.
 */
const RUNNER_CLI = join(import.meta.dirname, '..', 'e2e-run.mjs');
const REPO_ROOT = join(import.meta.dirname, '..', '..');

describe('e2e-run public entry point', () => {
  it('loads the CLI module and prints Playwright help without starting a server', () => {
    const result = spawnSync(process.execPath, [RUNNER_CLI, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, CI: '', E2E_QUIET: '1' },
      timeout: 15_000,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Usage:');
  });
});

/**
 * A real board in a temp directory, for the tests that need the real CLI.
 *
 * `AGENT_BOARD_DIR` is what `resolveBoardDir()` reads first, so a test never touches the operator's board
 * in the common git dir. The repository itself is NOT faked: path normalization is
 * lexical but the git home and worktree list are real.
 *
 * `CI` and the wrapper controls are cleared rather than inherited. GitHub Actions sets
 * `CI` for every step, while port, remote-target, queue, and output flags change which
 * branch `run()` takes. Tests supply those values explicitly, so host settings cannot
 * silently change the behavior under test.
 */
// The suite slot is required on local linux and darwin only; Windows is exempt (as is CI), so a test of the older
// "broken lock machinery runs unprotected" policy runs as this platform.
const EXEMPT_PLATFORM = 'win32';

function tempBoard() {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-run-test-'));
  const env = { ...process.env, AGENT_BOARD_DIR: dir, PH_LOCK_DIR: join(dir, 'ph-locks') };
  delete env.CI;
  for (const name of [
    'PLAYWRIGHT_PORT',
    'PLAYWRIGHT_BASE_URL',
    'PLAYWRIGHT_REUSE_EXISTING_SERVER',
    'PLAYWRIGHT_HTML_OUTPUT_DIR',
    'E2E_ALLOW_REMOTE',
    'E2E_SKIP_LOCK',
    'E2E_QUIET',
  ]) {
    delete env[name];
  }
  return { dir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function recorder() {
  const lines = [];
  return { log: (line) => lines.push(line), text: () => lines.join('\n') };
}

/* -------------------------------------------------------------------------- */
/* THE RUN RECORD PATH, which this file owns                                   */
/* -------------------------------------------------------------------------- */

/**
 * Where a run started by `npm run test:e2e` records the port that served it:
 * `<repo>/.kilo/e2e-last-run.json`, a real file, written twice per run (once as the
 * run starts and once as it closes, so "died at startup" is distinguishable from
 * "served an hour").
 *
 * Every one of the ~40 `run()` calls below used to write it, which made this unit
 * suite a second writer of a file owned by whatever e2e run happened to be on the
 * machine — and the two tests that care about the record made it worse. One deleted it
 * outright in a `finally`; the other read the live bytes, let `run()` overwrite them,
 * read them back to assert on its OWN run, and wrote the captured bytes over whatever
 * a concurrent run had put there. Both are the same defect wearing two shapes: a
 * shared, untracked, unrecoverable file (`.gitignore:49`) that a test must not touch.
 *
 * The fix is not a narrower window on that restore. It is that this file never has a
 * claim on that path at all: `run()` takes the destination as an option, the way it
 * already takes `runPlaywright` so the suite never spawns a real Playwright, and
 * EVERY call in this file goes through the wrapper below, which gives the run a
 * record in a temp directory of its own.
 *
 * A LOCK was the wrong instrument for this, and not only because it would be
 * contended. Its effect would be to make `npm run test` block until a real e2e run
 * finished — so the unit suite would depend on the very thing it is supposed to be
 * independent of, and a run that hangs would hang the whole app suite behind it. A
 * compare-and-swap on the restore narrows the interleave without closing it, because
 * the file can be created and deleted between the read and the write and nothing
 * detects either.
 *
 * So the suite and an e2e run now touch disjoint files, and `npm run test` is
 * runnable at the same time as `npm run test:e2e` without either one knowing.
 */

/** The worktree's live record. READ by the tripwire below; never written, never deleted. */
const LIVE_RUN_RECORD = join(REPO_ROOT, '.kilo', 'e2e-last-run.json');

let recordDir = null;
const UNIT_TEST_PORT = 5392;

/** Keep wrapper tests deterministic; the production allocator has a real-socket test below. */
async function reserveUnitTestPort() {
  return { port: UNIT_TEST_PORT, attempt: 1 };
}

/** A temp directory for this test's run records, created on first use. */
function tempRecordDir() {
  if (recordDir === null) recordDir = mkdtempSync(join(tmpdir(), 'e2e-run-record-'));
  return recordDir;
}

/** The file this test's runs record into, which exists only for the length of the test. */
function runRecordPath() {
  return join(tempRecordDir(), 'e2e-last-run.json');
}

afterEach(() => {
  if (recordDir === null) return;
  rmSync(recordDir, { recursive: true, force: true });
  recordDir = null;
});

/**
 * `run()` with a run record of its own. EVERY test in this file calls this rather
 * than the import, and that is the point: the shared path is unreachable from here by
 * construction rather than by remembering, because a test that forgot to pass the
 * option would be the exact regression this exists to prevent.
 * Most tests also use a deterministic port allocator; the real-socket test below
 * exercises the production allocator without making unrelated wrapper tests contend.
 */
function run(argv, options = {}) {
  return runUnderTest(argv, { runRecordPath: runRecordPath(), reservePort: reserveUnitTestPort, ...options });
}

/**
 * A stand-in for the suite, so a test can read the board from outside while a run is
 * "in flight" and return an exit code without starting a browser.
 */
function fakeSuite(onRun) {
  const calls = [];
  const fn = async (args, options) => {
    calls.push({ args, env: options?.env, quiet: options?.quiet });
    if (onRun) await onRun({ args, env: options?.env });
    return 0;
  };
  fn.calls = calls;
  return fn;
}

/**
 * Take a port the PRODUCTION path picked, and keep it.
 *
 * Three things are deliberate here.
 *
 * **It asks `reservePort`, not `findFreePort`.** `findFreePort` asks the OS for a port
 * and lets it go; `reservePort` is the path a run actually uses, and it re-picks a port
 * it lost between the ask and the check. A test of the guarantee belongs on the code
 * that makes the guarantee, and an earlier version of the "free" test asserted on the
 * primitive, so the retry that exists precisely for this race was never under test.
 *
 * **It binds and HOLDS.** A bound socket is the only evidence that "free" meant
 * bindable, and holding it is what lets the assertion that follows be independent of
 * the machine: the OS does not hand out a port that is in use.
 *
 * **It retries five times.** `reservePort` re-checks its own candidate, but a test that
 * binds the answer is a THIRD bind and therefore its own gap, and on this repository's
 * shared machine that gap is not a promise. Five is the number `reservePort` itself
 * gives up on, so this loop tolerates exactly as much loss as the production path
 * considers acceptable and no more — and it is a THROW, not a skip: no port taken in
 * five attempts fails the test, with every port and every `attempt` in the message.
 */
async function claimAPort(heldPort = null) {
  const trail = [];
  const asked = heldPort === null ? '' : ` It was asked while this process was listening on ${heldPort}.`;
  for (let cycle = 1; cycle <= 5; cycle += 1) {
    let reserved;
    try {
      reserved = await reservePort();
    } catch (error) {
      // `reservePort`'s own message blames the machine, which is the right guess for a
      // run and the WRONG one for a picker answering from a constant — so the trail is
      // appended rather than replaced, because the two are told apart by the numbers in
      // it and nothing else says which happened.
      throw new Error(
        `${error.message}${asked} The ports it had already handed out were: ${trail.join(', ') || 'none of them'}. ` +
          'Five consecutive losses on the SAME number is a picker answering from a constant, which is a defect; ' +
          'five losses on five DIFFERENT numbers is this machine claiming ports faster than they are released.'
      );
    }
    const { port, attempt } = reserved;
    trail.push(`${port} (reservePort attempt ${attempt})`);
    const server = createServer();
    const claimed = await new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (claimed) {
      return {
        port,
        attempt,
        cycles: cycle,
        close: () => new Promise((resolve) => server.close(resolve)),
      };
    }
  }
  throw new Error(
    `the production path handed out five ports and this process could not bind any of them: ${trail.join(', ')}. ` +
      'Either something on this machine is claiming ports as fast as they are released, or the picker is ' +
      'answering from a constant — reservePort re-checks the same number every time and gives up on the fifth.'
  );
}

/* -------------------------------------------------------------------------- */
/* The guarantee: this run's own server. Nothing below here may depend on the   */
/* swarm board, because the board is only a queue.                              */
/* -------------------------------------------------------------------------- */

describe('e2e-run: the own-server guarantee', () => {
  let boardDir;

  beforeEach(() => {
    boardDir = tempBoard();
  });

  afterEach(() => {
    boardDir.cleanup();
  });

  it('passes the selected port to Playwright and reports retries accurately', async () => {
    const suite = fakeSuite();
    const log = recorder();
    const allocatePort = vi.fn(async () => ({ port: UNIT_TEST_PORT, attempt: 2 }));
    await run([], {
      env: { ...boardDir.env },
      log: log.log,
      runPlaywright: suite,
      reservePort: allocatePort,
    });

    const { env } = suite.calls[0];
    expect(allocatePort, 'the wrapper uses its port allocator').toHaveBeenCalledOnce();
    expect(env.PLAYWRIGHT_PORT, 'the allocator-selected port reaches Playwright').toBe(String(UNIT_TEST_PORT));
    expect(log.text(), 'attempt 2 means one retry after the initial pick').toContain('1 retry');
    expect(log.text(), 'the retry count is not off by one').not.toContain('2 times');
  });

  it('runs with a port and the suite exit code when lock machinery is unavailable (exempt platform)', async () => {
    // Where the suite slot is not required (CI, Windows) the kernel queue stays optional: a broken runtime still runs
    // the suite and records the loss of protection. A local Mac or Linux run is refused instead; see the suite-slot tests.
    const suite = fakeSuite();
    const log = recorder();
    const code = await run([], {
      env: { ...boardDir.env },
      log: log.log,
      perlPath: '/missing/perl',
      platform: EXEMPT_PLATFORM,
      runPlaywright: suite,
    });

    expect(code, 'an unreachable board is not a failure').toBe(0);
    expect(suite.calls, 'the suite still starts').toHaveLength(1);
    expect(suite.calls[0].env.PLAYWRIGHT_PORT, 'on a port of its own').toBe(String(UNIT_TEST_PORT));
    expect(log.text(), 'and the loss of scheduling is stated').toMatch(/UNPROTECTED/);
  });

  it('refuses PLAYWRIGHT_REUSE_EXISTING_SERVER instead of inheriting a dead variable', () => {
    // The config no longer reads it. A silent no-op would leave whoever set it
    // believing they had a run that attaches to their dev server; an error tells
    // them the truth at the moment they set it.
    expect(() => assertOwnServer({ PLAYWRIGHT_REUSE_EXISTING_SERVER: '1' })).toThrow(/no longer/);
    expect(() => assertOwnServer({ PLAYWRIGHT_REUSE_EXISTING_SERVER: 'false' })).toThrow(/no longer/);
    expect(() => assertOwnServer({})).not.toThrow();
  });

  it('refuses PLAYWRIGHT_BASE_URL unless the run says it means a remote build', () => {
    expect(() => assertOwnServer({ PLAYWRIGHT_BASE_URL: 'https://staging.example.com' })).toThrow(/own checkout/);
    expect(
      assertOwnServer({ PLAYWRIGHT_BASE_URL: 'https://staging.example.com', E2E_ALLOW_REMOTE: '1' }),
      'and says so in the log, so a report cannot claim the branch was verified locally'
    ).toMatch(/REMOTE/);
  });

  it('never lets a refused setting reach Playwright', async () => {
    const suite = fakeSuite();
    await expect(
      run([], {
        env: { ...boardDir.env, PLAYWRIGHT_REUSE_EXISTING_SERVER: '1' },
        log: recorder().log,
        runPlaywright: suite,
      })
    ).rejects.toThrow(/no longer/);
    expect(suite.calls, 'a refused run must not start Playwright').toEqual([]);
  });

  it('gives the run its own output directory, because Playwright deletes it every run', async () => {
    const suite = fakeSuite();
    await run([], { env: { ...boardDir.env }, log: recorder().log, runPlaywright: suite });

    const { args } = suite.calls[0];
    expect(args[args.indexOf('--output') + 1]).toMatch(/test-results[\\/]runs[\\/]\d{4}-/);
    expect(
      suite.calls[0].env.PLAYWRIGHT_HTML_OUTPUT_DIR,
      'the HTML report is NOT moved: `npm run test:e2e:report` is a bare show-report'
    ).toBeUndefined();
  });

  it('leaves a caller-supplied --output alone in BOTH spellings', async () => {
    // `--output=dir` is the one an earlier version missed: `includes('--output')` on
    // the bare token does not match it, but Playwright's parser accepts both
    // spellings, so the caller's
    // choice was silently discarded and the log still named the wrapper's directory.
    for (const form of [['--output', 'test-results/mine'], ['--output=test-results/mine']]) {
      const suite = fakeSuite();
      await run(form, {
        env: { ...boardDir.env },
        log: recorder().log,
        runPlaywright: suite,
      });

      const { args } = suite.calls[0];
      expect(
        args.filter((arg) => arg === '--output' || arg.startsWith('--output=')),
        `exactly one --output for "${form[0]}"`
      ).toHaveLength(1);
      expect(args.join(' '), "the caller's value is the one that survives").toMatch(/test-results\/mine/);
      expect(args.join(' '), "not the wrapper's per-run directory").not.toMatch(/test-results[\\/]runs/);
    }
  });

  it('pins --last-failed to a path the per-run output directory cannot move', async () => {
    // `--last-failed` reads `<outputDir>/.last-run.json` and silently runs the WHOLE
    // suite when that file is not where it expects it. The CLI silently applies no
    // filter. A per-run outputDir moves that file every run, so without
    // this pin the flag quietly stops meaning anything after the first run — and an
    // agent that used it to re-check a fix would be told everything passed.
    const suite = fakeSuite();
    await run([], { env: { ...boardDir.env }, log: recorder().log, runPlaywright: suite });

    expect(suite.calls[0].env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE).toBe(join(REPO_ROOT, 'test-results', '.last-run.json'));
    expect(
      suite.calls[0].env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE.includes('runs/'),
      'not inside the per-run directory'
    ).toBe(false);
  });

  it('treats a bare -h as help rather than as a run', async () => {
    // `-h` is Playwright's own alias and an earlier version matched neither it nor
    // `-v`, so `npm run test:e2e -- -h` fell through the whole path: it allocated a
    // port, took the queue, wrote a run record, and then printed help.
    const suite = fakeSuite();
    await run(['-h'], { env: { ...boardDir.env }, log: recorder().log, runPlaywright: suite });

    expect(suite.calls[0].env.PLAYWRIGHT_PORT, 'no port allocated for a help request').toBeUndefined();
    expect(listHolders({ cwd: REPO_ROOT, env: boardDir.env }), 'help does not take either lock').toEqual([]);
  });

  it('keeps help available when test-only environment guards would reject a run', async () => {
    const suite = fakeSuite();
    await run(['--help'], {
      env: { ...boardDir.env, PLAYWRIGHT_BASE_URL: 'https://staging.example.com' },
      log: recorder().log,
      runPlaywright: suite,
    });

    expect(suite.calls[0].args).toEqual(['test', '--help']);
    expect(suite.calls[0].quiet).toBe(false);
    expect(suite.calls[0].env.PLAYWRIGHT_BASE_URL).toBe('https://staging.example.com');
  });

  it('does not read a grep pattern after -- as a help request', async () => {
    // Playwright reads everything after a bare `--` as a filter, so
    // `e2e/x.spec.ts -- --help` is a filtered RUN whose pattern is the string
    // `--help`. Short-circuiting on it would print help instead of running the suite.
    const suite = fakeSuite();
    await run(['e2e/x.spec.ts', '--', '--help'], {
      env: { ...boardDir.env },
      log: recorder().log,
      runPlaywright: suite,
    });

    expect(suite.calls[0].env.PLAYWRIGHT_PORT, 'a real run, so a port was allocated').toMatch(/^\d+$/);
  });

  it('records the port it used, so a run that fails later is diagnosable', async () => {
    const suite = fakeSuite();
    await run([], { env: { ...boardDir.env }, log: recorder().log, runPlaywright: suite });

    // This run's OWN record, not the worktree's: see the block comment on `run`
    // above. Nothing is saved and nothing is restored, because nothing outside this
    // test owns this file — the read/restore dance an earlier version performed
    // existed only to give back a file it should never have borrowed, and it raced
    // a concurrent run into a false red as well as destroying its record.
    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));
    expect(record.port, 'the port that served this run').toBe(suite.calls[0].env.PLAYWRIGHT_PORT);
    expect(record.baseUrl).toBe(`http://127.0.0.1:${suite.calls[0].env.PLAYWRIGHT_PORT}`);
    expect(record.outputDir).toContain('test-results');
    expect(record.queued, 'and whether it had the queue, which is diagnostic not load-bearing').toBe(true);
    // The record is closed when the run finishes, so "died at startup" is
    // distinguishable from "served an hour" by more than a timestamp.
    expect(record.exitCode).toBe(0);
    expect(record.finishedAt, 'the record says the run ended').toBeTruthy();
  });

  it('records the REMOTE target as the base URL, not the localhost port it also started', async () => {
    // A remote run still allocates a port and still starts a dev server for nothing.
    // Deriving `baseUrl` from that port recorded a URL that served no test as the
    // thing under test, in the one file whose job is to stop a report implying a
    // local verification.
    //
    // This test used to end in an unconditional `rmSync` of the worktree's live
    // record, eleven lines below a sibling that had been repaired for exactly that
    // in the same commit. It reads its own record now and deletes nothing.
    const suite = fakeSuite();
    await run([], {
      env: { ...boardDir.env, E2E_ALLOW_REMOTE: '1', PLAYWRIGHT_BASE_URL: 'https://staging.example.com' },
      log: recorder().log,
      runPlaywright: suite,
    });

    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));
    expect(record.baseUrl).toBe('https://staging.example.com');
    expect(record.remote, 'and the record admits it was not a local verification').toBe(true);
  });

  it("writes the record where it was told, and never names the worktree's own file", async () => {
    // The tripwire for the whole arrangement above. It READS the worktree's record and
    // writes nothing, deliberately: a test that planted a marker there and checked it
    // survived would be doing the damage it claims to prevent, one bug away from doing
    // it for real.
    const suite = fakeSuite();
    const log = recorder();
    await run([], { env: { ...boardDir.env }, log: log.log, runPlaywright: suite });

    // The record is in the file this test was given, so a `run()` that ignored
    // `runRecordPath` fails here on the read rather than on a comparison.
    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));
    expect(record.port, 'the record is in the file this test was given').toBe(suite.calls[0].env.PLAYWRIGHT_PORT);
    expect(log.text(), 'and the log names that file rather than the default one').toContain(runRecordPath());

    // `runId` is what makes the last check decide instead of compare. It carries a
    // timestamp and the writing process's pid, so a file written by THIS run is
    // distinguishable from one written by a real e2e run, in either direction.
    //
    // What is deliberately NOT here is a before/after comparison of the live bytes.
    // An earlier draft of this test had one, and it was a false red waiting for the
    // first time somebody ran `npm run test` and `npm run test:e2e` together — which
    // is the situation this whole change exists to make legal. A real e2e run is
    // entitled to rewrite that file at any moment, and this test is not entitled to
    // call that a failure.
    //
    // For the same reason an unparseable read asserts nothing rather than throwing:
    // `writeFileSync` is not atomic, so a read can land inside a concurrent run's
    // write. That is a writer in flight, which is not evidence about this test.
    const live = (() => {
      try {
        return JSON.parse(readFileSync(LIVE_RUN_RECORD, 'utf8'));
      } catch {
        return null;
      }
    })();
    if (live !== null) {
      expect(live.runId, "no run in this suite reached the worktree's own record").not.toBe(record.runId);
    }
  });

  it('nests run output under the gitignored root, never beside it', () => {
    const paths = runOutputPaths('/repo', '2026-01-01T00-00-00-000Z-1');
    expect(paths.outputDir).toBe(join('/repo', 'test-results', 'runs', '2026-01-01T00-00-00-000Z-1'));
    // Deliberately null: a per-run HTML folder would leave the report-viewer script
    // with nothing to open.
    expect(paths.htmlDir, 'the HTML report stays where show-report looks for it').toBeNull();
  });

  it('keeps the default port and the default output directory in CI', async () => {
    const suite = fakeSuite();
    const code = await run([], { env: { ...boardDir.env, CI: '1' }, log: recorder().log, runPlaywright: suite });

    expect(code).toBe(0);
    const { args, env } = suite.calls[0];
    expect(args, 'CI reads test-results/ for its reporter output').not.toContain('--output');
    expect(env.PLAYWRIGHT_PORT, 'and the workflow documents :5173').toBeUndefined();
    expect(env.PLAYWRIGHT_HTML_OUTPUT_DIR).toBeUndefined();
    // The CI branch of `run()` had NO test at all: `resolvePort` was exercised as a
    // pure function with `ci=true`, which cannot catch a branch in `run()` that
    // ignored the flag — and `CI` is set in this repo's own `ci` job.
    expect(listHolders({ cwd: REPO_ROOT, env: boardDir.env }), 'CI skips local locks').toEqual([]);
    expect(args[0], 'and Playwright is still invoked rather than skipped').toBe('test');
  });

  it('refuses a remote base URL here, and global-setup refuses it on the raw path', async () => {
    // This is the wrapper's half. The load-bearing half is `checkOwnServer` in
    // `e2e/global-setup.ts`, because `npm run test:e2e:raw` and the CI job's bare
    // `npx playwright test` never load this file, and `playwright.config.ts`
    // resolves `use.baseURL` from the variable itself — so a refusal that lived only
    // here was one command away from being false. The global-setup half is covered
    // in `e2e/__tests__/global-setup.unit.test.ts`.
    const suite = fakeSuite();
    await expect(
      run([], {
        env: { ...boardDir.env, PLAYWRIGHT_BASE_URL: 'https://staging.example.com' },
        log: recorder().log,
        runPlaywright: suite,
      })
    ).rejects.toThrow(/must never happen/);
    expect(suite.calls, 'a refused run must not start Playwright').toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* E2E lock policy: healthy queues wait; broken machinery runs unprotected.    */
/* -------------------------------------------------------------------------- */

describe('e2e-run: kernel-released lock contract', () => {
  let boardDir;

  beforeEach(() => {
    boardDir = tempBoard();
  });

  afterEach(() => {
    boardDir.cleanup();
  });

  it('holds suite, e2e and heavy slots through the suite and records the lock state', async () => {
    const suite = fakeSuite(({ env }) => {
      expect(env.PH_E2E_LOCK_HELD).toBe('1');
      expect(env.PH_HEAVY_HELD).toBe('1');
      expect(listHolders({ cwd: REPO_ROOT, env, className: 'suite' })).toHaveLength(1);
      expect(listHolders({ cwd: REPO_ROOT, env, className: 'e2e' })).toHaveLength(1);
      expect(listHolders({ cwd: REPO_ROOT, env, className: 'heavy' })).toHaveLength(1);
    });

    const code = await run([], { env: boardDir.env, log: recorder().log, runPlaywright: suite });
    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));

    expect(code).toBe(0);
    expect(record.lock.classes).toEqual({
      suite: { status: 'locked', reason: null },
      e2e: { status: 'locked', reason: null },
      heavy: { status: 'locked', reason: null },
    });
    expect(record.queued).toBe(true);
    expect(listHolders({ cwd: REPO_ROOT, env: boardDir.env })).toEqual([]);
  });

  it('waits for a healthy held slot and starts after release', async () => {
    const holder = await acquire('e2e', { env: boardDir.env, cwd: REPO_ROOT, log: recorder().log });
    expect(holder.protected).toBe(true);
    const suite = fakeSuite();
    const waiting = run([], {
      env: { ...boardDir.env, PH_LOCK_MAX_WAIT: '5s' },
      log: recorder().log,
      runPlaywright: suite,
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(suite.calls, 'the healthy queue never proceeds through contention').toEqual([]);
    await holder.release();
    expect(await waiting).toBe(0);
    expect(suite.calls).toHaveLength(1);
  });

  it.each([
    ['E2E_SKIP_LOCK=1', { E2E_SKIP_LOCK: '1' }],
    ['--no-lock', {}],
  ])('records the %s bypass where the suite slot is not required', async (label, env, extraArgs = []) => {
    const suite = fakeSuite();
    const args = label === '--no-lock' ? ['--no-lock'] : extraArgs;
    await run(args, {
      env: { ...boardDir.env, ...env },
      log: recorder().log,
      platform: EXEMPT_PLATFORM,
      runPlaywright: suite,
    });
    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));
    expect(record.lock.status).toBe('skipped');
    expect(record.lock.reason).toBe(label);
    expect(suite.calls[0].env.PH_E2E_LOCK_HELD).toBe('0');
    expect(listHolders({ cwd: REPO_ROOT, env: boardDir.env })).toEqual([]);
  });

  it.each(['1', 'true'])('treats CI=%s as CI and skips local lock/port policy', async (ci) => {
    const suite = fakeSuite();
    await run([], { env: { ...boardDir.env, CI: ci }, log: recorder().log, runPlaywright: suite });
    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));
    expect(suite.calls[0].env.PLAYWRIGHT_PORT).toBeUndefined();
    expect(record.lock).toMatchObject({ status: 'skipped', reason: 'CI' });
  });

  it.each(['0', 'false'])('treats CI=%s as non-CI and still takes both slots', async (ci) => {
    const suite = fakeSuite();
    await run([], { env: { ...boardDir.env, CI: ci }, log: recorder().log, runPlaywright: suite });
    expect(suite.calls[0].env.PH_E2E_LOCK_HELD).toBe('1');
    expect(suite.calls[0].env.PLAYWRIGHT_PORT).toBe(String(UNIT_TEST_PORT));
  });

  it('runs with the suite exit code if Perl lock support is unavailable (exempt platform)', async () => {
    const log = recorder();
    let calls = 0;
    const code = await run([], {
      env: boardDir.env,
      perlPath: '/missing/perl',
      platform: EXEMPT_PLATFORM,
      log: log.log,
      runPlaywright: async () => {
        calls += 1;
        return 23;
      },
    });
    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));

    expect(code).toBe(23);
    expect(calls).toBe(1);
    expect(record.lock).toMatchObject({ status: 'unprotected' });
    expect(record.lock.classes.e2e).toMatchObject({ status: 'unprotected' });
    expect(log.text()).toMatch(/UNPROTECTED/);
  });

  it('records the reason when lock acquisition throws and the run proceeds unprotected', async () => {
    const suite = fakeSuite();
    const reason = 'simulated lock setup failure';
    const code = await run([], {
      env: boardDir.env,
      log: recorder().log,
      platform: EXEMPT_PLATFORM,
      acquireE2ELocks: async () => {
        throw new Error(reason);
      },
      runPlaywright: suite,
    });
    const record = JSON.parse(readFileSync(runRecordPath(), 'utf8'));

    expect(code).toBe(0);
    expect(suite.calls).toHaveLength(1);
    expect(record.lock).toEqual({
      status: 'unprotected',
      reason,
      classes: {
        suite: { status: 'unprotected', reason },
        e2e: { status: 'unprotected', reason },
        heavy: { status: 'unprotected', reason },
      },
    });
  });

  it.each([
    ['E2E_SKIP_LOCK=1', [], { E2E_SKIP_LOCK: '1' }],
    ['--no-lock', ['--no-lock'], {}],
  ])('REFUSES %s where the suite slot is required, and starts nothing', async (label, args, env) => {
    const suite = fakeSuite();
    await expect(
      run(args, {
        env: { ...boardDir.env, ...env },
        log: recorder().log,
        platform: 'darwin',
        runPlaywright: suite,
      })
    ).rejects.toThrow(/REFUSED.*not available on this machine/s);
    expect(suite.calls, 'a refused run must not start Playwright').toEqual([]);
  });

  it('REFUSES to start when the suite slot cannot be held (no Perl) where it is required', async () => {
    const suite = fakeSuite();
    await expect(
      run([], {
        env: boardDir.env,
        perlPath: '/missing/perl',
        log: recorder().log,
        platform: 'darwin',
        runPlaywright: suite,
      })
    ).rejects.toThrow(/REFUSED: the suite slot could not be held/);
    expect(suite.calls).toEqual([]);
    expect(listHolders({ cwd: REPO_ROOT, env: boardDir.env })).toEqual([]);
  });

  it('serialises two e2e runs and an e2e run behind a full-suite holder through the suite slot', async () => {
    const holder = await acquire('suite', { env: boardDir.env, cwd: REPO_ROOT, log: recorder().log });
    expect(holder.protected).toBe(true);
    const suite = fakeSuite();
    const waiting = run([], {
      env: { ...boardDir.env, PH_LOCK_MAX_WAIT: '5s' },
      log: recorder().log,
      platform: 'darwin',
      runPlaywright: suite,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(suite.calls, 'an e2e run never starts beside a running full suite').toEqual([]);
    await holder.release();
    expect(await waiting).toBe(0);
    expect(suite.calls).toHaveLength(1);
  });

  it('does not start Playwright when stale Darwin group identity is ambiguous', async () => {
    const suite = fakeSuite();
    const error = Object.assign(new Error('ambiguous Darwin process group'), {
      code: AMBIGUOUS_DARWIN_PROCESS_GROUP,
    });

    await expect(
      run([], {
        env: boardDir.env,
        log: recorder().log,
        acquireE2ELocks: async () => {
          throw error;
        },
        runPlaywright: suite,
      })
    ).rejects.toBe(error);
    expect(suite.calls, 'the suite must not run without a proven queue').toHaveLength(0);
  });

  it('releases both slots if suite startup throws', async () => {
    await expect(
      run([], {
        env: boardDir.env,
        log: recorder().log,
        runPlaywright: async () => {
          throw new Error('suite spawn failed');
        },
      })
    ).rejects.toThrow('suite spawn failed');
    expect(listHolders({ cwd: REPO_ROOT, env: boardDir.env })).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* The lock durations and CI parser use one strict grammar                     */
/* -------------------------------------------------------------------------- */

describe('e2e-run: strict CI parsing', () => {
  it.each([
    ['true', true],
    ['1', true],
    ['0', false],
    ['false', false],
    ['', false],
  ])('parses CI=%j as %s', (value, expected) => {
    expect(isCi({ CI: value })).toBe(expected);
  });
});
/* -------------------------------------------------------------------------- */
/* Ports, and the argument shape                                                */
/* -------------------------------------------------------------------------- */

describe('e2e-run: ports and arguments', () => {
  const cases = [
    ["an explicit port is the caller's choice", { PLAYWRIGHT_PORT: '5391' }, false, null],
    ['anything else allocates, which is the case that used to collide', {}, false, 'allocate'],
    ['CI keeps :5173, which the workflow documents', {}, true, null],
  ];

  it.each(cases)('%s', (_name, env, ci, expected) => {
    expect(resolvePort(env, ci).port).toBe(expected);
  });

  it('always returns a reason that NAMES the rule that fired', () => {
    // This test's stated purpose is that the wrapper logs WHICH rule fired, so
    // asserting only that a reason is truthy does not test its own reason to exist:
    // a single constant string, or the same reason returned for every case, passes.
    // Each expectation is a fragment only that case can produce.
    expect(resolvePort({ PLAYWRIGHT_PORT: '5391' }, false).reason).toMatch(/5391/);
    expect(resolvePort({}, true).reason).toMatch(/CI/);
    expect(resolvePort({}, false).reason).toMatch(/picks its own/);
  });

  it('finds a port it can then bind itself, which is what "free" has to mean', async () => {
    // The claim is unchanged and it is still the load-bearing one: the port a run is
    // handed is a port this process can take, so `return 3000` cannot pass.
    //
    // What changed is how it is taken, because the earlier version took it in ONE shot:
    // `findFreePort()`, then `isPortFree()` on the answer. Those are two binds with a
    // gap between them, and the port is released inside the gap, so that assertion is
    // also a claim about what every other process on the machine did during it — which
    // is the one promise this repository's own header refuses to make.
    // the production comment for `reservePort()` says so in the code that matters: the check "cannot
    // close the gap between this returning and Vite calling bind", and `reservePort`
    // exists because one pick is not a guarantee. A test that asserted the one-shot
    // shape was therefore asserting a property of the machine, and it went red against
    // a correct implementation on a loaded host.
    //
    // Measured here rather than assumed: 0 losses in 10,250 find→check→bind cycles, with
    // 16 sibling processes churning ephemeral ports and then under three concurrent
    // full-suite runs. That is not evidence the assertion was sound. It is evidence the
    // race is rare at this load, and rare is not the property a merge gate needs — the
    // report that this test failed red in a full `npm run test` is the observation that
    // matters, and the machine has 97 worktrees on it.
    const first = await claimAPort();
    try {
      const second = await claimAPort(first.port);
      try {
        // Deterministic, and the half that no amount of retrying can paper over: `first` is
        // LISTENING for the whole of this assertion, and the OS does not hand out a port
        // that is in use (verified on this host: 200 picks with 40 LAN-bound ports held
        // re-handed none of them, and a pick made while another was held never repeated it).
        //
        // So a picker answering from a constant cannot produce a second, different port
        // while this process holds the first: `reservePort` re-checks the number it was
        // given, finds it taken, and throws on its fifth consecutive loss — before this
        // assertion can even be reached. The host can cost this test a cycle; it cannot
        // cost it its verdict.
        expect(
          second.port,
          `the production path answered ${first.port} twice — once with it bound and once after (reservePort ` +
            `attempts ${first.attempt} and ${second.attempt})`
        ).not.toBe(first.port);
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });

  it('reports a taken port as taken, which is what makes re-picking worth doing', async () => {
    const taken = createServer();
    const port = await new Promise((resolve) => taken.listen(0, '127.0.0.1', () => resolve(taken.address().port)));
    try {
      expect(await isPortFree(port), 'a port with a listener on it is not free').toBe(false);
    } finally {
      await new Promise((resolve) => taken.close(resolve));
    }
  });

  it('puts the `test` subcommand first, because npm appends arguments after the script', async () => {
    const boardDir = tempBoard();
    try {
      const suite = fakeSuite();
      await run(['e2e/export/visual-regression.spec.ts', '--retries=1', '-g', 'draw'], {
        env: { ...boardDir.env },
        log: recorder().log,
        runPlaywright: suite,
      });

      // `playwright e2e/foo.spec.ts` is an unknown COMMAND, not a filter, so without
      // this line `npm run test:e2e -- e2e/foo.spec.ts` fails with "unknown command".
      expect(suite.calls[0].args.slice(0, 5)).toEqual([
        'test',
        'e2e/export/visual-regression.spec.ts',
        '--retries=1',
        '-g',
        'draw',
      ]);
    } finally {
      boardDir.cleanup();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Quiet mode: capture and replay on failure                                   */
/* -------------------------------------------------------------------------- */

describe('e2e-run: quiet mode (--quiet / E2E_QUIET=1)', () => {
  let boardDir;

  beforeEach(() => {
    boardDir = tempBoard();
    // Quiet-mode assertions use a fake Playwright process; they do not need to
    // race the ephemeral-port allocator while another E2E task starts.
    boardDir.env.PLAYWRIGHT_PORT = '5391';
  });

  afterEach(() => {
    boardDir.cleanup();
  });

  it.each([
    ['the --quiet flag', ['--quiet'], {}],
    ['E2E_QUIET=1', [], { E2E_QUIET: '1' }],
  ])('enables quiet mode via %s', async (_label, argv, extraEnv) => {
    const suite = fakeSuite();
    await run(argv, {
      env: { ...boardDir.env, ...extraEnv },
      log: recorder().log,
      runPlaywright: suite,
    });
    expect(suite.calls[0].quiet, 'the suite is told to run quietly').toBe(true);
  });

  it('defaults to quiet output', async () => {
    const suite = fakeSuite();
    await run([], {
      env: { ...boardDir.env },
      log: recorder().log,
      runPlaywright: suite,
    });
    expect(suite.calls[0].quiet, 'the routine e2e command suppresses passing output').toBe(true);
  });

  it('allows live output with --verbose or E2E_QUIET=0', async () => {
    for (const [argv, extraEnv] of [
      [['--verbose'], {}],
      [[], { E2E_QUIET: '0' }],
    ]) {
      const suite = fakeSuite();
      await run(argv, {
        env: { ...boardDir.env, ...extraEnv },
        log: recorder().log,
        runPlaywright: suite,
      });
      expect(suite.calls[0].quiet, 'the caller explicitly requested live output').toBe(false);
      expect(suite.calls[0].args).not.toContain('--verbose');
    }
  });

  it('consumes --quiet so it is not forwarded to Playwright', async () => {
    const suite = fakeSuite();
    await run(['--quiet', 'e2e/foo.spec.ts'], {
      env: { ...boardDir.env },
      log: recorder().log,
      runPlaywright: suite,
    });
    expect(suite.calls[0].args, '--quiet is a wrapper flag, not a Playwright flag').not.toContain('--quiet');
    expect(suite.calls[0].args).toContain('e2e/foo.spec.ts');
  });

  it('forwards wrapper-shaped grep patterns after -- unchanged', async () => {
    const suite = fakeSuite();
    await run(['e2e/foo.spec.ts', '--', '--quiet', '--verbose', '--no-lock'], {
      env: { ...boardDir.env, E2E_QUIET: '0' },
      log: recorder().log,
      runPlaywright: suite,
    });

    const { args } = suite.calls[0];
    expect(args[1]).toBe('e2e/foo.spec.ts');
    expect(args.slice(args.indexOf('--'))).toEqual(['--', '--quiet', '--verbose', '--no-lock']);
    expect(suite.calls[0].quiet, 'post-separator tokens do not alter wrapper quiet mode').toBe(false);
  });

  it('combines --quiet with --no-lock', async () => {
    const suite = fakeSuite();
    await run(['--quiet', '--no-lock', 'e2e/foo.spec.ts'], {
      env: { ...boardDir.env },
      log: recorder().log,
      platform: EXEMPT_PLATFORM,
      runPlaywright: suite,
    });
    expect(suite.calls[0].quiet).toBe(true);
    expect(suite.calls[0].args).not.toContain('--quiet');
    expect(suite.calls[0].args).not.toContain('--no-lock');
    expect(suite.calls[0].args).toContain('e2e/foo.spec.ts');
  });

  it('logs that quiet mode is active', async () => {
    const suite = fakeSuite();
    const log = recorder();
    await run(['--quiet'], {
      env: { ...boardDir.env },
      log: log.log,
      runPlaywright: suite,
    });
    expect(log.text(), 'the operator can see quiet was on').toMatch(/quiet/);
  });

  it('does not silence a help request even with --quiet', async () => {
    const suite = fakeSuite();
    await run(['--quiet', '-h'], {
      env: { ...boardDir.env },
      log: recorder().log,
      runPlaywright: suite,
      quiet: true,
    });
    expect(suite.calls[0].quiet, 'help is not silenced even if its caller requested quiet').toBe(false);
    expect(suite.calls[0].args.join(' '), '-h reaches Playwright').toContain('-h');
  });
});

describe('e2e-run: runPlaywright quiet capture', () => {
  function makeScript(content) {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-quiet-'));
    const file = join(dir, 'fake-cli.mjs');
    writeFileSync(file, content);
    return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('suppresses stdout and stderr from a passing suite', async () => {
    const script = makeScript(
      "process.stdout.write('SHOULD BE SUPPRESSED'); process.stderr.write('ALSO SUPPRESSED'); process.exit(0);"
    );
    const stdoutWrites = [];
    const stderrWrites = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutWrites.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
      return true;
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
      return true;
    });
    try {
      const code = await runPlaywright([], { cli: script.file, quiet: true, env: { ...process.env } });
      expect(code).toBe(0);
      expect(stdoutWrites.join(''), 'parent stdout never receives the suppressed text').not.toContain(
        'SHOULD BE SUPPRESSED'
      );
      expect(stderrWrites.join(''), 'parent stderr never receives the suppressed text').not.toContain(
        'ALSO SUPPRESSED'
      );
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      script.cleanup();
    }
  });

  it('replays captured output when the suite fails', async () => {
    const script = makeScript(
      "process.stdout.write('STDOUT FAILED'); process.stderr.write('STDERR FAILED'); process.exit(1);"
    );
    const stdoutWrites = [];
    const stderrWrites = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutWrites.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
      return true;
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
      return true;
    });
    try {
      const code = await runPlaywright([], { cli: script.file, quiet: true, env: { ...process.env } });
      expect(code, 'the suite exit code is preserved').toBe(1);
      expect(stderrWrites.join(''), 'captured stdout is replayed on failure').toContain('STDOUT FAILED');
      expect(stderrWrites.join(''), 'captured stderr is replayed on failure').toContain('STDERR FAILED');
      expect(stdoutWrites.join(''), 'replay goes to stderr, not stdout').not.toContain('STDOUT FAILED');
      expect(stdoutWrites.join(''), 'replay goes to stderr, not stdout').not.toContain('STDERR FAILED');
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      script.cleanup();
    }
  });

  it('replays captured output and preserves a signalled suite exit', async () => {
    const script = makeScript("process.stdout.write('SIGNALED OUTPUT'); process.kill(process.pid, 'SIGTERM');");
    const stderrWrites = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));
      return true;
    });
    try {
      const code = await runPlaywright([], { cli: script.file, quiet: true, env: { ...process.env } });
      expect(code, 'SIGTERM maps to the platform exit status').toBe(process.platform === 'win32' ? 1 : 128 + 15);
      expect(stderrWrites.join(''), 'captured diagnostics are replayed on signal exit').toContain('SIGNALED OUTPUT');
    } finally {
      stderrSpy.mockRestore();
      script.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'kills ignored Playwright descendants after the runner handles SIGTERM',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'e2e-cancel-tree-'));
      const cli = join(dir, 'fake-playwright.mjs');
      const wrapper = join(dir, 'wrapper.mjs');
      const processFile = join(dir, 'processes.json');
      const token = `e2e-orphan-test-${process.pid}-${Date.now()}`;

      writeFileSync(
        cli,
        [
          "import { spawn } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          'writeFileSync(process.env.E2E_PROCESS_FILE, JSON.stringify({ runnerPid: process.pid, childPid: null }));',
          'const child = spawn(process.execPath, [',
          '  "-e", "process.on(' + "'SIGTERM'" + ', () => {}); setInterval(() => {}, 1000);",',
          '  process.env.E2E_ORPHAN_TOKEN,',
          "], { stdio: 'inherit' });",
          'writeFileSync(process.env.E2E_PROCESS_FILE, JSON.stringify({ runnerPid: process.pid, childPid: child.pid }));',
          "process.on('SIGTERM', () => process.exit(128 + 15));",
          'setInterval(() => {}, 1000);',
        ].join('\n')
      );
      writeFileSync(
        wrapper,
        [
          `import { runPlaywright } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'scripts/e2e-run/index.mjs')).href)};`,
          'process.exitCode = await runPlaywright([process.env.E2E_ORPHAN_TOKEN], { cli: process.env.E2E_FAKE_CLI, quiet: true });',
        ].join('\n')
      );

      const root = spawn(process.execPath, [wrapper], {
        env: {
          ...process.env,
          E2E_FAKE_CLI: cli,
          E2E_PROCESS_FILE: processFile,
          E2E_ORPHAN_TOKEN: token,
        },
        stdio: 'ignore',
        windowsHide: true,
      });
      const closed = new Promise((resolve) => root.once('close', (code, signal) => resolve({ code, signal })));
      const closeWithin = (timeoutMs) => {
        let timeout;
        return Promise.race([
          closed,
          new Promise((resolve) => {
            timeout = setTimeout(() => resolve(null), timeoutMs);
          }),
        ]).finally(() => clearTimeout(timeout));
      };
      let processInfo;

      const processState = (pid) => {
        if (!Number.isInteger(pid) || pid <= 0) return null;
        const result = spawnSync('ps', ['-ww', '-o', 'stat=,command=', '-p', String(pid)], { encoding: 'utf8' });
        if (result.error) throw result.error;
        if (result.stderr.trim()) throw new Error(`ps could not inspect pid ${pid}: ${result.stderr.trim()}`);
        const line = result.stdout.trim();
        if (!line || !line.includes(token)) return null;
        const [state] = line.split(/\s+/);
        return state.startsWith('Z') ? null : state;
      };

      try {
        const readyDeadline = Date.now() + 5_000;
        while (Date.now() < readyDeadline) {
          try {
            processInfo = JSON.parse(readFileSync(processFile, 'utf8'));
            if (Number.isInteger(processInfo.childPid)) break;
          } catch {
            // The fake CLI writes its leader PID before starting the ignored-signal child.
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(Number.isInteger(processInfo?.childPid), 'the ignored-signal descendant started').toBe(true);

        root.kill('SIGTERM');
        const result = await closeWithin(10_000);
        expect(result, 'the wrapper closes after SIGTERM').not.toBeNull();
        expect(result).toMatchObject({ code: 128 + 15, signal: null });

        const exitDeadline = Date.now() + 5_000;
        while (processState(processInfo.childPid) && Date.now() < exitDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(processState(processInfo.childPid), 'no descendant survives the cancelled run').toBeNull();
      } finally {
        if (root.exitCode == null && root.signalCode == null) {
          root.kill('SIGTERM');
          await closeWithin(5_000);
          if (root.exitCode == null && root.signalCode == null) {
            root.kill('SIGKILL');
            await closeWithin(1_000);
          }
        }
        if (
          Number.isInteger(processInfo?.runnerPid) &&
          (processState(processInfo.runnerPid) || processState(processInfo.childPid))
        ) {
          try {
            process.kill(-processInfo.runnerPid, 'SIGKILL');
          } catch {
            // The process group is already gone on the passing path.
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('signals the whole process tree so a dev server cannot outlive the runner', async () => {
    const script = makeScript(
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        'writeFileSync(process.argv[2], String(child.pid));',
        'setInterval(() => {}, 1000);',
      ].join('\n')
    );
    const descendantPidFile = join(script.file, '..', 'descendant-pid');
    const root = spawn(process.execPath, [script.file, descendantPidFile], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
    });
    let descendantPid;

    const isAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error?.code === 'EPERM';
      }
    };

    try {
      const readyDeadline = Date.now() + 5_000;
      while (!existsSync(descendantPidFile) && Date.now() < readyDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(existsSync(descendantPidFile), 'the child process started').toBe(true);
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));

      const closed = new Promise((resolve) => root.once('close', resolve));
      expect(signalProcessTree(root, 'SIGTERM')).toBe(true);
      await closed;

      const exitDeadline = Date.now() + 5_000;
      while (isAlive(descendantPid) && Date.now() < exitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(isAlive(descendantPid), 'the descendant did not survive the runner').toBe(false);
    } finally {
      if (root.exitCode == null && root.signalCode == null) {
        const closed = new Promise((resolve) => root.once('close', resolve));
        signalProcessTree(root, 'SIGKILL');
        await closed;
      }
      if (descendantPid && isAlive(descendantPid)) {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(descendantPid), '/T', '/F'], {
            stdio: 'ignore',
            timeout: 10_000,
            windowsHide: true,
          });
        } else {
          process.kill(descendantPid, 'SIGKILL');
        }
      }
      script.cleanup();
    }
  });
});
